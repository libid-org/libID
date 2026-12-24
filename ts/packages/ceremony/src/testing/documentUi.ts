// The documents' UI double. Like @libid/popup/testing, it stays framework-agnostic: methods are
// own properties, so tests wrap them with their runner's spies.

import type { DocumentView, ShellView } from '../ccdp/documents/ui.js'
import type { CeremonyEvent, EventFeed } from '../events.js'

/**
 * Stand-in for the documents' `./ui.js`. It records the shell progress and failures shown and
 * every update on the document's event feed, and is itself the handle `eventView` returns.
 */
export interface FakeDocumentUi extends DocumentView {
  readonly failures: string[]
  readonly progress: [value: number, max: number][]
  readonly events: CeremonyEvent[]
  /** Recorded with the shell's failures. */
  failView(text: string): void
  adoptShell(): Pick<ShellView, 'progress' | 'fail'>
  eventView(events: EventFeed): DocumentView
}

export function fakeDocumentUi(): FakeDocumentUi {
  const ui: FakeDocumentUi = {
    failures: [],
    progress: [],
    events: [],
    failView: (text) => {
      ui.failures.push(text)
    },
    adoptShell: () => ({
      progress: (value, max) => {
        ui.progress.push([value, max])
      },
      fail: (text) => {
        ui.failures.push(text)
      },
    }),
    eventView: (events) => {
      events.onEvent((event) => ui.events.push(event))
      return ui
    },
    stop: () => {},
    trackProof: () => {},
    finishProof: async () => {},
    delivered: () => {},
  }
  return ui
}

/**
 * The `./ui.js` module over whichever double `current` returns when a document calls it, so a
 * hoisted `vi.mock` factory can serve a double the test creates later.
 */
export const documentUi = (current: () => FakeDocumentUi) => ({
  failView: (text: string) => current().failView(text),
  adoptShell: () => current().adoptShell(),
  eventView: (events: EventFeed) => current().eventView(events),
})
