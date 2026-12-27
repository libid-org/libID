import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventMessage } from '../ccdp/index.js'
import type { OperationEvent } from '../events.js'
import { exactRequest } from '../testing/index.js'
import { type FakeWorker, stubWorkers } from '../testing/workers.js'
import { LIBID_RS_ATTESTED_DATA } from './fixtures/libid-rs.js'
import type { Prepare, Transcript } from './protocol.js'
import { NotaryRuntime, type NotarySession } from './session.js'

vi.mock('../assets/index.js', async (original) => ({
  ...(await original<typeof import('../assets/index.js')>()),
  assetUrl: () => 'https://ccdp.test/asset',
}))

const target = 'https://api.x.com/2/users/me'

const request = exactRequest(target)

const empty: Transcript = { sent: new Uint8Array(), received: new Uint8Array() }

let workers: FakeWorker[]

/** Every prepare message sent to the shared worker, in order. */
const prepares = (): Prepare[] =>
  workers.flatMap((worker) => worker.postMessage.mock.calls.map(([message]) => message))

/** The worker end of each session's channel, in prepare order. */
const ports = () => prepares().map((message) => message.port)

beforeEach(() => {
  workers = stubWorkers()
})

afterEach(() => {
  for (const port of ports()) port.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Prepare a session, answering `prepared` and then its send with `transcript`. */
async function sentSession(notary: NotaryRuntime, attestation?: string, transcript = empty) {
  const ready = notary.prepare(
    target,
    attestation === undefined ? undefined : { fetch: 'token-fetch', attestation },
  )
  const port = ports().at(-1)!
  port.postMessage({ type: 'initialized' })
  port.postMessage({ type: 'prepared' })
  const session = await ready
  const sent = session.send(request)
  port.postMessage({ type: 'sent', transcript })
  await sent
  return { session, port }
}

/** Reveal nothing and answer with no openings, resolving to the result awaiting attestation. */
function revealNothing(session: NotarySession, port: MessagePort) {
  const revealing = session.reveal({ sent: [], received: [] })
  port.postMessage({ type: 'revealed', openings: [] })
  return revealing
}

it.each(['https://notary.lib.id', 'https://testnet.notary.lib.id', 'https://localhost:4687'])(
  'starts the selected notary only, without retrying another network: %s [LIBID-PROVER-008]',
  async (notaryAddress) => {
    const pending = new NotaryRuntime(notaryAddress, new AbortController().signal).prepare(target)
    ports()[0].postMessage({ type: 'error' })
    await expect(pending).rejects.toThrow('Notarization failed')
    expect(workers).toHaveLength(1)
    expect(prepares()).toEqual([
      expect.objectContaining({ type: 'prepare', notaryAddress, connectNext: false }),
    ])
    expect(workers[0].terminate).toHaveBeenCalledOnce()
  },
)

it("asks the worker to open the next session's socket only when told to [LIBID-PROVER-018]", () => {
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  void notary.prepare(target, undefined, { connectNext: true })
  void notary.prepare(target)
  expect(prepares().map(({ connectNext }) => connectNext)).toEqual([true, false])
})

it('rejects invalid origins, targets and pre-aborted work before creating a worker', async () => {
  for (const address of ['http://notary.test', 'https://notary.test/', 'https://notary.test/path'])
    expect(() => new NotaryRuntime(address, new AbortController().signal)).toThrow()
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  for (const url of ['http://api.x.com/', 'https://api.x.com/#fragment', 'https://api.x.com:444/'])
    await expect(notary.prepare(url)).rejects.toThrow('Invalid notarization target')
  expect(() => new NotaryRuntime('https://notary.test', AbortSignal.abort())).toThrow()
  expect(workers).toHaveLength(0)
})

it('shares one worker, routes overlapping replies per session and keeps it alive until ceremony cleanup', async () => {
  vi.useFakeTimers()
  const abort = new AbortController()
  const notary = new NotaryRuntime('https://notary.test', abort.signal)
  const first = notary.prepare(target)
  const second = notary.prepare(target)
  expect(workers).toHaveLength(1)
  const [{ terminate }] = workers
  const [one, two] = ports()
  two.postMessage({ type: 'initialized' })
  two.postMessage({ type: 'prepared' })
  one.postMessage({ type: 'initialized' })
  one.postMessage({ type: 'prepared' })
  const [token, identity] = await Promise.all([first, second])
  const a = token.send(request)
  const b = identity.send(request)
  const transcript = (value: number) => ({
    sent: new Uint8Array([value]),
    received: new Uint8Array(),
  })
  two.postMessage({ type: 'sent', transcript: transcript(2) })
  one.postMessage({ type: 'sent', transcript: transcript(1) })
  await expect(a).resolves.toEqual(transcript(1))
  await expect(b).resolves.toEqual(transcript(2))
  const result = await revealNothing(token, one)
  one.postMessage({ type: 'attestation', attestation: { fixture: 'token' } })
  await expect(result.attestation).resolves.toEqual({ fixture: 'token' })
  expect(terminate).not.toHaveBeenCalled()
  // The other session still works after the first releases its message channel.
  const final = await revealNothing(identity, two)
  two.postMessage({ type: 'attestation', attestation: { fixture: 'identity' } })
  await expect(final.attestation).resolves.toEqual({ fixture: 'identity' })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(10000)
  expect(terminate).not.toHaveBeenCalled()
  abort.abort()
  expect(terminate).toHaveBeenCalledOnce()
  await expect(notary.prepare(target)).rejects.toThrow()
})

it('counts a session from its loaded runtime, not from its downloads', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(5_000)
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  const ready = notary.prepare(target)
  clock.mockReturnValue(90_000)
  ports()[0].postMessage({ type: 'initialized' })
  ports()[0].postMessage({ type: 'prepared' })
  expect((await ready).setupStarted).toBe(90_000)
  clock.mockRestore()
})

it('posts the exact request once and fails a send to another URL before sending [LIBID-PROVER-017]', async () => {
  const abort = new AbortController()
  const notary = new NotaryRuntime('https://notary.test', abort.signal)
  const ready = notary.prepare(target)
  const port = ports()[0]
  const received: unknown[] = []
  port.onmessage = (event) => received.push(event.data)
  port.postMessage({ type: 'initialized' })
  port.postMessage({ type: 'prepared' })
  const session = await ready
  await expect(session.reveal({ sent: [], received: [] })).rejects.toThrow(
    'Invalid notarization reveal',
  )
  await expect(session.send(exactRequest('https://api.x.com/2/oauth2/token'))).rejects.toThrow(
    'Invalid notarization send',
  )
  // Rejected calls neither reach the worker nor retire the prepared session.
  expect(notary.signal.aborted).toBe(false)
  const withBody = exactRequest(target, { method: 'POST', body: new Uint8Array([1]) })
  const sent = session.send(withBody)
  await expect(session.send(request)).rejects.toThrow('Invalid notarization send')
  await vi.waitFor(() => expect(received).toEqual([{ type: 'send', request: withBody }]))
  port.postMessage({ type: 'sent', transcript: empty })
  await expect(sent).resolves.toEqual(empty)
  expect(workers[0].terminate).not.toHaveBeenCalled()
  abort.abort()
})

it.each(['abort', 'session-error'])(
  '%s rejects sibling preparation and pending attestations and terminates the shared worker',
  async (failure) => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const events: OperationEvent[] = []
    const notary = new NotaryRuntime('https://notary.test', abort.signal, (event) =>
      events.push(event),
    )
    const { session, port } = await sentSession(notary, 'token-attestation')
    const { attestation } = await revealNothing(session, port)
    const pending = notary.prepare(target)
    const checks = Promise.all(
      [attestation, pending].map((result) =>
        failure === 'session-error'
          ? expect(result).rejects.toMatchObject({ event: 'token-attestation' })
          : expect(result).rejects.toThrow(),
      ),
    )
    if (failure === 'abort') abort.abort()
    else port.postMessage({ type: 'error' })
    await checks
    expect(events).toEqual([
      expect.objectContaining({ event: 'token-attestation', phase: 'started' }),
    ])
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await expect(session.send(request)).rejects.toThrow()
  },
)

