// The documents' UI double. Like @libid/popup/testing, it stays framework-agnostic: methods are
// own properties, so tests wrap them with their runner's spies.

import type { DocumentView, ShellView } from '../ccdp/documents/ui.js'
import type { CeremonyEvent, EventFeed } from '../events.js'

/**
 * Stand-in for the documents' `./ui.js`. It records the titles, shell progress and failures shown
 * and every update on the document's event feed, and is itself the handle `eventView` returns.
 */
export interface FakeDocumentUi extends DocumentView {
  readonly views: string[]
  readonly failures: string[]
  /** Per failure, whether its page closes the window itself rather than moving on. */
  readonly closes: boolean[]
  readonly progress: [value: number, max: number][]
  readonly events: CeremonyEvent[]
  view(title: string): void
  /** A failure page drawn from scratch; recorded with the shell's failures. */
  failView(text: string): void
  adoptShell(title: string): Pick<ShellView, 'message' | 'progress' | 'fail'>
  eventView(events: EventFeed): DocumentView
}

export function fakeDocumentUi(): FakeDocumentUi {
  const ui: FakeDocumentUi = {
    views: [],
    failures: [],
    closes: [],
    progress: [],
    events: [],
    view: (title) => {
      ui.views.push(title)
    },
    failView: (text) => {
      ui.failures.push(text)
      ui.closes.push(true)
    },
    adoptShell: () => ({
      message: (text) => ui.message(text),
      progress: (value, max) => {
        ui.progress.push([value, max])
      },
      fail: (text, close = true) => {
        ui.failures.push(text)
        ui.closes.push(close)
      },
    }),
    eventView: (events) => {
      events.onEvent((event) => ui.events.push(event))
      return ui
    },
    stop: () => {},
    message: () => {},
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
  view: (title: string) => current().view(title),
  failView: (text: string) => current().failView(text),
  adoptShell: (title: string) => current().adoptShell(title),
  eventView: (events: EventFeed) => current().eventView(events),
})
