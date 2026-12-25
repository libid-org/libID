import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CEREMONY_ID, type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { startOpenerCause } from './openerCause.js'

let ui: FakeDocumentUi
const { takeOpener } = vi.hoisted(() => ({ takeOpener: vi.fn() }))
vi.mock('../openerNote.js', () => ({ takeOpener }))
vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

/** What the page did, in order. */
let steps: string[]

/** Open the page at `hash`, in a window that accepts its close or keeps the tab. */
function open(hash: string, close: 'accepted' | 'refused') {
  const window = {
    closed: false,
    close: () => {
      steps.push('close')
      window.closed = close === 'accepted'
    },
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('location', {
    hash,
    pathname: '/ccdp/v1/diag/no-opener',
    replace: (url: string) => steps.push(`go ${url}`),
  })
  vi.stubGlobal('history', {
    replaceState: (_state: unknown, _title: string, url: string) => steps.push(`show ${url}`),
  })
  startOpenerCause()
}

beforeEach(() => {
  steps = []
  ui = fakeDocumentUi()
  // The note is gone once taken.
  takeOpener.mockReset().mockImplementation((id: string) => {
    steps.push(`take ${id}`)
    return 'https://app.test'
  })
})
afterEach(() => vi.unstubAllGlobals())

const cleared = 'show /ccdp/v1/diag/no-opener'

it('draws the Callback failure on a page that requests closure [LIBID-BROWSER-034]', () => {
  open('', 'accepted')
  expect(steps).toEqual([cleared, 'close'])
  // `failView` draws the close button; ui tests tap it.
  expect(ui.failures).toEqual([
    'Unable to reconnect to the application. The sign-in provider may have isolated this window, preventing the ceremony from continuing. Return to your application.',
  ])
})

it('takes the note and goes nowhere when the window closes [TEST-CCDP-03C] [LIBID-BROWSER-035]', () => {
  open(`#${CEREMONY_ID}`, 'accepted')
  expect(steps).toEqual([cleared, `take ${CEREMONY_ID}`, 'close'])
})

it('goes to the noted origin when the browser keeps the tab, naming no ceremony [TEST-CCDP-03C] [LIBID-BROWSER-035]', () => {
  open(`#${CEREMONY_ID}`, 'refused')
  expect(steps).toEqual([
    cleared,
    `take ${CEREMONY_ID}`,
    'close',
    'go https://app.test/#libid-sign-in-interrupted',
  ])
})

it('stays on the failure when no note is left [TEST-CCDP-03C] [LIBID-BROWSER-035]', () => {
  takeOpener.mockReturnValue(null)
  open(`#${CEREMONY_ID}`, 'refused')
  expect(steps).toEqual([cleared, 'close'])
  expect(ui.failures).toHaveLength(1)
})

it.each(['', '#', `#${CEREMONY_ID.toUpperCase()}`, `#${CEREMONY_ID}&x=1`, '#https://other.test'])(
  'looks nothing up for a fragment that is no ceremony ID: %s [TEST-CCDP-03C] [LIBID-BROWSER-035]',
  (hash) => {
    open(hash, 'refused')
    expect(steps).toEqual([cleared, 'close'])
  },
)
