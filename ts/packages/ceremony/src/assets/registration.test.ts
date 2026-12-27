import { afterEach, expect, it, type Mock, vi } from 'vitest'
import {
  claimRootWorker,
  dispatchPrefetch,
  drainJournal,
  pauseDownloads,
  registerRootWorker,
  releaseDownloads,
  remainingDownloads,
} from './registration.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const ORIGIN = 'https://ccdp.example'

const SCRIPT = `${ORIGIN}/ccdp/worker.${'a'.repeat(64)}.js`
const OLD_SCRIPT = `${ORIGIN}/ccdp/worker.${'b'.repeat(64)}.js`

type FakeServiceWorker = EventTarget & {
  state: ServiceWorkerState
  scriptURL: string
  postMessage: Mock<(message: unknown, transfer: MessagePort[]) => void>
}

/** A Service Worker double; when given, `reply` answers every message on its transferred port. */
function serviceWorker(state: ServiceWorkerState, reply?: unknown, scriptURL = SCRIPT) {
  const worker: FakeServiceWorker = Object.assign(new EventTarget(), {
    state,
    scriptURL,
    postMessage: vi.fn((_message: unknown, [port]: MessagePort[]) => {
      if (reply === undefined) return
      port.postMessage(reply)
      port.close()
    }),
  })
  return worker as unknown as ServiceWorker & FakeServiceWorker
}

/** A registration double; unset worker slots are null, as the browser reports them. */
function registration(
  scope: string,
  workers: Partial<Record<'active' | 'waiting' | 'installing', FakeServiceWorker | object>> = {},
) {
  const double = Object.assign(new EventTarget(), {
    scope,
    active: null,
    waiting: null,
    installing: null,
    unregister: vi.fn(async () => true),
    update: vi.fn(async () => double),
    ...workers,
  })
  return double as unknown as ServiceWorkerRegistration & { unregister: Mock; update: Mock }
}

/** Stub the container: `register` and `getRegistration` resolve `current`. */
function install(
  current: Partial<ServiceWorkerRegistration> | undefined,
  registrations = [current],
) {
  vi.stubGlobal('location', { origin: ORIGIN })
  const container = Object.assign(new EventTarget(), {
    controller: null as unknown,
    register: vi.fn().mockResolvedValue(current),
    getRegistration: vi.fn().mockResolvedValue(current),
    getRegistrations: vi.fn().mockResolvedValue(registrations),
  })
  vi.stubGlobal('navigator', { serviceWorker: container })
  return container
}

it.each(['activating', 'activated'] as const)(
  'reuses a matching %s worker without an update check or wait timers [TEST-DIST-08]',
  async (state) => {
    const active = serviceWorker(state, { dispatched: true })
    const root = registration(`${ORIGIN}/`, { active })
    const container = install(root)
    const rootListen = vi.spyOn(root, 'addEventListener')
    const workerListen = vi.spyOn(active, 'addEventListener')
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const setPoll = vi.spyOn(globalThis, 'setInterval')
    const selected = await registerRootWorker(SCRIPT)
    expect(selected).toBe(active)
    expect(rootListen).not.toHaveBeenCalled()
    expect(workerListen).not.toHaveBeenCalled()
    expect(setTimer).not.toHaveBeenCalled()
    expect(setPoll).not.toHaveBeenCalled()
    setTimer.mockRestore()
    setPoll.mockRestore()
    await dispatchPrefetch(selected, 'google/1')
    expect(active.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: 'ceremony-prefetch', profile: 'google/1' },
      expect.any(Array),
    )
    expect(container.register).toHaveBeenCalledExactlyOnceWith(SCRIPT, {
      scope: '/',
      type: 'module',
      updateViaCache: 'all',
    })
    expect(root.update).not.toHaveBeenCalled()
  },
)

