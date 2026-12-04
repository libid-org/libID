import { PopupWindow } from '@libid/popup'
import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveAuthorizationDigest } from '../../platforms/authorization.js'
import { buildGooglePublicInputs } from '../../platforms/google/1/validation.js'
import { b64urlDecode, b64urlEncode } from '../../primitives.js'
import { CEREMONY_ID, ccdpClient, testnet } from '../../testing/index.js'
import type { CCDPClient } from '../client/client.js'
import { type HandoffClient, type HandoffStore, receiveHandoff } from './handoff.js'
import { newSecret, open, requestRecord, resultRecord, seal, storeKey } from './records.js'

const PAGE = 'https://app.test/handoff'
const config = { ccdpOrigin: 'https://ccdp.test', platforms: { google: { clientId: 'client' } } }
const identity = {
  platformId: 'google' as const,
  oauthClientId: 'client',
  userId: '123456789012345678901',
  userName: 'a@b.c',
}
const domain = new Uint8Array(32)
const data = new Uint8Array([1, 2])

/** The application's store: write-once, in memory. */
function memoryStore() {
  const values = new Map<string, string>()
  return {
    values,
    put: vi.fn(async (key: string, value: string) => {
      if (values.has(key)) throw new Error('Already written')
      values.set(key, value)
    }),
    get: vi.fn(async (key: string) => values.get(key) ?? null),
  } satisfies HandoffStore & { values: Map<string, string> }
}

const linkParts = (url: string) => {
  const params = new URLSearchParams(new URL(url).hash.slice(1))
  return { id: params.get('handoff')!, secret: b64urlDecode(params.get('secret')!)! }
}

/** A Google proof for `digest`, as CCDP delivers one. */
function proof(digest: Uint8Array, claimed = identity) {
  const fields = { tokenExpiresAt: 42, signingKeyModulus: new Uint8Array(256) }
  return {
    identityProof: new Uint8Array([1]),
    ...fields,
    publicInputs: buildGooglePublicInputs(digest, claimed, fields),
  }
}

const event = (event: string, phase: 'started' | 'finished', timestamp: number) => ({
  type: 'event',
  event,
  phase,
  timestamp,
})

/** Drive a run to the point where CCDP delivers its outcome. */
function reachProving(c: FakeConnection) {
  c.receive(event('prefetch-dispatch', 'finished', 1))
  c.receive(event('prover', 'started', 3))
}

/** The digest the run authorized, from its provider navigation. */
const authorized = (c: FakeConnection) =>
  b64urlDecode(new URL(c.navigations.filter((n) => n.away).at(-1)!.url).searchParams.get('nonce')!)!

let ccdp: CCDPClient
beforeEach(async () => {
  ccdp = await ccdpClient(config)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Handoff records [TEST-HANDOFF-01]', () => {
  it('open only under their own secret, handoff and kind', async () => {
    const secret = newSecret()
    const record = { version: 1, status: 'denied' }
    const sealed = await seal(secret, CEREMONY_ID, 'result', record)
    await expect(open(secret, CEREMONY_ID, 'result', sealed)).resolves.toEqual(record)
    const flipped = b64urlDecode(sealed)!
    flipped[20] ^= 1
    for (const [key, id, kind, value] of [
      [newSecret(), CEREMONY_ID, 'result', sealed],
      [secret, crypto.randomUUID(), 'result', sealed],
      [secret, CEREMONY_ID, 'request', sealed],
      [secret, CEREMONY_ID, 'result', b64urlEncode(flipped)],
      [secret, CEREMONY_ID, 'result', 'AAAA'],
    ] as const)
      await expect(open(key, id, kind, value)).rejects.toThrow(/^Invalid handoff record$/)
  })

  it('carry byte arrays and refuse what they cannot encode', async () => {
    const secret = newSecret()
    const request = {
      version: 1,
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
    }
    const opened = await open(
      secret,
      CEREMONY_ID,
      'request',
      await seal(secret, CEREMONY_ID, 'request', request),
    )
    expect(requestRecord(opened)).toEqual({ ...request, version: undefined })
    await expect(seal(secret, CEREMONY_ID, 'request', { $bytes: 'AA' })).rejects.toThrow('Reserved')
    await expect(seal(secret, CEREMONY_ID, 'request', { n: Number.NaN })).rejects.toThrow(
      'Unencodable',
    )
  })

  it('accept only their exact fields', () => {
    const request = {
      version: 1,
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
    }
    const { transactionData: _, ...missing } = request
    for (const value of [{ ...request, extra: 1 }, missing, { ...request, version: 2 }])
      expect(() => requestRecord(value)).toThrow('Invalid handoff request')
    for (const value of [
      { version: 1, status: 'denied', extra: 1 },
      { version: 1, status: 'accepted', authorizationNonce: 'AA', identityProof: {} },
      { version: 1, status: 'accepted', identityProof: {} },
    ])
      expect(() => resultRecord(value)).toThrow('Invalid handoff result')
  })
})

