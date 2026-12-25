import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  activeRegistration,
  attachClaimToken,
  CARRIER_CLAIM_TIMEOUT_MS,
  CLAIM,
  CLAIM_FRAGMENT_PREFIX,
  createClaimToken,
  decodeKeeperRequest,
  isClaimToken,
  KEEP,
  KEEPER_REPLY_TIMEOUT_MS,
  PortKeeper,
  unwrapClaimFragment,
  wrapClaimFragment,
} from './keeper.js'
import { CONNECTION_VERSION } from './message.js'
import { APP_ORIGIN, fakeScope, ID, OTHER_ID, POPUP_ORIGIN, tick } from './testing/fakes.js'
import { installPortKeeperOn, PRESENCE_CHECK_MS } from './worker.js'

const OTHER_APP_ORIGIN = 'https://other-app.example'
const TOKEN = 'a'.repeat(64)
const OTHER_TOKEN = 'b'.repeat(64)

const nextMessage = (port: MessagePort): Promise<unknown> =>
  new Promise((resolve) => {
    port.onmessage = (e) => resolve(e.data)
  })

describe('PortKeeper [POPUP-KEEPER-001/004]', () => {
  it('keeps then claims the same entangled port, preserving queued messages', async () => {
    const scope = fakeScope()
    const source = new PortKeeper(scope.worker)
    const destination = new PortKeeper(scope.worker)
    const channel = new MessageChannel()

    await source.keep(ID, channel.port1, APP_ORIGIN, TOKEN)
    expect(scope.pending).toHaveLength(1)
    // Posted while the worker owns the port: arrives after the claim.
    channel.port2.postMessage({ type: 'queued' })

    const claimed = await destination.claim(ID, TOKEN)
    expect(claimed?.peerOrigin).toBe(APP_ORIGIN)
    const pending = nextMessage(claimed!.port)
    await tick()
    expect(await pending).toEqual({ type: 'queued' })
    // One-use: the entry is gone.
    expect(await destination.claim(ID, TOKEN)).toBeNull()
    await expect(scope.pending[0]).resolves.toBeUndefined()
  })

  it('rejects a claim with the wrong token without deleting the held entry', async () => {
    const scope = fakeScope()
    const source = new PortKeeper(scope.worker)
    const attacker = new PortKeeper(scope.worker)
    const destination = new PortKeeper(scope.worker)
    const channel = new MessageChannel()

    await source.keep(ID, channel.port1, APP_ORIGIN, TOKEN)
    channel.port2.postMessage({ type: 'for-destination' })

    // A same-origin tab knowing only connectionId cannot steal or evict the held port.
    expect(await attacker.claim(ID, OTHER_TOKEN)).toBeNull()
    expect(await attacker.claim(ID, '0'.repeat(64))).toBeNull()

    // The genuine replacement still claims the intact port and its queued messages.
    const claimed = await destination.claim(ID, TOKEN)
    expect(claimed?.peerOrigin).toBe(APP_ORIGIN)
    const pending = nextMessage(claimed!.port)
    await tick()
    expect(await pending).toEqual({ type: 'for-destination' })
    await expect(scope.pending[0]).resolves.toBeUndefined()
  })

  it('wraps and unwraps per-hop claim envelopes byte-for-byte without URL re-serialization', () => {
    const token = createClaimToken()
    expect(isClaimToken(token)).toBe(true)
    expect(createClaimToken()).not.toBe(token)

    expect(unwrapClaimFragment('')).toEqual({ fragment: '', claimToken: null })
    expect(unwrapClaimFragment('#a=1&b=%20+')).toEqual({ fragment: 'a=1&b=%20+', claimToken: null })

    const emptyWrapped = wrapClaimFragment('', token)
    expect(emptyWrapped).toBe(`${CLAIM_FRAGMENT_PREFIX}${token}`)
    expect(unwrapClaimFragment(`#${emptyWrapped}`)).toEqual({ fragment: '', claimToken: token })

    for (const raw of [
      'c=1&x=y%20z&x=dup+plus',
      '&leading-amp=1',
      '#leading-hash=1',
      `${CLAIM_FRAGMENT_PREFIX}${OTHER_TOKEN}&nested=1`,
    ]) {
      const wrappedUrl = attachClaimToken(`https://popup.example/fallback#${raw}`, token)
      expect(wrappedUrl).toBe(
        `https://popup.example/fallback#${CLAIM_FRAGMENT_PREFIX}${token}&${raw}`,
      )
      const hash = wrappedUrl.slice(wrappedUrl.indexOf('#'))
      expect(unwrapClaimFragment(hash)).toEqual({ fragment: raw, claimToken: token })
    }

    expect(attachClaimToken('https://popup.example/fallback', token)).toBe(
      `https://popup.example/fallback#${CLAIM_FRAGMENT_PREFIX}${token}`,
    )
  })

  it('holds a backlog with the port, unread, and returns it with the claim', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    await keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN, [{ type: 'held' }])
    expect((await keeper.claim(ID, TOKEN))?.backlog).toEqual([{ type: 'held' }])
    await keeper.keep(OTHER_ID, new MessageChannel().port1, APP_ORIGIN, OTHER_TOKEN)
    expect((await keeper.claim(OTHER_ID, OTHER_TOKEN))?.backlog).toEqual([])
  })

  it('returns null for an unknown id without touching anything', async () => {
    const scope = fakeScope()
    expect(await new PortKeeper(scope.worker).claim(ID, TOKEN)).toBeNull()
    expect(scope.pending).toHaveLength(0)
  })
})