it('dispatches to the matching replacement while an older worker remains active [LIBID-ASSET-014] [TEST-DIST-08]', async () => {
  const previous = serviceWorker('activated', { dispatched: true }, OLD_SCRIPT)
  const worker = serviceWorker('installing', { dispatched: true })
  const root = registration(`${ORIGIN}/`, { active: previous, installing: worker })
  install(root)
  const ready = registerRootWorker(SCRIPT)
  let settled = false
  void ready.then(() => {
    settled = true
  })
  await vi.waitFor(() => expect(navigator.serviceWorker.register).toHaveBeenCalled())
  expect(settled).toBe(false)
  Object.assign(root, { installing: null, waiting: worker })
  worker.state = 'installed'
  worker.dispatchEvent(new Event('statechange'))
  // Waiting Workers can receive dispatch without having to control this page.
  await dispatchPrefetch(await ready, 'google/1')
  expect(worker.postMessage).toHaveBeenCalledOnce()
  expect(previous.postMessage).not.toHaveBeenCalled()
})

it('selects an already waiting matching Worker instead of the old active one [TEST-DIST-08]', async () => {
  const previous = serviceWorker('activated', { dispatched: true }, OLD_SCRIPT)
  const worker = serviceWorker('installed', { dispatched: true })
  install(registration(`${ORIGIN}/`, { active: previous, waiting: worker }))
  await dispatchPrefetch(await registerRootWorker(SCRIPT), 'google/1')
  expect(worker.postMessage).toHaveBeenCalledOnce()
  expect(previous.postMessage).not.toHaveBeenCalled()
})

it('says the browser cannot run the sign-in when it has no Service Workers', async () => {
  vi.stubGlobal('location', { origin: ORIGIN })
  vi.stubGlobal('navigator', {})
  await expect(registerRootWorker(SCRIPT)).rejects.toThrow(
    "This browser can't run the sign-in. Open the site in Safari or Chrome.",
  )
})

