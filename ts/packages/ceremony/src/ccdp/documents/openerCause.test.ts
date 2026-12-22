import { expect, it, vi } from 'vitest'
import { type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { startOpenerCause } from './openerCause.js'

const ui: FakeDocumentUi = fakeDocumentUi()

vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

it('draws the Callback failure on a page that requests closure [LIBID-BROWSER-034]', () => {
  const close = vi.fn()
  vi.stubGlobal('window', { close })
  try {
    startOpenerCause()
    expect(close).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
  // `failView` draws the close button; ui tests tap it.
  expect(ui.failures).toEqual([
    'Unable to reconnect to the application. The sign-in provider may have isolated this window, preventing the ceremony from continuing. Return to your application.',
  ])
})
