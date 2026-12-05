import { rootWorkerUrl } from 'virtual:ceremony-worker'
import { type Message, PopupConnection, PopupWindow } from '@libid/popup'
import { profileKey } from '../../assets/keys.js'
import {
  dispatchPrefetch,
  drainJournal,
  firstWave,
  registerRootWorker,
} from '../../assets/registration.js'
import { notaryOt } from '../../notary/info.js'
import { ccdpError, endError, reportFailure } from '../failure.js'
import type { EventMessage } from '../index.js'
import { readPrefetch } from '../navigation.js'
import { messages } from '../uiMessages.js'
import { adoptShell } from './ui.js'

/** A first-wave wait shorter than this keeps the bar indeterminate, so fast links see no flash. */
const SHOW_PROGRESS_MS = 300

/** Authenticate the Prefetch page and acknowledge selected fetch dispatch before OAuth navigation. */
export async function startPrefetch(fragment: string): Promise<void> {
  const started = performance.now()
  const shell = adoptShell(messages.preparation)
  const controller = new AbortController()
  let connection: PopupConnection<Message> | undefined
  try {
    const input = readPrefetch(fragment)
    // Asked now, so the notary answers while the connection and the root worker come up.
    const ot = input.notaryAddress === undefined ? undefined : notaryOt(input.notaryAddress)
    connection = PopupConnection.accept(PopupWindow.current(fragment, { scope: '/' }), {
      connectionId: input.ceremonyId,
      allowedApplicationOrigins: '*',
    })
    void connection.closed.then((end) => controller.abort(endError(end, messages.connectionEnded)))
    await connection.ready
    controller.signal.throwIfAborted()
    const connected = performance.now()
    // Registered only now, after the connection's registration lookup: Firefox can build this
    // document's registration from a lookup answered before the new Worker installs, and if
    // that Worker's claim arrives first, the Worker stays redundant here though active.
    const worker = await registerRootWorker(rootWorkerUrl, controller.signal)
    const workerReady = performance.now()
    const profile = profileKey(input.platformId, input.platformCeremonyVersion, await ot)
    controller.signal.throwIfAborted()
    const [assets, marks] = await Promise.all([
      dispatchPrefetch(worker, profile, controller.signal),
      drainJournal(worker, controller.signal),
    ])
    controller.signal.throwIfAborted()
    const dispatched = performance.now()
    // Before readiness: the Application may navigate away as soon as Prefetch finishes.
    for (const { event, phase, timestamp, operationId } of marks) {
      const kept: EventMessage = {
        type: 'event',
        event,
        ...(phase && { phase }),
        timestamp,
        instrumentation: { operationId },
      }
      connection.send(kept)
    }
    // X's code lasts 25 s and waits only for the notary client, the profile's first wave, so
    // authorization waits for it instead; other profiles have none.
    await firstWave(
      worker,
      profile,
      (received, total) => {
        if (received < total && performance.now() - dispatched >= SHOW_PROGRESS_MS)
          shell.progress(received, total)
      },
      controller.signal,
    )
    controller.signal.throwIfAborted()
    const arrived = performance.now()
    const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
    // Chromium's estimate of the link: downlink capped at 10 Mbit/s, both rounded.
    const { downlink, rtt } =
      (navigator as { connection?: { downlink?: number; rtt?: number } }).connection ?? {}
    const ready: EventMessage = {
      type: 'event',
      event: 'prefetch-dispatch',
      phase: 'finished',
      timestamp: performance.timeOrigin + arrived,
      instrumentation: {
        attributes: {
          // Navigation to entry execution includes document and module loading.
          'document-startup-ms': started,
          // Where that startup waited, on the same clock: a Service Worker (0 when none was
          // involved), request start, first and last response bytes, and DOM interactive.
          ...(navigation && {
            'navigation-worker-ms': navigation.workerStart,
            'navigation-fetch-ms': navigation.fetchStart,
            'navigation-response-ms': navigation.responseStart,
            ...(Number.isFinite(navigation.responseEnd) && {
              'navigation-response-end-ms': navigation.responseEnd,
            }),
            ...(Number.isFinite(navigation.domInteractive) && {
              'navigation-dom-interactive-ms': navigation.domInteractive,
            }),
          }),
          'connection-ms': connected - started,
          'worker-ready-ms': workerReady - connected,
          'dispatch-ms': dispatched - workerReady,
          'first-wave-ms': arrived - dispatched,
          // Requests served from Cache Storage, and those fetched or joined to a fetch.
          ...(assets && { 'assets-cached': assets.cached, 'assets-fetched': assets.fetched }),
          ...(Number.isFinite(downlink) && { 'downlink-mbps': downlink }),
          ...(Number.isFinite(rtt) && { 'rtt-ms': rtt }),
        },
      },
    }
    connection.send(ready)
  } catch (error) {
    const failure = ccdpError(error, 'prefetch-dispatch')
    shell.fail(messages.returnToApplication(failure.message))
    reportFailure(connection, failure)
  } finally {
    controller.abort()
  }
}
