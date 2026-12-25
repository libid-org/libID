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
  /** The latest offer of a renewed authorization, and what it last showed. */
  renewal?: { platform: string; site: string; press: () => void; shown: string }
  /** Recorded with the shell's failures. */
  failView(text: string): void
  /** The shell's status text, where a document sets it itself. */
  label: string
  adoptShell(): Pick<ShellView, 'progress' | 'fail'> & { label: { textContent: string } }
  eventView(events: EventFeed): DocumentView
}

export function fakeDocumentUi(): FakeDocumentUi {
  const ui: FakeDocumentUi = {
    failures: [],
    label: '',
    progress: [],
    events: [],
    failView: (text) => {
      ui.failures.push(text)
    },
    adoptShell: () => ({
      label: {
        set textContent(text: string) {
          ui.label = text
        },
      },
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
    offerRenewal: (platform, site, press) => {
      ui.renewal = { platform, site, press, shown: 'offered' }
      const show = (shown: string) => () => {
        if (ui.renewal) ui.renewal.shown = shown
      }
      return {
        blocked: show('blocked'),
        opened: show('opened'),
        close: show('closed'),
        end: show('ended'),
      }
    },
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
