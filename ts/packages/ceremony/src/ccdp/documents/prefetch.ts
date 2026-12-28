import { rootWorkerUrl } from 'virtual:ceremony-worker'
import { accept, currentWindow, type Message, type PopupConnection } from '@libid/popup'
import { journalEvent } from '../../assets/journal.js'
import { profileKey } from '../../assets/keys.js'
import { dispatchPrefetch, drainJournal, registerRootWorker } from '../../assets/registration.js'
import { ccdpError, endError, reportFailure } from '../failure.js'
import type { EventMessage } from '../index.js'
import { readPrefetch } from '../navigation.js'
import { noteOpener } from '../openerNote.js'
import { messages } from '../uiMessages.js'
import { loadTiming } from './timing.js'
import { adoptShell } from './ui.js'

/** A first-wave wait shorter than this keeps the bar indeterminate, so fast links see no flash. */
const SHOW_PROGRESS_MS = 300

/** Authenticate the Prefetch page and acknowledge selected fetch dispatch before OAuth navigation. */
export async function startPrefetch(fragment: string): Promise<void> {
  const started = performance.now()
  const shell = adoptShell()
  const controller = new AbortController()
  let connection: PopupConnection<Message> | undefined
  try {
    const popup = currentWindow(fragment, { scope: '/' })
    const input = readPrefetch(`#${popup.fragment}`)
    const profile = profileKey(input.platformId, input.platformCeremonyVersion)
    connection = accept(popup, {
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
    let dispatched = workerReady
    const [{ assets, firstWaveMs }, marks] = await Promise.all([
      dispatchPrefetch(worker, profile, controller.signal, (received, total, elapsedMs) => {
        if (received < total && elapsedMs >= SHOW_PROGRESS_MS) shell.progress(received, total)
      }).then((dispatch) => {
        dispatched = performance.now()
        return dispatch
      }),
      drainJournal(worker, controller.signal),
    ])
    controller.signal.throwIfAborted()
    const arrived = performance.now()
    // Before readiness: the Application may navigate away as soon as Prefetch finishes.
    for (const mark of marks) connection.send({ type: 'event', ...journalEvent(mark) })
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
          ...loadTiming(started),
          'connection-ms': connected - started,
          'worker-ready-ms': workerReady - connected,
          'dispatch-ms': dispatched - workerReady - firstWaveMs,
          'first-wave-ms': firstWaveMs,
          // Requests served from Cache Storage, and those fetched or joined to a fetch.
          ...(assets && { 'assets-cached': assets.cached, 'assets-fetched': assets.fetched }),
          ...(Number.isFinite(downlink) && { 'downlink-mbps': downlink }),
          ...(Number.isFinite(rtt) && { 'rtt-ms': rtt }),
          ...(navigator.hardwareConcurrency > 0 && { 'cpu-cores': navigator.hardwareConcurrency }),
        },
      },
    }
    connection.send(ready)
    // The provider's page can come back after the browser discarded the opener. Only now: the first
    // touch of localStorage loads it, and no navigation takes this page before its script ends.
    noteOpener(input.ceremonyId, connection.peerOrigin)
    return
  } catch (error) {
    const failure = ccdpError(error, 'prefetch-dispatch')
    reportFailure(connection, failure)
    shell.fail(messages.returnToApplication(failure.message))
  } finally {
    controller.abort()
  }
  window.close()
}