it('lets a slow preparation finish, however long it takes, until the caller aborts [LIBID-BROWSER-010]', async () => {
  // Real immediates let the channel deliver `initialized` before the clock advances.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const delivered = () => new Promise((resolve) => setImmediate(resolve))
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  const slow = notary.prepare(target, { fetch: 'token-fetch', attestation: 'token-attestation' })
  const port = ports().at(-1)!
  port.postMessage({ type: 'initialized' })
  await delivered()
  await vi.advanceTimersByTimeAsync(600000)
  expect(notary.signal.aborted).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  port.postMessage({ type: 'prepared' })
  await expect(slow).resolves.toBeDefined()
  // A stuck one fails only with the caller's reason.
  const abort = new AbortController()
  const stuck = new NotaryRuntime('https://notary.test', abort.signal).prepare(target, {
    fetch: 'token-fetch',
    attestation: 'token-attestation',
  })
  ports().at(-1)!.postMessage({ type: 'initialized' })
  await delivered()
  await vi.advanceTimersByTimeAsync(600000)
  const reason = new Error('Caller deadline')
  abort.abort(reason)
  await expect(stuck).rejects.toBe(reason)
  expect(workers.at(-1)!.terminate).toHaveBeenCalledOnce()
})

it('exposes late worker failure after preparation through the runtime signal [LIBID-PROVER-018]', async () => {
  const parent = new AbortController()
  const notary = new NotaryRuntime('https://notary.test', parent.signal)
  const prepared = notary.prepare(target)
  ports()[0].postMessage({ type: 'initialized' })
  ports()[0].postMessage({ type: 'prepared' })
  const session = await prepared
  expect(notary.signal.aborted).toBe(false)
  workers[0].crash({ message: 'Notary worker failed' })
  expect(notary.signal.aborted).toBe(true)
  expect(notary.signal.reason).toMatchObject({ message: 'Notary worker failed' })
  expect(parent.signal.aborted).toBe(false)
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  await expect(session.send(request)).rejects.toMatchObject({ message: 'Notary worker failed' })
})

