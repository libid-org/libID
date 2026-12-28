import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CEREMONY_ID, type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { messages } from '../uiMessages.js'
import { startPrefetch } from './prefetch.js'

vi.hoisted(() => vi.stubGlobal('document', {}))
afterAll(() => vi.unstubAllGlobals())
const { registerRootWorker, dispatchPrefetch, drainJournal, currentWindow } = vi.hoisted(() => ({
  registerRootWorker: vi.fn(),
  dispatchPrefetch: vi.fn(),
  drainJournal: vi.fn(),
  currentWindow: vi.fn((raw = '') => ({
    opened: true,
    fragment: raw.replace(/^#/, '').replace(/^!libid-popup-claim=[0-9a-f]{64}(?:&|$)/, ''),
  })),
}))
vi.mock('@libid/popup', async (original) => ({
  ...(await original<typeof import('@libid/popup')>()),
  accept: () => connection,
  currentWindow,
}))
vi.mock('../../assets/registration.js', () => ({
  registerRootWorker,
  dispatchPrefetch,
  drainJournal,
}))
vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))
let connection: FakeConnection
let ui: FakeDocumentUi
const fragment = (platformId = 'google') =>
  new URLSearchParams({ ceremonyId: CEREMONY_ID, platformId, ceremonyVersion: '1' }).toString()
beforeEach(() => {
  vi.stubGlobal('window', { close: vi.fn() })
  registerRootWorker.mockResolvedValue(undefined)
  drainJournal.mockResolvedValue([])
  dispatchPrefetch.mockResolvedValue({ firstWaveMs: 0 })
  connection = fakeConnection({ peerOrigin: 'https://app.test' })
  ui = fakeDocumentUi()
})
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})
it('permits OAuth only after authenticated worker dispatch, reporting cache counts [CSP-013] [LIBID-BROWSER-029]', async () => {
  let elapsed = 25
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  let activated!: () => void
  let dispatched!: () => void
  connection = fakeConnection({ peerOrigin: 'https://app.test', ready: 'pending' })
  registerRootWorker.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      activated = resolve
    }),
  )
  dispatchPrefetch.mockReturnValueOnce(
    new Promise((resolve) => {
      dispatched = () => resolve({ assets: { cached: 3, fetched: 1 }, firstWaveMs: 0 })
    }),
  )
  const run = startPrefetch(fragment())
  // The registration waits for authenticated readiness, after the connection's lookup.
  await new Promise((resolve) => setTimeout(resolve))
  expect(registerRootWorker).not.toHaveBeenCalled()
  expect(connection.sent).toEqual([])
  elapsed = 2025
  connection.settle()
  await vi.waitFor(() => expect(registerRootWorker).toHaveBeenCalledOnce())
  expect(dispatchPrefetch).not.toHaveBeenCalled()
  elapsed = 2100
  activated()
  await vi.waitFor(() => expect(dispatchPrefetch).toHaveBeenCalledOnce())
  expect(connection.sent).toEqual([])
  elapsed = 2130
  dispatched()
  await run
  expect(connection.sent).toEqual([
    {
      type: 'event',
      event: 'prefetch-dispatch',
      phase: 'finished',
      timestamp: performance.timeOrigin + 2130,
      instrumentation: {
        attributes: {
          'document-startup-ms': 25,
          'connection-ms': 2000,
          'worker-ready-ms': 75,
          'dispatch-ms': 30,
          'first-wave-ms': 0,
          'assets-cached': 3,
          'assets-fetched': 1,
          'cpu-cores': navigator.hardwareConcurrency,
        },
      },
    },
  ])
})

it('leaves the wait for a slow journal out of the dispatch time', async () => {
  let elapsed = 100
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  let drained!: (marks: []) => void
  drainJournal.mockReturnValueOnce(
    new Promise((resolve) => {
      drained = resolve
    }),
  )
  const run = startPrefetch(fragment())
  await vi.waitFor(() => expect(drainJournal).toHaveBeenCalledOnce())
  await new Promise((resolve) => setTimeout(resolve))
  elapsed = 900
  drained([])
  await run
  expect(connection.sent.at(-1)).toMatchObject({
    timestamp: performance.timeOrigin + 900,
    instrumentation: { attributes: { 'dispatch-ms': 0 } },
  })
})

