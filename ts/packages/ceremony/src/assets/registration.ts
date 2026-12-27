import { messages } from '../ccdp/uiMessages.js'
import { isRecord } from '../primitives.js'
import { type CrsReport, isCrsReport } from './crs.js'
import { isMark, type Mark } from './journal.js'

// Only the document stops waiting. The Worker has a separate network inactivity budget.
const PREFETCH_SILENCE_MS = 10_000
const SERVICE_WORKER_TIMEOUT_MS = 15000
const ACTIVATION_POLL_INTERVAL_MS = 50
/** Forwarding the journal is diagnostic; it never holds the ceremony longer than this. */
const JOURNAL_TIMEOUT_MS = 1000

/**
 * Settle through `done` within `ms` (15 seconds by default), rejecting with `timeout` past it;
 * a null `timeout` sets no deadline. Aborting `abort` rejects with its reason. Settling, including
 * a synchronous throw from `start`, clears the timer and aborts `signal`, removing listeners
 * registered with it.
 */
function within(
  timeout: string | null,
  start: (done: (error?: unknown) => void, signal: AbortSignal) => void,
  { ms = SERVICE_WORKER_TIMEOUT_MS, abort }: { ms?: number; abort?: AbortSignal } = {},
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const settled = new AbortController()
  const timer = timeout === null ? undefined : setTimeout(() => done(new Error(timeout)), ms)
  const done = (error?: unknown) => {
    clearTimeout(timer)
    settled.abort()
    if (error === undefined) resolve()
    else reject(error)
  }
  try {
    abort?.throwIfAborted()
    abort?.addEventListener('abort', () => done(abort.reason), { signal: settled.signal })
    start(done, settled.signal)
  } catch (error) {
    done(error)
  }
  return promise
}