it.each([
  { event: 'token-attestation', headerBytes: 19 },
  { event: 'identity-attestation', headerBytes: 26 },
  { event: 'token-attestation', headerBytes: undefined },
])(
  'measures $event openings separately from finalization and forwards the worker response measures ($headerBytes header bytes) without exposing evidence or blocking delivery [LIBID-PROVER-007]',
  async ({ event, headerBytes }) => {
    let clock = 0
    vi.stubGlobal('performance', { timeOrigin: 10000, now: () => clock })
    const events: OperationEvent[] = []
    const abort = new AbortController()
    const notary = new NotaryRuntime('https://notary.test', abort.signal, (event) => {
      events.push(event)
      throw new Error('Broken diagnostic observer')
    })
    try {
      const { session, port } = await sentSession(notary, event, {
        sent: new Uint8Array(60),
        received: new Uint8Array(40),
      })
      clock = 10
      const pending = session.reveal({ sent: [], received: [] })
      clock = 160
      port.postMessage({ type: 'revealed', openings: [] })
      const revealed = await pending
      expect(events).toEqual([{ event, phase: 'started', timestamp: 10010 }])
      const attestation = {
        attestedData: LIBID_RS_ATTESTED_DATA,
        signature: new Uint8Array(65),
      }
      // The worker measures the response; the parent forwards it with its intervals.
      const measured = {
        'sent-bytes': 60,
        'received-bytes': 40,
        ...(headerBytes === undefined
          ? {}
          : { 'response-header-bytes': headerBytes, 'response-body-bytes': 40 - headerBytes }),
        'committed-sent-bytes': 20,
        'committed-received-bytes': 30,
        'commitment-count': 2,
      }
      clock = 190
      port.postMessage({ type: 'attestation', attestation, attributes: measured })
      await expect(revealed.attestation).resolves.toEqual(attestation)
      expect(events).toEqual([
        { event, phase: 'started', timestamp: 10010 },
        {
          event,
          phase: 'finished',
          timestamp: 10190,
          instrumentation: {
            attributes: { 'openings-ms': 150, 'finalization-ms': 30, ...measured },
          },
        },
      ])
      for (const emitted of events)
        expect(() => EventMessage.decode({ type: 'event', ...emitted })).not.toThrow()
    } finally {
      abort.abort()
    }
  },
)