describe('worker validation [POPUP-KEEPER-002]', () => {
  it('rejects a duplicate keep for the same (id, claimToken) and closes both ports', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    const first = new MessageChannel()
    const second = new MessageChannel()
    const departures = [nextMessage(first.port2), nextMessage(second.port2)]
    await keeper.keep(ID, first.port1, APP_ORIGIN, TOKEN)
    await expect(keeper.keep(ID, second.port1, APP_ORIGIN, TOKEN)).rejects.toThrow('keep-failed')
    expect(await keeper.claim(ID, TOKEN)).toBeNull()
    await expect(scope.pending[0]).resolves.toBeUndefined()
    // Both applications learn their document departed.
    expect(await Promise.all(departures)).toEqual([
      { type: 'document-departed' },
      { type: 'document-departed' },
    ])
    for (const channel of [first, second]) channel.port2.close()
  })

  it('isolates concurrent keeps for the same id under distinct claimTokens without eviction', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    const victim = new MessageChannel()
    const rogue = new MessageChannel()
    const rogueDup = new MessageChannel()
    await keeper.keep(ID, victim.port1, APP_ORIGIN, TOKEN)
    // A second KEEP under the same connectionId with a distinct claimToken must not evict victim.
    await keeper.keep(ID, rogue.port1, OTHER_APP_ORIGIN, OTHER_TOKEN)
    // Even a duplicate KEEP colliding on OTHER_TOKEN must leave TOKEN untouched.
    const dupDepartures = [nextMessage(rogue.port2), nextMessage(rogueDup.port2)]
    await expect(keeper.keep(ID, rogueDup.port1, OTHER_APP_ORIGIN, OTHER_TOKEN)).rejects.toThrow(
      'keep-failed',
    )
    expect(await Promise.all(dupDepartures)).toEqual([
      { type: 'document-departed' },
      { type: 'document-departed' },
    ])
    const restored = await keeper.claim(ID, TOKEN)
    expect(restored?.peerOrigin).toBe(APP_ORIGIN)
    const pending = nextMessage(restored!.port)
    victim.port2.postMessage({ type: 'victim-intact' })
    expect(await pending).toEqual({ type: 'victim-intact' })
    restored!.port.close()
    for (const channel of [victim, rogue, rogueDup]) channel.port2.close()
  })

  it('ignores a client from another origin, which the keeper treats as absent', async () => {
    vi.useFakeTimers()
    try {
      const scope = fakeScope()
      const claim = new PortKeeper(scope.foreignWorker).claim(ID, TOKEN)
      await vi.advanceTimersByTimeAsync(KEEPER_REPLY_TIMEOUT_MS + 1)
      expect(await claim).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves the host's own worker traffic and its ports untouched", async () => {
    const scope = fakeScope()
    const channel = new MessageChannel()
    scope.postRaw({ type: 'host-message' }, [channel.port1])
    await tick()
    const received = new Promise((resolve) => {
      channel.port2.onmessage = (e) => resolve(e.data)
    })
    channel.port1.postMessage('still open')
    expect(await received).toBe('still open')
    expect(scope.pending).toHaveLength(0)
  })

  it('fails fast on legacy pre-token keep/claim records without leaking ports or evicting held entries', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    const heldChannel = new MessageChannel()
    await keeper.keep(ID, heldChannel.port1, APP_ORIGIN, TOKEN)

    // Legacy KEEP without claimToken: rejects immediately and sends document-departed on its port.
    const legacyKeepPort = new MessageChannel()
    const legacyKeepReply = new MessageChannel()
    const legacyDeparted = nextMessage(legacyKeepPort.port2)
    const legacyKeepAnswer = nextMessage(legacyKeepReply.port2)
    scope.postRaw(
      {
        type: KEEP,
        connectionVersion: CONNECTION_VERSION,
        connectionId: ID,
        peerOrigin: APP_ORIGIN,
      },
      [legacyKeepPort.port1, legacyKeepReply.port1],
    )
    expect(await legacyKeepAnswer).toEqual({ ok: false })
    expect(await legacyDeparted).toEqual({ type: 'document-departed' })

    // Legacy CLAIM without claimToken: returns { port: false } without evicting the real entry.
    const legacyClaimReply = new MessageChannel()
    const legacyClaimAnswer = nextMessage(legacyClaimReply.port2)
    scope.postRaw({ type: CLAIM, connectionVersion: CONNECTION_VERSION, connectionId: ID }, [
      legacyClaimReply.port1,
    ])
    expect(await legacyClaimAnswer).toEqual({ port: false })

    // The held capability-authenticated entry remains intact.
    const restored = await keeper.claim(ID, TOKEN)
    expect(restored?.peerOrigin).toBe(APP_ORIGIN)
    restored!.port.close()
    for (const channel of [heldChannel, legacyKeepPort, legacyKeepReply, legacyClaimReply])
      channel.port2.close()
  })

  it('rejects a claim once the claim deadline has elapsed even before the presence poll finishes', async () => {
    vi.useFakeTimers()
    try {
      let listener!: (event: ExtendableMessageEvent) => void
      let resolveLookup!: (value: undefined) => void
      const pending: Promise<unknown>[] = []
      installPortKeeperOn({
        location: { origin: POPUP_ORIGIN },
        clients: {
          get: () =>
            new Promise<undefined>((resolve) => {
              resolveLookup = resolve
            }),
        },
        addEventListener: (_type: string, fn: (event: ExtendableMessageEvent) => void) => {
          listener = fn
        },
      } as unknown as ServiceWorkerGlobalScope)
      const worker = {
        postMessage(data: unknown, transfer: Transferable[]) {
          const channel = new MessageChannel()
          channel.port2.onmessage = (e) => {
            channel.port2.close()
            listener({
              data: e.data,
              ports: e.ports,
              source: { url: `${POPUP_ORIGIN}/p`, id: 'c1' },
              waitUntil: (p: Promise<unknown>) => void pending.push(p),
            } as unknown as ExtendableMessageEvent)
          }
          channel.port1.postMessage(data, transfer)
        },
      }
      const keeper = new PortKeeper(worker)
      const channel = new MessageChannel()
      await keeper.keep(ID, channel.port1, APP_ORIGIN, TOKEN)
      await vi.advanceTimersByTimeAsync(CARRIER_CLAIM_TIMEOUT_MS + 500)
      expect(await keeper.claim(ID, TOKEN)).toBeNull()
      resolveLookup(undefined)
      await expect(pending[0]).resolves.toBeUndefined()
      channel.port2.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('decodes exact requests only', () => {
    const ok = {
      type: KEEP,
      connectionVersion: CONNECTION_VERSION,
      connectionId: ID,
      claimToken: TOKEN,
      peerOrigin: APP_ORIGIN,
    }
    expect(decodeKeeperRequest(ok)).toEqual(ok)
    expect(decodeKeeperRequest({ ...ok, backlog: [1] })).toEqual({ ...ok, backlog: [1] })
    expect(
      decodeKeeperRequest({
        type: CLAIM,
        connectionVersion: CONNECTION_VERSION,
        connectionId: ID,
        claimToken: TOKEN,
      })?.type,
    ).toBe(CLAIM)
    for (const bad of [
      { ...ok, connectionVersion: CONNECTION_VERSION + 1 },
      { ...ok, connectionId: ID.toUpperCase() },
      { ...ok, claimToken: TOKEN.toUpperCase() },
      { ...ok, claimToken: 'a'.repeat(63) },
      { ...ok, claimToken: `${'a'.repeat(63)}g` },
      {
        type: KEEP,
        connectionVersion: CONNECTION_VERSION,
        connectionId: ID,
        peerOrigin: APP_ORIGIN,
      },
      { ...ok, extra: 1 },
      { ...ok, peerOrigin: undefined },
      { ...ok, peerOrigin: 'https://app.example/' },
      { ...ok, peerOrigin: 'null' },
      { ...ok, backlog: [] },
      { ...ok, backlog: { length: 1 } },
      { type: CLAIM, connectionVersion: CONNECTION_VERSION, connectionId: ID },
      {
        type: CLAIM,
        connectionVersion: CONNECTION_VERSION,
        connectionId: ID,
        claimToken: TOKEN.slice(0, 32),
      },
      {
        type: CLAIM,
        connectionVersion: CONNECTION_VERSION,
        connectionId: ID,
        claimToken: TOKEN,
        backlog: [1],
      },
      { ...ok, type: CLAIM },
      { ...ok, type: 'other' },
      null,
      'keep',
    ]) {
      expect(decodeKeeperRequest(bad)).toBeNull()
    }
  })

  it('rejects malformed keep and claim reply shapes', async () => {
    const worker = {
      postMessage(_message: unknown, transfer: Transferable[]) {
        const reply = transfer[transfer.length - 1] as MessagePort
        reply.postMessage({ port: 'yes' })
      },
    }
    const keeper = new PortKeeper(worker)
    await expect(keeper.claim(ID, TOKEN)).rejects.toThrow('claim-failed')
    await expect(keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN)).rejects.toThrow(
      'keep-failed',
    )
  })

  it('closes the reply port after every keep and claim answer', async () => {
    const scope = fakeScope()
    const replyPort = () => {
      const channel = new MessageChannel()
      const close = vi.spyOn(channel.port1, 'close')
      return { channel, close }
    }
    const base = { connectionVersion: CONNECTION_VERSION, connectionId: ID, claimToken: TOKEN }

    // Claim miss
    const miss = replyPort()
    scope.postRaw({ ...base, type: CLAIM }, [miss.channel.port1])
    await tick()
    expect(miss.close).toHaveBeenCalledOnce()

    // Keep ok
    const keep1 = replyPort()
    scope.postRaw({ ...base, type: KEEP, peerOrigin: APP_ORIGIN }, [
      new MessageChannel().port1,
      keep1.channel.port1,
    ])
    await tick()
    expect(keep1.close).toHaveBeenCalledOnce()

    // Claim token mismatch
    const wrongToken = replyPort()
    scope.postRaw({ ...base, claimToken: OTHER_TOKEN, type: CLAIM }, [wrongToken.channel.port1])
    await tick()
    expect(wrongToken.close).toHaveBeenCalledOnce()

    // Duplicate keep rejection
    const keep2 = replyPort()
    scope.postRaw({ ...base, type: KEEP, peerOrigin: APP_ORIGIN }, [
      new MessageChannel().port1,
      keep2.channel.port1,
    ])
    await tick()
    expect(keep2.close).toHaveBeenCalledOnce()

    // Keep + claim hit
    const keep3 = replyPort()
    scope.postRaw({ ...base, type: KEEP, peerOrigin: APP_ORIGIN }, [
      new MessageChannel().port1,
      keep3.channel.port1,
    ])
    await tick()
    const hit = replyPort()
    scope.postRaw({ ...base, type: CLAIM }, [hit.channel.port1])
    await tick()
    expect(hit.close).toHaveBeenCalledOnce()

    for (const { channel } of [miss, keep1, wrongToken, keep2, keep3, hit]) channel.port2.close()
  })

  it('keeps ids isolated', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    await keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN)
    expect(await keeper.claim(OTHER_ID, TOKEN)).toBeNull()
    expect(await keeper.claim(ID, TOKEN)).not.toBeNull()
  })
})