it('never falls back to an old Worker when installation stalls [TEST-DIST-08]', async () => {
  vi.useFakeTimers()
  const previous = serviceWorker('activated', { dispatched: true }, OLD_SCRIPT)
  install(registration(`${ORIGIN}/`, { active: previous, installing: serviceWorker('installing') }))
  const failed = expect(registerRootWorker(SCRIPT)).rejects.toThrow(
    'Service Worker installation timed out',
  )
  await vi.advanceTimersByTimeAsync(15000)
  await failed
  expect(previous.postMessage).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('observes readiness when a concurrent popup loses worker statechange notifications', async () => {
  vi.useFakeTimers()
  const worker = serviceWorker('installing')
  install(registration(`${ORIGIN}/`, { installing: worker }))
  const ready = registerRootWorker(SCRIPT)
  await vi.advanceTimersByTimeAsync(0)
  worker.state = 'installed'
  await vi.advanceTimersByTimeAsync(50)
  await expect(ready).resolves.toBe(worker)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([
  [
    registration(`${ORIGIN}/ccdp/v1/`, { active: serviceWorker('activated') }),
    'Incorrect Service Worker scope',
  ],
  [registration(`${ORIGIN}/`), 'Missing build-pinned Service Worker'],
  [
    registration(`${ORIGIN}/`, { active: serviceWorker('activated', undefined, OLD_SCRIPT) }),
    'Missing build-pinned Service Worker',
  ],
  [
    registration(`${ORIGIN}/`, {
      active: serviceWorker('activated', undefined, OLD_SCRIPT),
      installing: serviceWorker('redundant'),
    }),
    'Service Worker failed',
  ],
])('rejects an unusable registration: %s', async (current, reason) => {
  vi.useFakeTimers()
  install(current)
  const rejected = expect(registerRootWorker(SCRIPT)).rejects.toThrow(reason)
  // A pinned Worker that never appears fails once the installation bound passes.
  await vi.advanceTimersByTimeAsync(15000)
  await rejected
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['updatefound', 'a sampled slot'])(
  'waits for the pinned Worker that a resolved register() does not show yet, via %s [TEST-DIST-08]',
  async (signal) => {
    vi.useFakeTimers()
    const previous = serviceWorker('activated', undefined, OLD_SCRIPT)
    const current = registration(`${ORIGIN}/`, { active: previous })
    install(current)
    const ready = registerRootWorker(SCRIPT)
    await vi.advanceTimersByTimeAsync(0)
    const worker = serviceWorker('installed')
    Object.assign(current, { waiting: worker })
    if (signal === 'updatefound') current.dispatchEvent(new Event('updatefound'))
    else await vi.advanceTimersByTimeAsync(50)
    await expect(ready).resolves.toBe(worker)
    expect(vi.getTimerCount()).toBe(0)
  },
)

it.each([
  [{ dispatched: false }, 'Asset profile not served'],
  [{ dispatched: 'yes' }, 'Invalid dispatch acknowledgement'],
  [null, 'Invalid dispatch acknowledgement'],
  [{ received: 4, total: 4, arrived: true }, 'Invalid dispatch acknowledgement'],
])('rejects an unsuccessful dispatch: %s [LIBID-ASSET-014]', async (reply, error) => {
  await expect(dispatchPrefetch(serviceWorker('activated', reply), 'google/1')).rejects.toThrow(
    error,
  )
})

it.each([
  [
    { dispatched: true, cached: 3, fetched: 2 },
    { cached: 3, fetched: 2 },
  ],
  [{ dispatched: true }, undefined],
  [{ dispatched: true, cached: 1, fetched: -1 }, undefined],
  [{ dispatched: true, cached: 1.5, fetched: 0 }, undefined],
])(
  'returns the reported cache counts of %j, or none [LIBID-BROWSER-029]',
  async (reply, counts) => {
    expect(await dispatchPrefetch(serviceWorker('activated', reply), 'google/1')).toEqual({
      assets: counts,
      firstWaveMs: 0,
    })
  },
)

it('reports a dispatch that cannot be posted', async () => {
  const worker = serviceWorker('activated')
  worker.postMessage.mockImplementation(() => {
    throw new DOMException('Worker is gone', 'InvalidStateError')
  })
  await expect(dispatchPrefetch(worker, 'x/1')).rejects.toThrow('Asset dispatch failed')
})

it('bounds dispatch acknowledgement and releases timers when the worker never replies', async () => {
  vi.useFakeTimers()
  const failed = expect(dispatchPrefetch(serviceWorker('activated'), 'google/1')).rejects.toThrow(
    'Asset dispatch timed out',
  )
  await vi.advanceTimersByTimeAsync(15000)
  await failed
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps a page the root worker already controls without claiming it', async () => {
  const active = serviceWorker('activated', { claimed: true })
  const container = install(registration(`${ORIGIN}/`, { active }))
  container.controller = active
  await claimRootWorker()
  expect(container.getRegistration).toHaveBeenCalledExactlyOnceWith('/')
  expect(active.postMessage).not.toHaveBeenCalled()
})

it.each(['controllerchange', 'claim reply'])(
  'claims an uncontrolled page through the root worker, settling on its %s [LIBID-ASSET-020]',
  async (signal) => {
    const active = serviceWorker('activated')
    const container = install(registration(`${ORIGIN}/`, { active }))
    const claimed = vi.fn()
    const claiming = claimRootWorker().then(claimed)
    await vi.waitFor(() =>
      expect(active.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ceremony-claim' }, [
        expect.any(MessagePort),
      ]),
    )
    expect(claimed).not.toHaveBeenCalled()
    // Either signal alone settles the claim once the root worker controls the page.
    container.controller = active
    if (signal === 'controllerchange') container.dispatchEvent(new Event('controllerchange'))
    else active.postMessage.mock.calls[0][1][0].postMessage({ claimed: true })
    await claiming
    expect(claimed).toHaveBeenCalledOnce()
  },
)

it.each([
  ['no registration', undefined],
  [
    'a nested registration',
    registration(`${ORIGIN}/ccdp/v1/`, { active: serviceWorker('activated') }),
  ],
  [
    'an inactive root registration',
    registration(`${ORIGIN}/`, { installing: serviceWorker('installing') }),
  ],
])('refuses to claim through %s', async (_, current) => {
  install(current)
  await expect(claimRootWorker()).rejects.toThrow('Missing root Service Worker')
})

it('bounds control and releases timers when the claim never takes effect', async () => {
  vi.useFakeTimers()
  const active = serviceWorker('activated', { claimed: true })
  install(registration(`${ORIGIN}/`, { active }))
  const failed = expect(claimRootWorker()).rejects.toThrow('Service Worker control timed out')
  await vi.advanceTimersByTimeAsync(15000)
  await failed
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects a claim that cannot be posted and releases its timer', async () => {
  vi.useFakeTimers()
  const active = serviceWorker('activated')
  const reason = new DOMException('Worker is gone', 'InvalidStateError')
  active.postMessage.mockImplementation(() => {
    throw reason
  })
  install(registration(`${ORIGIN}/`, { active }))
  await expect(claimRootWorker()).rejects.toBe(reason)
  expect(vi.getTimerCount()).toBe(0)
})

it("waits for the profile's first wave, passing its progress, without a deadline [LIBID-BROWSER-029]", async () => {
  vi.useFakeTimers()
  const worker = serviceWorker('activated')
  let reply!: MessagePort
  worker.postMessage.mockImplementation((_message, [port]) => {
    reply = port
  })
  const progress = vi.fn()
  let arrived = false
  const waiting = dispatchPrefetch(worker, 'x/1', undefined, progress).then((result) => {
    expect(result.assets).toEqual({ cached: 1, fetched: 2 })
    expect(result.firstWaveMs).toBeGreaterThan(15000)
    arrived = true
  })
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(
    { type: 'ceremony-prefetch', profile: 'x/1' },
    expect.any(Array),
  )
  reply.postMessage({ dispatched: true, firstWave: true, cached: 1, fetched: 2 })
  await vi.advanceTimersByTimeAsync(0)
  // Reports keep the wait going well past the silence that would end it.
  for (let received = 0; received < 4; received++) {
    reply.postMessage({ received, total: 4 })
    await vi.advanceTimersByTimeAsync(9_000)
  }
  expect(arrived).toBe(false)
  reply.postMessage({ received: 4, total: 4, arrived: true })
  await vi.advanceTimersByTimeAsync(0)
  await waiting
  expect(progress.mock.calls).toEqual([
    [0, 4, 0],
    [1, 4, 9_000],
    [2, 4, 18_000],
    [3, 4, 27_000],
    [4, 4, 36_000],
  ])
})

it('waits on while a file that began anew catches up [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  const worker = serviceWorker('activated')
  let reply!: MessagePort
  worker.postMessage.mockImplementation((_message, [port]) => {
    reply = port
  })
  let ended = false
  void dispatchPrefetch(worker, 'x/1').then(() => {
    ended = true
  })
  reply.postMessage({ dispatched: true, firstWave: true })
  for (const received of [6, 1, 2, 3]) {
    reply.postMessage({ received, total: 8 })
    await vi.advanceTimersByTimeAsync(9_000)
  }
  expect(ended).toBe(false)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(ended).toBe(true)
})

it('ends the first-wave wait after ten seconds without progress, or at once on abort', async () => {
  vi.useFakeTimers()
  const silent = serviceWorker('activated')
  let arrived = false
  silent.postMessage.mockImplementation((_message, [port]) =>
    port.postMessage({ dispatched: true, firstWave: true }),
  )
  const waiting = dispatchPrefetch(silent, 'x/1').then(() => {
    arrived = true
  })
  await vi.advanceTimersByTimeAsync(9_999)
  expect(arrived).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await waiting
  // A Worker that keeps reporting the same bytes, as when its Cache Storage stalls, is no
  // different from a silent one.
  const stalled = serviceWorker('activated')
  let reply!: MessagePort
  stalled.postMessage.mockImplementation((_message, [port]) => {
    reply = port
  })
  arrived = false
  const stalling = dispatchPrefetch(stalled, 'x/1').then(() => {
    arrived = true
  })
  reply.postMessage({ dispatched: true, firstWave: true })
  await vi.advanceTimersByTimeAsync(0)
  for (let tick = 0; tick < 39; tick++) {
    reply.postMessage({ received: 4, total: 4 })
    await vi.advanceTimersByTimeAsync(250)
  }
  expect(arrived).toBe(false)
  await vi.advanceTimersByTimeAsync(250)
  await stalling
  const controller = new AbortController()
  const aborted = dispatchPrefetch(silent, 'x/1', controller.signal)
  await vi.advanceTimersByTimeAsync(1)
  const reason = new Error('closed')
  controller.abort(reason)
  await expect(aborted).rejects.toBe(reason)
  expect(vi.getTimerCount()).toBe(0)
})

it('asks the controlling worker how many downloads were still running, without a deadline [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  const container = install(undefined)
  const answer = Promise.withResolvers<void>()
  const worker = serviceWorker('activated')
  worker.postMessage.mockImplementation(async (_message, [reply]) => {
    await answer.promise
    reply.postMessage({ pending: 2, missing: 0 })
  })
  container.controller = worker
  const report = remainingDownloads('google/1')
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(
    { type: 'ceremony-downloads', profile: 'google/1' },
    expect.any(Array),
  )
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(600_000)
  answer.resolve()
  expect(await report).toEqual({ pending: 2, missing: 0 })
})

it('accepts only bounded G1 metrics without losing the rest of the download report', async () => {
  const crs = {
    'crs-source': 'prefix',
    'crs-size': 2,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 0,
    'crs-transfer-bytes': 0,
    'crs-attempts': 0,
  }
  const base = { pending: 0, missing: 0 }
  const read = (fields: object) => {
    install(undefined).controller = serviceWorker('activated', { ...base, crs: fields })
    return remainingDownloads('google/1')
  }
  expect(await read(crs)).toEqual({ ...base, crs })
  for (const bad of [
    { url: 'private' },
    { 'crs-source': 'other' },
    { 'crs-fetch-bytes': -1 },
    { 'crs-attempts': 0.5 },
  ])
    expect(await read({ ...crs, ...bad })).toEqual(base)
})

it.each([
  [
    { pending: 0, missing: 0, took: 1500 },
    { pending: 0, missing: 0, took: 1500 },
  ],
  [
    { pending: 0, missing: 0, took: -1 },
    { pending: 0, missing: 0 },
  ],
  [
    { pending: 0, missing: 0, took: '1' },
    { pending: 0, missing: 0 },
  ],
])('keeps only a valid download time from the report %j', async (reply, report) => {
  install(undefined).controller = serviceWorker('activated', reply)
  expect(await remainingDownloads('google/1')).toEqual(report)
})

it.each([
  [{ pending: -1, missing: 0 }, 'Invalid download report'],
  [{ pending: 1 }, 'Invalid download report'],
  [{}, 'Invalid download report'],
  [undefined, 'Missing controlling Service Worker'],
])('rejects the download report %j', async (reply, error) => {
  const container = install(undefined)
  if (reply) container.controller = serviceWorker('activated', reply)
  await expect(remainingDownloads('google/1')).rejects.toThrow(error)
})

it.each([
  { ask: pauseDownloads, type: 'ceremony-pause', answer: { paused: true } },
  { ask: releaseDownloads, type: 'ceremony-release', answer: { released: true } },
])(
  'sends $type to the controlling worker, closing its port at the answer [LIBID-BROWSER-029]',
  async ({ ask, type, answer }) => {
    const container = install(undefined)
    const worker = serviceWorker('activated', answer)
    container.controller = worker
    const close = vi.spyOn(MessagePort.prototype, 'close')
    ask('x/1')
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type, profile: 'x/1' }, [
      expect.any(MessagePort),
    ])
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2))
    close.mockRestore()
  },
)