it('times setup from runtime load to prepared, with the connection time, and leaves a failed one unfinished [LIBID-PROVER-007]', async () => {
  let clock = 0
  vi.stubGlobal('performance', { timeOrigin: 10000, now: () => clock })
  const events: OperationEvent[] = []
  const abort = new AbortController()
  const notary = new NotaryRuntime('https://notary.test', abort.signal, (event) =>
    events.push(event),
  )
  const names = { setup: 'token-setup', fetch: 'token-fetch', attestation: 'token-attestation' }
  try {
    const ready = notary.prepare(target, names)
    const port = ports().at(-1)!
    clock = 5
    port.postMessage({ type: 'initialized' })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    clock = 2505
    port.postMessage({ type: 'prepared', attributes: { 'connect-ms': 600 } })
    await ready
    expect(events).toEqual([
      { event: 'token-setup', phase: 'started', timestamp: 10005 },
      {
        event: 'token-setup',
        phase: 'finished',
        timestamp: 12505,
        instrumentation: { attributes: { 'connect-ms': 600 } },
      },
    ])
    for (const emitted of events)
      expect(() => EventMessage.decode({ type: 'event', ...emitted })).not.toThrow()
    const failing = notary.prepare(target, { ...names, setup: 'identity-setup' })
    const failed = ports().at(-1)!
    failed.postMessage({ type: 'initialized' })
    failed.postMessage({ type: 'error', message: 'Notary WebSocket closed' })
    await expect(failing).rejects.toMatchObject({ event: 'token-fetch' })
    expect(events.slice(2)).toEqual([
      { event: 'identity-setup', phase: 'started', timestamp: 12505 },
    ])
  } finally {
    abort.abort()
  }
})

it("names the failed session's own operation in the siblings its failure aborts", async () => {
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  const token = notary.prepare(target, { fetch: 'token-fetch', attestation: 'token-attestation' })
  const identity = notary.prepare(target, {
    fetch: 'identity-fetch',
    attestation: 'identity-attestation',
  })
  const [, identityPort] = ports()
  identityPort.postMessage({ type: 'error', message: 'identity setup failed' })
  const failure = {
    name: 'CeremonyError',
    event: 'identity-fetch',
    message: 'identity setup failed',
  }
  await expect(identity).rejects.toMatchObject(failure)
  await expect(token).rejects.toMatchObject(failure)
})