it("holds readiness until the profile's first wave arrives, showing its progress once the wait shows [LIBID-BROWSER-029]", async () => {
  let elapsed = 0
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  let report!: (received: number, total: number, elapsedMs: number) => void
  let arrive!: () => void
  dispatchPrefetch.mockImplementationOnce((_worker, profile, _signal, progress) => {
    expect(profile).toBe('x/1')
    report = progress
    return new Promise((resolve) => {
      arrive = () => resolve({ assets: { cached: 0, fetched: 22 }, firstWaveMs: elapsed })
    })
  })
  vi.stubGlobal('navigator', { connection: { downlink: 1.45, rtt: 300 }, hardwareConcurrency: 8 })
  const run = startPrefetch(fragment('x'))
  await vi.waitFor(() => expect(dispatchPrefetch).toHaveBeenCalledOnce())
  // A short wait keeps the indeterminate bar.
  elapsed = 200
  report(100, 1000, elapsed)
  expect(ui.progress).toEqual([])
  elapsed = 400
  report(600, 1000, elapsed)
  report(1000, 1000, elapsed)
  expect(ui.progress).toEqual([[600, 1000]])
  await new Promise((resolve) => setTimeout(resolve))
  expect(connection.sent).toEqual([])
  elapsed = 2500
  arrive()
  await run
  expect(connection.sent).toEqual([
    expect.objectContaining({
      event: 'prefetch-dispatch',
      phase: 'finished',
      timestamp: performance.timeOrigin + 2500,
      instrumentation: {
        attributes: expect.objectContaining({
          'dispatch-ms': 0,
          'first-wave-ms': 2500,
          // Chromium's link estimate, where the browser has one.
          'downlink-mbps': 1.45,
          'rtt-ms': 300,
          'cpu-cores': 8,
        }),
      },
    }),
  ])
  vi.unstubAllGlobals()
})
it('a failed mandatory readiness send reports failure instead of silently continuing', async () => {
  vi.spyOn(connection, 'send').mockImplementationOnce(() => {
    throw new Error('send failed')
  })
  await startPrefetch(fragment())
  expect(dispatchPrefetch).toHaveBeenCalledOnce()
  expect(connection.sent).toEqual([
    { type: 'ceremony-failed', event: 'prefetch-dispatch', message: 'send failed' },
  ])
})
it('tells the Application when the Worker serves no requests for the profile', async () => {
  const send = vi.spyOn(connection, 'send')
  dispatchPrefetch.mockRejectedValue(new Error('Asset profile not served'))
  await startPrefetch(fragment('x'))
  expect(connection.sent).toEqual([
    { type: 'ceremony-failed', event: 'prefetch-dispatch', message: 'Asset profile not served' },
  ])
  expect(ui.failures).toEqual([messages.returnToApplication('Asset profile not served')])
  expect(send).toHaveBeenCalledBefore(vi.mocked(window.close))
  expect(window.close).toHaveBeenCalledOnce()
})

it('forwards the Worker journal before readiness and locates the startup wait [LIBID-BROWSER-029]', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(40)
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    {
      workerStart: 5,
      fetchStart: 30,
      responseStart: 35,
      responseEnd: 37,
      domInteractive: 39,
    } as PerformanceNavigationTiming,
  ])
  drainJournal.mockResolvedValue([
    { event: 'root-worker-activate', phase: 'started', timestamp: 7, operationId: 'a' },
    { event: 'root-worker-start', timestamp: 9, operationId: 'b' },
  ])
  await startPrefetch(fragment())
  const sent = connection.sent
  expect(sent.slice(0, 2)).toEqual([
    {
      type: 'event',
      event: 'root-worker-activate',
      phase: 'started',
      timestamp: 7,
      instrumentation: { operationId: 'a' },
    },
    {
      type: 'event',
      event: 'root-worker-start',
      timestamp: 9,
      instrumentation: { operationId: 'b' },
    },
  ])
  expect(sent[2]).toMatchObject({
    event: 'prefetch-dispatch',
    phase: 'finished',
    instrumentation: {
      attributes: {
        'document-startup-ms': 40,
        'navigation-worker-ms': 5,
        'navigation-fetch-ms': 30,
        'navigation-response-ms': 35,
        'navigation-response-end-ms': 37,
        'navigation-dom-interactive-ms': 39,
      },
    },
  })
})