describe('expiry [POPUP-KEEPER-003]', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('deletes the entry at the deadline; a later claim is absent', async () => {
    const scope = fakeScope()
    const keeper = new PortKeeper(scope.worker)
    const channel = new MessageChannel()
    const kept = keeper.keep(ID, channel.port1, APP_ORIGIN, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    await kept
    await vi.advanceTimersByTimeAsync(CARRIER_CLAIM_TIMEOUT_MS + 1)
    await expect(scope.pending[0]).resolves.toBeUndefined()
    channel.port2.close()
    const claim = keeper.claim(ID, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    expect(await claim).toBeNull()
  })

  it('holds the port while the keeping document is present, then for the deadline', async () => {
    const scope = fakeScope()
    scope.present = true
    const keeper = new PortKeeper(scope.worker)
    const kept = keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    await kept
    // A stalled navigation: the document stays well past the deadline.
    await vi.advanceTimersByTimeAsync(3 * CARRIER_CLAIM_TIMEOUT_MS)
    scope.present = false
    await vi.advanceTimersByTimeAsync(CARRIER_CLAIM_TIMEOUT_MS - PRESENCE_CHECK_MS - 10)
    const claim = keeper.claim(ID, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    expect(await claim).not.toBeNull()
    await expect(scope.pending[0]).resolves.toBeUndefined()
  })

  it('expires a deadline after the keeping document leaves', async () => {
    const scope = fakeScope()
    scope.present = true
    const keeper = new PortKeeper(scope.worker)
    const kept = keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    await kept
    await vi.advanceTimersByTimeAsync(2 * CARRIER_CLAIM_TIMEOUT_MS)
    scope.present = false
    await vi.advanceTimersByTimeAsync(CARRIER_CLAIM_TIMEOUT_MS + PRESENCE_CHECK_MS)
    await expect(scope.pending[0]).resolves.toBeUndefined()
    const claim = keeper.claim(ID, TOKEN)
    await vi.advanceTimersByTimeAsync(10)
    expect(await claim).toBeNull()
  })

  it('cancels keep and activeRegistration waits immediately on abort and releases timers', async () => {
    const silent = { postMessage: vi.fn() }
    const keeper = new PortKeeper(silent)

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      keeper.keep(ID, new MessageChannel().port1, APP_ORIGIN, TOKEN, [], preAborted.signal),
    ).rejects.toThrow('keep-failed')
    const lookup = vi.fn(async () => undefined)
    expect(await activeRegistration(lookup, preAborted.signal)).toBeUndefined()
    expect(silent.postMessage).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()

    const keepAbort = new AbortController()
    const keeping = keeper.keep(
      ID,
      new MessageChannel().port1,
      APP_ORIGIN,
      TOKEN,
      [],
      keepAbort.signal,
    )
    keepAbort.abort()
    await expect(keeping).rejects.toThrow('keep-failed')

    const pollAbort = new AbortController()
    const polling = activeRegistration(async () => undefined, pollAbort.signal)
    await vi.advanceTimersByTimeAsync(0)
    pollAbort.abort()
    expect(await polling).toBeUndefined()

    const installing = Object.assign(new EventTarget(), {
      state: 'installing',
    }) as unknown as ServiceWorker
    const activatingAbort = new AbortController()
    const activating = activeRegistration(
      async () => ({ active: null, waiting: null, installing }) as ServiceWorkerRegistration,
      activatingAbort.signal,
    )
    await vi.advanceTimersByTimeAsync(0)
    activatingAbort.abort()
    expect(await activating).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})