it.each([pauseDownloads, releaseDownloads])(
  'closes the download control port even when the worker never answers',
  async (ask) => {
    vi.useFakeTimers()
    install(undefined).controller = serviceWorker('activated')
    const close = vi.spyOn(MessagePort.prototype, 'close')
    try {
      ask('x/1')
      expect(close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(15000)
      expect(close).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      close.mockRestore()
    }
  },
)

it.each([pauseDownloads, releaseDownloads])(
  'asks nothing without a controlling worker or a port it accepts',
  (ask) => {
    install(undefined)
    expect(() => ask('x/1')).not.toThrow()
    const container = install(undefined)
    const worker = serviceWorker('activated')
    worker.postMessage.mockImplementation(() => {
      throw new Error('Worker gone')
    })
    container.controller = worker
    expect(() => ask('x/1')).not.toThrow()
  },
)

it('forwards only well-formed marks from the journal the Worker hands over', async () => {
  const kept = { event: 'root-worker-start', timestamp: 1, operationId: 'a' }
  const worker = serviceWorker('activated', { marks: [kept, { event: 'Bad Event' }] })
  await expect(drainJournal(worker)).resolves.toEqual([kept])
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'ceremony-journal' }, [
    expect.any(MessagePort),
  ])
})

it.each([
  ['the Worker never answers', undefined],
  ['the answer is malformed', { marks: 'none' }],
])('yields no marks within a second when %s', async (_, reply) => {
  vi.useFakeTimers()
  const drained = drainJournal(serviceWorker('activated', reply))
  await vi.advanceTimersByTimeAsync(1000)
  await expect(drained).resolves.toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

it('closes the reply port and rejects when remainingDownloads aborts', async () => {
  const container = install(undefined)
  const worker = serviceWorker('activated')
  container.controller = worker

  // Already aborted: rejects without posting to the worker.
  const preAborted = new AbortController()
  const preReason = new DOMException('Already aborted', 'AbortError')
  preAborted.abort(preReason)
  await expect(remainingDownloads('google/1', preAborted.signal)).rejects.toBe(preReason)
  expect(worker.postMessage).not.toHaveBeenCalled()

  // Aborted while pending: closes port1, detaches onmessage, and rejects with the abort reason.
  let port1Close!: ReturnType<typeof vi.spyOn>
  const OriginalChannel = globalThis.MessageChannel
  let createdPort1!: MessagePort
  vi.stubGlobal(
    'MessageChannel',
    class extends OriginalChannel {
      constructor() {
        super()
        createdPort1 = this.port1
        port1Close = vi.spyOn(this.port1, 'close')
      }
    },
  )
  const controller = new AbortController()
  const pending = remainingDownloads('google/1', controller.signal)
  expect(worker.postMessage).toHaveBeenCalledOnce()
  const reason = new DOMException('Cancelled', 'AbortError')
  controller.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(port1Close).toHaveBeenCalledOnce()
  expect(createdPort1.onmessage).toBeNull()
})

it('closes both MessageChannel ports and detaches onmessage when postMessage throws', async () => {
  const OriginalChannel = globalThis.MessageChannel
  const channels: { port1: MessagePort; port1Close: Mock; port2Close: Mock }[] = []
  vi.stubGlobal(
    'MessageChannel',
    class extends OriginalChannel {
      constructor() {
        super()
        channels.push({
          port1: this.port1,
          port1Close: vi.spyOn(this.port1, 'close'),
          port2Close: vi.spyOn(this.port2, 'close'),
        })
      }
    },
  )
  const reason = new DOMException('Worker is gone', 'InvalidStateError')
  const worker = serviceWorker('activated')
  worker.postMessage.mockImplementation(() => {
    throw reason
  })
  const container = install(registration(`${ORIGIN}/`, { active: worker }))
  container.controller = worker

  await expect(dispatchPrefetch(worker, 'google/1')).rejects.toThrow('Asset dispatch failed')
  await expect(drainJournal(worker)).resolves.toEqual([])
  await expect(remainingDownloads('google/1')).rejects.toBe(reason)
  container.controller = null
  await expect(claimRootWorker()).rejects.toBe(reason)

  expect(channels).toHaveLength(4)
  for (const { port1, port1Close, port2Close } of channels) {
    expect(port1Close).toHaveBeenCalledOnce()
    expect(port2Close).toHaveBeenCalledOnce()
    expect(port1.onmessage).toBeNull()
  }
})

it('cancels registerRootWorker, dispatchPrefetch, drainJournal and claimRootWorker on abort and releases timers', async () => {
  vi.useFakeTimers()
  const reason = new DOMException('Cancelled', 'AbortError')

  // Pre-aborted signal skips browser and worker calls.
  const preAborted = new AbortController()
  preAborted.abort(reason)
  const worker = serviceWorker('activated')
  const container = install(registration(`${ORIGIN}/`, { active: worker }))
  await expect(registerRootWorker(SCRIPT, preAborted.signal)).rejects.toBe(reason)
  await expect(dispatchPrefetch(worker, 'google/1', preAborted.signal)).rejects.toBe(reason)
  await expect(drainJournal(worker, preAborted.signal)).resolves.toEqual([])
  await expect(claimRootWorker(preAborted.signal)).rejects.toBe(reason)
  expect(container.register).not.toHaveBeenCalled()
  expect(container.getRegistration).not.toHaveBeenCalled()
  expect(worker.postMessage).not.toHaveBeenCalled()

  // Abort while register() itself is still pending (late rejection stays handled).
  const regPending = Promise.withResolvers<ServiceWorkerRegistration>()
  container.register.mockReturnValueOnce(regPending.promise)
  const regAbort = new AbortController()
  const regCall = registerRootWorker(SCRIPT, regAbort.signal)
  regAbort.abort(reason)
  await expect(regCall).rejects.toBe(reason)
  regPending.reject(new Error('late register failure'))

  // Abort while waiting for the installing worker to settle clears wait timers.
  const installing = serviceWorker('installing')
  container.register.mockResolvedValueOnce(registration(`${ORIGIN}/`, { installing }))
  const installAbort = new AbortController()
  const installCall = registerRootWorker(SCRIPT, installAbort.signal)
  await vi.advanceTimersByTimeAsync(0)
  installAbort.abort(reason)
  await expect(installCall).rejects.toBe(reason)
  expect(vi.getTimerCount()).toBe(0)

  // Abort while dispatchPrefetch, drainJournal, or claimRootWorker await replies releases timers.
  const dispatchAbort = new AbortController()
  const dispatchCall = dispatchPrefetch(worker, 'google/1', dispatchAbort.signal)
  dispatchAbort.abort(reason)
  await expect(dispatchCall).rejects.toBe(reason)

  const journalAbort = new AbortController()
  const journalCall = drainJournal(worker, journalAbort.signal)
  journalAbort.abort(reason)
  await expect(journalCall).resolves.toEqual([])

  const claimAbort = new AbortController()
  const claimCall = claimRootWorker(claimAbort.signal)
  await vi.advanceTimersByTimeAsync(0)
  claimAbort.abort(reason)
  await expect(claimCall).rejects.toBe(reason)
  expect(vi.getTimerCount()).toBe(0)
})

it('continues cold immediately on a failed first wave after dispatch', async () => {
  vi.useFakeTimers()
  const worker = serviceWorker('activated')
  worker.postMessage.mockImplementation((_message, [port]) => {
    port.postMessage({ dispatched: true, firstWave: true, cached: 1, fetched: 1 })
    port.postMessage({ received: 1, total: 4, arrived: false })
  })
  const progress = vi.fn()
  const waiting = dispatchPrefetch(worker, 'x/1', undefined, progress)
  await vi.advanceTimersByTimeAsync(0)
  expect((await waiting).assets).toEqual({ cached: 1, fetched: 1 })
  expect(progress).toHaveBeenCalledExactlyOnceWith(1, 4, 0)
})
