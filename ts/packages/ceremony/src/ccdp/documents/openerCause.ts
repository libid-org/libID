import { isCeremonyId } from '../navigation.js'
import { takeOpener } from '../openerNote.js'
import { messages, popupErrorMessages } from '../uiMessages.js'
import { failView } from './ui.js'

/** What the Application reads on arrival. It is public and authorizes nothing. */
const INTERRUPTED = '/#libid-sign-in-interrupted'

/**
 * The page a Callback with no opener to hand its return to moves to, one path per cause: it
 * shows the Callback's own failure, and its requests tell the causes apart.
 *
 * It closes the window, which shows the Application behind it. A tab the browser restored refuses
 * the close; the page then goes to the origin Prefetch noted for this ceremony.
 */
export function startOpenerCause(): void {
  const ceremonyId = location.hash.slice(1)
  history.replaceState(null, '', location.pathname)
  failView(messages.returnToApplication(popupErrorMessages['fallback-unavailable']))
  const origin = isCeremonyId(ceremonyId) ? takeOpener(ceremonyId) : null
  window.close()
  // A window that accepted the close already reads as closed.
  if (origin !== null && !window.closed) location.replace(origin + INTERRUPTED)
}