it('aborts worker registration, prefetch dispatch and journal drain when the connection ends', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  let regSignal!: AbortSignal
  registerRootWorker.mockImplementationOnce(
    (_url: string, signal: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        regSignal = signal
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  )
  const run = startPrefetch(fragment())
  await vi.waitFor(() => expect(registerRootWorker).toHaveBeenCalledOnce())
  expect(regSignal.aborted).toBe(false)
  connection.end()
  await run
  expect(regSignal.aborted).toBe(true)
  expect(dispatchPrefetch).not.toHaveBeenCalled()
  expect(connection.sent).toEqual([])
  expect(ui.failures).toEqual([messages.returnToApplication(messages.connectionEnded)])
  expect(log).toHaveBeenCalledOnce()

  // Failing dispatchPrefetch also aborts the sibling drainJournal wait immediately.
  vi.clearAllMocks()
  connection = fakeConnection({ peerOrigin: 'https://app.test' })
  ui = fakeDocumentUi()
  let journalSignal!: AbortSignal
  dispatchPrefetch.mockRejectedValueOnce(new Error('Asset profile not served'))
  drainJournal.mockImplementationOnce(
    (_worker: unknown, signal: AbortSignal) =>
      new Promise<never[]>((resolve) => {
        journalSignal = signal
        signal.addEventListener('abort', () => resolve([]), { once: true })
      }),
  )
  await startPrefetch(fragment('x'))
  expect(journalSignal.aborted).toBe(true)
})

it.each(['kept', 'refused'])(
  'notes the authenticated opener once it is done, and runs on when the note is %s [TEST-CCDP-03C] [LIBID-BROWSER-036]',
  async (storage) => {
    let sentBefore = 0
    const setItem = vi.fn(() => {
      sentBefore = connection.sent.length
      if (storage === 'refused') throw new DOMException('full', 'QuotaExceededError')
    })
    vi.stubGlobal(
      'localStorage',
      Object.create({ setItem, getItem: () => null, removeItem: () => {} }),
    )
    connection = fakeConnection({ peerOrigin: 'https://app.test', ready: 'pending' })
    const run = startPrefetch(fragment())
    await new Promise((resolve) => setTimeout(resolve))
    expect(setItem).not.toHaveBeenCalled()
    connection.settle()
    await run
    expect(setItem).toHaveBeenCalledExactlyOnceWith(
      `libid-ccdp/opener/${CEREMONY_ID}`,
      expect.stringMatching(/^{"origin":"https:\/\/app\.test","at":[0-9]+}$/),
    )
    expect(sentBefore).toBe(1)
    expect(connection.sent).toMatchObject([{ event: 'prefetch-dispatch', phase: 'finished' }])
    expect(ui.failures).toEqual([])
  },
)

it('unwraps a @libid/popup continuity envelope before parsing Prefetch fields', async () => {
  const token = 'a'.repeat(64)
  const wrapped = `#!libid-popup-claim=${token}&${fragment('github')}`
  await startPrefetch(wrapped)
  expect(currentWindow).toHaveBeenCalledWith(wrapped, { scope: '/' })
  expect(dispatchPrefetch).toHaveBeenCalledWith(
    undefined,
    'github/1',
    expect.any(AbortSignal),
    expect.any(Function),
  )
  expect(connection.sent.at(-1)).toMatchObject({
    type: 'event',
    event: 'prefetch-dispatch',
    phase: 'finished',
  })
})

it('still rejects malformed double-hash Prefetch fragments after unwrapping', async () => {
  await startPrefetch(`##${fragment('github')}`)
  expect(dispatchPrefetch).not.toHaveBeenCalled()
  expect(ui.failures).toEqual([messages.returnToApplication('Invalid navigation fields')])
})