/** Settle with `pending`, or reject at once with `signal.reason` if `signal` aborts first. */
function raceAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    void pending.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Register the build-pinned root script and return that Worker, never an older active one. */
export async function registerRootWorker(
  url: string,
  signal?: AbortSignal,
): Promise<ServiceWorker> {
  signal?.throwIfAborted()
  // An app's embedded WebKit view, as on an iPad asking for desktop sites, has no container.
  if (!navigator.serviceWorker) throw new Error(messages.serviceWorkerUnavailable)
  const script = new URL(url, location.origin).href
  const registration = await raceAbort(
    navigator.serviceWorker.register(script, {
      scope: '/',
      type: 'module',
      updateViaCache: 'all',
    }),
    signal,
  )
  if (registration.scope !== `${location.origin}/`)
    throw new Error('Incorrect Service Worker scope')
  if (registration.active?.scriptURL === script && registration.active.state !== 'redundant')
    return registration.active
  // WebKit can resolve register() before the registration shows the Worker it installs.
  let pinned: ServiceWorker | null | undefined
  await within(
    'Missing build-pinned Service Worker',
    (done, settled) => {
      const find = () => {
        pinned = [registration.installing, registration.waiting, registration.active].find(
          (worker) => worker?.scriptURL === script,
        )
        if (pinned) done()
      }
      const poll = setInterval(find, ACTIVATION_POLL_INTERVAL_MS)
      settled.addEventListener('abort', () => clearInterval(poll))
      registration.addEventListener('updatefound', find, { signal: settled })
      find()
    },
    { abort: signal },
  )
  const worker = pinned!
  await within(
    'Service Worker installation timed out',
    (done, settled) => {
      const changed = () => {
        if (worker.state === 'redundant') done(new Error('Service Worker failed'))
        else if (worker.state !== 'installing' && worker.state !== 'parsed') done()
      }
      // Concurrent Chromium popups can lose statechange notifications; sample the same state too.
      const poll = setInterval(changed, ACTIVATION_POLL_INTERVAL_MS)
      settled.addEventListener('abort', () => clearInterval(poll))
      worker.addEventListener('statechange', changed, { signal: settled })
      changed()
    },
    { abort: signal },
  )
  return worker
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0

/** Send `message` with a reply port, detaching and closing both ends on settle or throw. */
function postPort(
  worker: ServiceWorker,
  message: unknown,
  signal: AbortSignal,
  onMessage: (event: MessageEvent) => void,
): void {
  const { port1, port2 } = new MessageChannel()
  signal.addEventListener('abort', () => {
    port1.onmessage = null
    port1.close()
  })
  port1.onmessage = onMessage
  try {
    worker.postMessage(message, [port2])
  } catch (error) {
    port2.close()
    throw error
  }
}

/** One reply ends the exchange. Progress and controller changes use postPort directly. */
async function request(
  worker: ServiceWorker | null,
  message: { type: string; profile?: string },
  timeout: string | null,
  { signal, ms }: { signal?: AbortSignal; ms?: number } = {},
): Promise<Record<string, unknown>> {
  let reply: Record<string, unknown> = {}
  await within(
    timeout,
    (done, settled) => {
      if (!worker) throw new Error('Missing controlling Service Worker')
      postPort(worker, message, settled, ({ data }) => {
        if (isRecord(data)) reply = data
        done()
      })
    },
    { abort: signal, ms },
  )
  return reply
}

/**
 * Dispatch directly to the selected Worker, including while it waits behind an older active one.
 * The first reply must acknowledge dispatch. Only then may ten seconds without new bytes
 * end a first-wave wait, leaving the Prover to fetch what is missing.
 */
export async function dispatchPrefetch(
  worker: ServiceWorker,
  profile: string,
  signal?: AbortSignal,
  progress?: (received: number, total: number, elapsedMs: number) => void,
) {
  let assets: { cached: number; fetched: number } | undefined
  let waveStarted: number | undefined
  await within(
    null,
    (done, settled) => {
      let timer = setTimeout(
        () => done(new Error('Asset dispatch timed out')),
        SERVICE_WORKER_TIMEOUT_MS,
      )
      settled.addEventListener('abort', () => clearTimeout(timer))
      let last = -1
      try {
        postPort(worker, { type: 'ceremony-prefetch', profile }, settled, ({ data }) => {
          if (waveStarted === undefined) {
            const { dispatched, cached, fetched, firstWave } = data ?? {}
            if (dispatched === false) return done(new Error('Asset profile not served'))
            if (dispatched !== true) return done(new Error('Invalid dispatch acknowledgement'))
            if (isCount(cached) && isCount(fetched)) assets = { cached, fetched }
            if (firstWave !== true) return done()
            waveStarted = performance.now()
            clearTimeout(timer)
            timer = setTimeout(done, PREFETCH_SILENCE_MS)
            return
          }
          const { received, total, arrived } = data ?? {}
          if (isCount(received) && isCount(total)) {
            progress?.(received, total, performance.now() - waveStarted)
            // A file that begins anew sets the count back, and its bytes are news again.
            if (received !== last) {
              last = received
              clearTimeout(timer)
              timer = setTimeout(done, PREFETCH_SILENCE_MS)
            }
          }
          // An acknowledged dispatch can continue cold on a failed or stalled retrieval.
          if (typeof arrived === 'boolean') done()
        })
      } catch {
        done(new Error('Asset dispatch failed'))
      }
    },
    { abort: signal },
  )
  return { assets, firstWaveMs: waveStarted === undefined ? 0 : performance.now() - waveStarted }
}

/**
 * The Worker's kept lifecycle marks, removed as they are read. None when the Worker does not
 * answer within a second, as when its Cache Storage stalls.
 */
export async function drainJournal(worker: ServiceWorker, signal?: AbortSignal): Promise<Mark[]> {
  const reply = await request(worker, { type: 'ceremony-journal' }, 'Journal timed out', {
    ms: JOURNAL_TIMEOUT_MS,
    signal,
  }).catch(() => undefined)
  return Array.isArray(reply?.marks) ? reply.marks.filter(isMark) : []
}

/**
 * The profile's retrievals still running, once they settle, those failed or absent,
 * and how long its downloads took when this Worker ran them. No deadline: downloads take what they take. Aborting `signal` closes the reply port
 * and rejects; without an abort, a Worker that never answers leaves this pending.
 */
export async function remainingDownloads(
  profile: string,
  signal?: AbortSignal,
): Promise<{ pending: number; missing: number; took?: number; crs?: CrsReport }> {
  signal?.throwIfAborted()
  const { pending, missing, took, crs } = await request(
    navigator.serviceWorker.controller,
    { type: 'ceremony-downloads', profile },
    null,
    { signal },
  )
  if (!isCount(pending) || !isCount(missing)) throw new Error('Invalid download report')
  return {
    pending,
    missing,
    ...(isCrsReport(crs) && { crs }),
    ...(typeof took === 'number' && Number.isFinite(took) && took >= 0 && { took }),
  }
}

/**
 * Ask the controlling Worker to stop the profile's later downloads, keeping their bytes, until
 * `releaseDownloads`. Fire and forget: a Worker that never hears it downloads on, as without it.
 */
export function pauseDownloads(profile: string): void {
  tell({ type: 'ceremony-pause', profile })
}

/**
 * Let the controlling Worker continue the profile's paused downloads. Fire and forget: a Worker
 * that cannot be asked paused nothing, since it lost its retrievals and the Prover fetches them.
 */
export function releaseDownloads(profile: string): void {
  tell({ type: 'ceremony-release', profile })
}

/** Post `message` to the controlling Worker, closing the port at its answer or a failure. */
function tell(message: { type: string; profile: string }): void {
  const worker = navigator.serviceWorker.controller
  if (!worker) return
  // A silent worker must not keep the reply port open indefinitely.
  void request(worker, message, 'Download control timed out').catch(() => {})
}

/** Newly isolated documents can initially be uncontrolled; claim before execution fetches. */
export async function claimRootWorker(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const registration = await raceAbort(navigator.serviceWorker.getRegistration('/'), signal)
  if (registration?.scope !== `${location.origin}/` || !registration.active)
    throw new Error('Missing root Service Worker')
  if (navigator.serviceWorker.controller === registration.active) return
  await within(
    'Service Worker control timed out',
    (done, settled) => {
      const changed = () => {
        if (navigator.serviceWorker.controller === registration.active) done()
      }
      navigator.serviceWorker.addEventListener('controllerchange', changed, { signal: settled })
      postPort(registration.active!, { type: 'ceremony-claim' }, settled, changed)
      changed()
    },
    { abort: signal },
  )
}