describe('Requesting Document [TEST-HANDOFF-03]', () => {
  it('exposes the link only once the encrypted request is stored', async () => {
    const store = memoryStore()
    let release!: () => void
    store.put.mockImplementationOnce(async (key, value) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      store.values.set(key, value)
    })
    let handoff: unknown
    const pending = ccdp.handoff(store, `${PAGE}?a=1`, 'google', domain, data).then((h) => {
      handoff = h
      return h
    })
    await vi.waitFor(() => expect(store.put).toHaveBeenCalledOnce())
    expect(handoff).toBeUndefined()
    release()
    const { url } = await pending
    const { id, secret } = linkParts(url)
    expect(url.startsWith(`${PAGE}?a=1#handoff=${id}&secret=`)).toBe(true)
    expect([...store.values.keys()]).toEqual([storeKey(id, 'request')])
    // The store holds ciphertext only.
    expect([...store.values.values()].join()).not.toContain(b64urlEncode(secret))
  })

  it('validates its inputs as a popup run does', async () => {
    const store = memoryStore()
    expect(() => ccdp.handoff(store, PAGE, 'google', new Uint8Array(31), data)).toThrow(
      'Operation domain must be 32 bytes',
    )
    expect(() => ccdp.handoff(store, PAGE, 'x', domain, data)).toThrow('Invalid ceremony selection')
    for (const page of [`${PAGE}#a`, 'http://app.test/handoff', 'https://u:p@app.test/'])
      await expect(ccdp.handoff(store, page, 'google', domain, data)).rejects.toThrow(
        'Invalid handoff page',
      )
    await expect(
      ccdp.handoff(store, 'http://localhost:5173/handoff', 'google', domain, data),
    ).resolves.toMatchObject({ url: expect.stringMatching(/^http:\/\/localhost:5173\/handoff#/) })
    expect(store.values.size).toBe(1)
  })

  it('reports an expired request and stops on its signal', async () => {
    const store = memoryStore()
    const handoff = await ccdp.handoff(store, PAGE, 'google', domain, data)
    const controller = new AbortController()
    const waiting = handoff.proveUserIdentity(controller.signal)
    controller.abort(new Error('left'))
    await expect(waiting).rejects.toThrow('left')
    store.values.clear()
    await expect(handoff.proveUserIdentity()).rejects.toThrow('This request has expired')
    await expect(ccdp.resumeHandoff(store, handoff.url)).rejects.toThrow('This request has expired')
  })

  it.each([
    ['a browser', {}, {}, ['open', 'noopener']],
    ['Rabby on Android', { ReactNativeWebView: {} }, { brands: ['Android WebView'] }, ['open']],
    ['Rabby on iOS', { ReactNativeWebView: {}, webkit: { messageHandlers: {} } }, {}, ['assign']],
    ['OKX on iOS', { webkit: { messageHandlers: {} } }, {}, []],
    ['OKX on Android', {}, { brands: ['Android WebView'] }, []],
  ] as const)(
    'opens the system browser only where a way is known: %s [REQ-HANDOFF-05]',
    async (_, window, hints, expected) => {
      const handoff = await ccdp.handoff(memoryStore(), PAGE, 'google', domain, data)
      const calls: unknown[][] = []
      vi.stubGlobal('window', {
        ...window,
        open: (...args: unknown[]) => calls.push(['open', ...args]),
        location: { assign: (...args: unknown[]) => calls.push(['assign', ...args]) },
      })
      vi.stubGlobal('navigator', {
        userAgentData: {
          brands: ('brands' in hints ? hints.brands : []).map((brand) => ({ brand })),
        },
      })
      expect(handoff.canOpen).toBe(expected.length > 0)
      expect(handoff.open()).toBe(expected.length > 0)
      if (expected[0] === 'assign') expect(calls).toEqual([['assign', `x-safari-${handoff.url}`]])
      else if (expected[0] === 'open')
        expect(calls).toEqual([['open', handoff.url, '_blank', ...expected.slice(1)]])
      else expect(calls).toEqual([])
    },
  )
})

describe('Result acceptance [TEST-HANDOFF-04]', () => {
  /** Write a Result for `handoff` as a Handoff Document (or anyone holding the link) could. */
  async function writeResult(store: HandoffStore, url: string, record: object) {
    const { id, secret } = linkParts(url)
    await store.put(
      storeKey(id, 'result'),
      await seal(secret, id, 'result', { version: 1, ...record }),
    )
  }
  const nonce = crypto.getRandomValues(new Uint8Array(32))
  const digestFor = (transactionData: Uint8Array) =>
    deriveAuthorizationDigest({
      operationDomain: domain,
      transactionData,
      authorizationNonce: nonce,
      platformCeremonyVersion: 1,
    })
  const accepted = (digest: Uint8Array, claimed = identity, authorizationNonce = nonce) => ({
    status: 'accepted',
    authorizationNonce,
    identityProof: { type: 'identity-proof', identity: claimed, proof: proof(digest) },
  })

  it('accepts a proof of its own digest, and a denial', async () => {
    const store = memoryStore()
    const handoff = await ccdp.handoff(store, PAGE, 'google', domain, data)
    await writeResult(store, handoff.url, accepted(digestFor(data)))
    await expect(handoff.proveUserIdentity()).resolves.toMatchObject({
      status: 'accepted',
      identity,
      oauthProof: { authorizationNonce: nonce },
    })
    const denied = await ccdp.handoff(store, PAGE, 'google', domain, data)
    await writeResult(store, denied.url, { status: 'denied' })
    await expect(denied.proveUserIdentity()).resolves.toEqual({ status: 'denied' })
  })

  it.each([
    ['another request', accepted(digestFor(new Uint8Array([3])))],
    ['another client', accepted(digestFor(data), { ...identity, oauthClientId: 'other' })],
    ['another platform', accepted(digestFor(data), { ...identity, platformId: 'x' as 'google' })],
    ['a short nonce', accepted(digestFor(data), identity, nonce.slice(1))],
    ['a malformed proof', { status: 'accepted', authorizationNonce: nonce, identityProof: {} }],
  ])('rejects a result for %s', async (_, record) => {
    const store = memoryStore()
    const handoff = await ccdp.handoff(store, PAGE, 'google', domain, data)
    await writeResult(store, handoff.url, record)
    await expect(handoff.proveUserIdentity()).rejects.toMatchObject({
      name: 'CeremonyError',
      event: 'handoff',
      message: 'The result that came back does not match this request. Start again.',
    })
  })
})

describe('Handoff Document [TEST-HANDOFF-02] [TEST-HANDOFF-05]', () => {
  const click = () =>
    ({ preventDefault: vi.fn() }) as unknown as MouseEvent & {
      preventDefault: ReturnType<typeof vi.fn>
    }

  /** The Handoff Document's page, opened at `link`, in a browser or an embedded one. */
  function openPage(link: string, embedded = false) {
    const location = new URL(link)
    vi.stubGlobal('location', location)
    const replaceState = vi.fn((_: unknown, __: string, url: string) => {
      location.href = new URL(url, location).href
    })
    vi.stubGlobal('history', { state: null, replaceState })
    if (embedded)
      vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Android WebView' }] } })
    return replaceState
  }

  /** The client lent to the handoff, with a scripted popup connection per run. */
  function lent(connections: FakeConnection[]): HandoffClient {
    return {
      select: (platformId, operationDomain, transactionData, version) => ({
        platformId,
        version: version ?? (1 as never),
        operationDomain,
        transactionData,
      }),
      clientId: () => 'client',
      connect: () => {
        const c = fakeConnection({ connectionId: CEREMONY_ID, peerOrigin: 'https://ccdp.test' })
        connections.push(c)
        return c
      },
      run: (conn, s) =>
        ccdp.new(conn, s.platformId, testnet, s.operationDomain, s.transactionData, s.version),
    }
  }

  it('captures and clears the fragment before reading the store', async () => {
    const store = memoryStore()
    const { url } = await ccdp.handoff(store, PAGE, 'google', domain, data)
    const replaceState = openPage(url)
    const received = await ccdp.receiveHandoff(store, testnet)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/handoff')
    expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(
      store.get.mock.invocationCallOrder.at(-1)!,
    )
    expect(location.hash).toBe('')
    expect(received).toMatchObject({
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
      embedded: false,
      url,
    })
  })

  it('rejects a fragment that is not exactly a link', async () => {
    const store = memoryStore()
    const { url } = await ccdp.handoff(store, PAGE, 'google', domain, data)
    const { hash } = new URL(url)
    openPage(PAGE)
    for (const fragment of [
      `${hash}&x=1`,
      hash.replace(/&secret=.*/, ''),
      hash.replace(/secret=./, 'secret='),
      hash.replace(/handoff=./, 'handoff=X'),
    ])
      await expect(ccdp.receiveHandoff(store, testnet, fragment)).rejects.toThrow(
        'Invalid handoff link',
      )
  })

  it('starts nothing when itself embedded', async () => {
    const store = memoryStore()
    const { url } = await ccdp.handoff(store, PAGE, 'google', domain, data)
    openPage(url, true)
    const connections: FakeConnection[] = []
    const received = await receiveHandoff(lent(connections), store)
    expect(received.embedded).toBe(true)
    const activation = click()
    expect(() => received.start(activation)).toThrow('An embedded browser cannot run the ceremony')
    expect(activation.preventDefault).toHaveBeenCalledOnce()
    expect(connections).toEqual([])
  })

  it('returns the run result to the requesting page once, which accepts it as its own', async () => {
    const store = memoryStore()
    const handoff = await ccdp.handoff(store, PAGE, 'google', domain, data)
    // The requesting page waits until it is shown again.
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
    vi.stubGlobal('document', page)
    const delivered = handoff.proveUserIdentity()
    vi.spyOn(PopupWindow, 'fromAnchor').mockReturnValue({} as PopupWindow)
    openPage(handoff.url)
    const connections: FakeConnection[] = []
    const received = await receiveHandoff(lent(connections), store)

    const run = received.start(click())
    const result = run.proveUserIdentity()
    const [c] = connections
    reachProving(c)
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    const popupResult = await result
    expect(popupResult.status).toBe('accepted')
    expect(c.ended).toBe(true)
    const { id } = linkParts(handoff.url)
    const stored = store.values.get(storeKey(id, 'result'))
    expect(stored).toBeDefined()

    page.visibilityState = 'visible'
    page.dispatchEvent(new Event('visibilitychange'))
    await expect(delivered).resolves.toEqual(popupResult)
    await expect(
      (await ccdp.resumeHandoff(store, handoff.url)).proveUserIdentity(),
    ).resolves.toEqual(popupResult)

    // A second run cannot replace the first Result.
    const again = received.start(click()).proveUserIdentity()
    const second = connections[1]
    reachProving(second)
    second.receive({ type: 'identity-proof', identity, proof: proof(authorized(second)) })
    await expect(again).rejects.toThrow('This link may have been used already')
    expect(store.values.get(storeKey(id, 'result'))).toBe(stored)
  })

  it('stores a denial, and nothing for a failed run', async () => {
    const store = memoryStore()
    const handoff = await ccdp.handoff(store, PAGE, 'google', domain, data)
    vi.spyOn(PopupWindow, 'fromAnchor').mockReturnValue({} as PopupWindow)
    openPage(handoff.url)
    const connections: FakeConnection[] = []
    const received = await receiveHandoff(lent(connections), store)
    const failed = received.start(click()).proveUserIdentity()
    connections[0].receive({ type: 'ceremony-failed', event: 'identity-fetch', message: 'Failed' })
    await expect(failed).rejects.toThrow()
    expect(store.values.size).toBe(1)
    const denied = received.start(click()).proveUserIdentity()
    reachProving(connections[1])
    connections[1].receive({ type: 'user-denied' })
    await expect(denied).resolves.toEqual({ status: 'denied' })
    await expect(handoff.proveUserIdentity()).resolves.toEqual({ status: 'denied' })
  })
})
