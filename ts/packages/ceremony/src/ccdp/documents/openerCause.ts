import { messages, popupErrorMessages } from '../uiMessages.js'
import { failView } from './ui.js'

/**
 * The page a Callback with no opener to hand its return to moves to, one path per cause: it
 * shows the Callback's own failure, and its requests tell the causes apart.
 */
export function startOpenerCause(): void {
  failView(messages.returnToApplication(popupErrorMessages['fallback-unavailable']))
  window.close()
}