describe('the page state a lost connection names [LIBID-PROVER-018]', () => {
  const closed = 'unexpected end of file (notary connection closed: 1006 silent 3.0 s)'
  const setupFailed = 'unexpected end of file (notary connection closed: 1011 SETUP_FAILED)'
  let page: EventTarget & { hidden: boolean }
  const show = (hidden: boolean) => {
    page.hidden = hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  /** Prepare a session, run `during` while it runs, then fail it with `message`. */
  const fail = (message: string, during: () => void) => {
    const session = new NotaryRuntime('https://notary.test', new AbortController().signal).prepare(
      target,
    )
    during()
    ports().at(-1)?.postMessage({ type: 'error', message })
    return session
  }

  beforeEach(() => {
    page = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', page)
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['visible throughout', () => {}, closed],
    ['hidden, then shown', () => (show(true), show(false)), `${closed} (page hidden)`],
    [
      'hidden, frozen, resumed and hidden again',
      () => (show(true), page.dispatchEvent(new Event('resume')), show(true)),
      `${closed} (page frozen)`,
    ],
  ])('names a page %s', async (_, during, message) => {
    await expect(fail(closed, during)).rejects.toMatchObject({ message })
  })

  it('names a page already hidden when the session started', async () => {
    page.hidden = true
    await expect(fail(closed, () => {})).rejects.toMatchObject({
      message: `${closed} (page hidden)`,
    })
  })

  it("leaves any other failure's text as the worker wrote it, which callers match to its end", async () => {
    await expect(
      fail(setupFailed, () => (show(true), page.dispatchEvent(new Event('resume')))),
    ).rejects.toMatchObject({ message: setupFailed })
  })

  it('stops watching the page once the session ends', async () => {
    const add = vi.spyOn(page, 'addEventListener')
    const remove = vi.spyOn(page, 'removeEventListener')
    await expect(fail(closed, () => {})).rejects.toThrow()
    expect(add.mock.calls.map(([type, listener]) => [type, listener])).toEqual(
      remove.mock.calls.map(([type, listener]) => [type, listener]),
    )
    expect(add.mock.calls.map(([type]) => type)).toEqual(['visibilitychange', 'resume'])
  })
})

it('rejects reveal when its start event synchronously aborts the session', async () => {
  const abort = new AbortController()
  const reason = new Error('Connection ended during event forwarding')
  const notary = new NotaryRuntime('https://notary.test', abort.signal, () => abort.abort(reason))
  const { session } = await sentSession(notary, 'token-attestation')
  await expect(session.reveal({ sent: [], received: [] })).rejects.toBe(reason)
  expect(workers[0].terminate).toHaveBeenCalledOnce()
})

it.each(['send', 'reveal', 'attestation'])(
  '%s stalls wait for the caller, whose abort rejects pending and sibling work [LIBID-BROWSER-010]',
  async (stage) => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const notary = new NotaryRuntime('https://notary.test', abort.signal)
    const ready = notary.prepare(target)
    const port = ports()[0]
    port.postMessage({ type: 'initialized' })
    port.postMessage({ type: 'prepared' })
    const session = await ready
    const sent = session.send(request)
    const sibling = notary.prepare(target)
    let pending: Promise<unknown> = sent
    if (stage !== 'send') {
      port.postMessage({ type: 'sent', transcript: empty })
      await sent
      const revealing = session.reveal({ sent: [], received: [] })
      pending = revealing
      if (stage === 'attestation') {
        port.postMessage({ type: 'revealed', openings: [] })
        pending = (await revealing).attestation
      }
    }
    await vi.advanceTimersByTimeAsync(600000)
    expect(notary.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    const reason = new Error('Caller deadline')
    const checks = Promise.all([
      expect(pending).rejects.toBe(reason),
      expect(sibling).rejects.toBe(reason),
    ])
    abort.abort(reason)
    await checks
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    await expect(session.send(request)).rejects.toBe(reason)
  },
)

it('rejects a final attestation before openings instead of leaving reveal pending', async () => {
  vi.useFakeTimers()
  const notary = new NotaryRuntime('https://notary.test', new AbortController().signal)
  const { session, port } = await sentSession(notary)
  const revealing = session.reveal({ sent: [], received: [] })
  port.postMessage({ type: 'attestation', attestation: {} })
  await expect(revealing).rejects.toThrow('Unexpected notarization result')
  expect(notary.signal.aborted).toBe(true)
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('detaches port1 handlers and closes the port on session completion and abort', async () => {
  const OriginalChannel = globalThis.MessageChannel
  const channels: { port1: MessagePort; close: ReturnType<typeof vi.spyOn> }[] = []
  vi.stubGlobal(
    'MessageChannel',
    class extends OriginalChannel {
      constructor() {
        super()
        channels.push({ port1: this.port1, close: vi.spyOn(this.port1, 'close') })
      }
    },
  )
  const abort = new AbortController()
  const notary = new NotaryRuntime('https://notary.test', abort.signal)

  // Normal completion detaches handlers and closes port1.
  const { session, port } = await sentSession(notary)
  const { attestation } = await revealNothing(session, port)
  port.postMessage({ type: 'attestation', attestation: { fixture: 'ok' } })
  await expect(attestation).resolves.toEqual({ fixture: 'ok' })
  expect(channels[0].close).toHaveBeenCalledOnce()
  expect(channels[0].port1.onmessage).toBeNull()
  expect(channels[0].port1.onmessageerror).toBeNull()

  // Abort while pending also detaches handlers and closes port1.
  const pending = notary.prepare(target)
  abort.abort(new Error('Cancelled'))
  await expect(pending).rejects.toThrow('Cancelled')
  expect(channels[1].close).toHaveBeenCalledOnce()
  expect(channels[1].port1.onmessage).toBeNull()
  expect(channels[1].port1.onmessageerror).toBeNull()
})
