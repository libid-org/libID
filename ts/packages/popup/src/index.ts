/// @libid/popup — one popup browsing context and its logical connection.
/// The Service Worker handler lives behind `@libid/popup/worker`.

export {
  type AcceptOptions,
  type ConnectionEnd,
  type ConnectOptions,
  accept,
  PopupConnection,
} from './connection.js'
export { type PopupDiagnostic, PopupError, type PopupErrorCode } from './diagnostics.js'
export type {
  Carrier,
  CarrierConstructor,
  Message,
  MessageType,
} from './message.js'
export { type CurrentOptions, closeWindow, currentWindow, PopupWindow } from './window.js'
