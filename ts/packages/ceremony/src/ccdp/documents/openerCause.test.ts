import { expect, it, vi } from 'vitest'
import { type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { startOpenerCause } from './openerCause.js'

const ui: FakeDocumentUi = fakeDocumentUi()

vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

it('draws the Callback failure on a page that closes on one tap [LIBID-BROWSER-034]', () => {
  startOpenerCause()
  // `failView` draws the close button; ui tests tap it.
  expect(ui.failures).toEqual([
    'Unable to reconnect to the application. The sign-in provider may have isolated this window, preventing the ceremony from continuing. Return to your application.',
  ])
})
