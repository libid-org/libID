import type { PopupErrorCode } from '@libid/popup'
import type { CeremonyStage as Stage } from '../events.js'

/** Package-owned CCDP display text: document UI, client stages, failure text and the build's inline fallbacks. */
export const messages = {
  brand: 'libID',
  /** The logo opens this in a new tab, so the popup document never navigates. */
  brandUrl: 'https://lib.id/',
  brandLink: 'libID (opens in a new tab)',
  preparation: 'Preparing your ceremony',
  /** An app's embedded browser can have no Service Workers, which the sign-in needs. */
  serviceWorkerUnavailable:
    "This browser can't run the sign-in. Open the site in Safari or Chrome.",
  authorization: (platform: string) => `Authorize with ${platform}`,
  proofPreparation: 'Preparing your identity proof',
  notarization: 'Notarizing your identity data',
  zkProving: 'Creating your identity proof with ZK',
  progress: 'Ceremony in progress',
  slowProving:
    'Proving is slower because JavaScript JIT is off for this site. To prove faster next time, turn it on in the site settings next to the address bar.',
  /** Below the proving phrases: closing the page ends the run. */
  keepOpen: "(keep this page open until it's done)",
  /** Rotates under the stage label while proving, in this order. */
  provingQuips: [
    "Proving it's you without telling anyone…",
    "Convincing the internet you're you…",
    'Keeping your data to yourself…',
    "Making sure you're really you…",
    "Showing it's your account, nothing more…",
    'Your secrets stay yours…',
    'Vouching for you, privately…',
    'Packing your proof with care…',
  ],
  proofReceived: 'Proof received',
  proofDelivered: 'Proof delivered.',
  authorizationDeclined: 'Authorization declined.',
  /**
   * The platform's window lost before Prefetch readiness or during authorization, in place of
   * `popup-unavailable`'s text. After a login page that isolates the window, the platform never
   * returns to the authorization, so the person logs in first and tries again.
   */
  windowLost: (platform: string, loginIsolatesWindow: boolean) =>
    loginIsolatesWindow
      ? `The ${platform} window closed or lost its connection. If ${platform} asked you to log in, log in to ${platform} in this browser first, then try again.`
      : `The ${platform} window closed before you finished. Try again.`,
  /** Prover's offer to confirm again once the platform's short-lived code ran out unsent. */
  renewalNeeded: (platform: string, site: string) =>
    `Your connection took longer than ${platform} allows. Everything is ready: ${platform} only has to confirm once more, for ${site}.`,
  renewalButton: (platform: string) => `Continue with ${platform}`,
  renewalBlocked: (platform: string) =>
    `Your browser blocked ${platform}'s window. Allow it, then press again.`,
  renewalClosed: (platform: string) =>
    `Confirm in the ${platform} window that is open. If you closed it, please start again.`,
  renewalExpired: (platform: string) => `${platform} did not confirm in time. Please start again.`,
  /** The page a renewed authorization returns to. */
  renewalTaken: 'Confirmed. You can close this window.',
  renewalUnanswered: 'Go back to the other tab to finish.',
  renewalRefused: 'Not confirmed. You can close this window.',
  renewalStale: 'This confirmation ran out. Go back to the other tab.',
  returnToApplication: (message: string) => `${message} Return to your application.`,
  /** The failure page's button, for a browser that refused to close it at once. */
  closeTab: 'Close this tab and go back',
  /** In place of the button, once the browser refused its tap too. */
  closeByHand: (message: string) =>
    `${message} Your browser keeps this tab open. Close it yourself.`,
  /** A delivered proof still needs its opener, the previous tab when the popup is a tab. */
  backToPreviousTab: (message: string) => `${message} Go back to the previous tab.`,
  unsupportedVersion:
    'This ceremony version is no longer supported. Update the application and try again.',
  unableToContinue: 'Unable to continue.',
  notFoundTitle: 'Not found',
  notFound: 'Not found.',
  oauthReturnTooLarge: 'OAuth return too large',
  invalidOAuthState: 'Invalid OAuth state',
  invalidCallbackInputs: 'Invalid Callback inputs',
  missingApplicationOrigin: 'Authenticated Application origin unavailable',
  callbackClosed: 'Callback connection closed',
  proverClosed: 'Prover connection closed',
  connectionEnded: 'Popup connection ended',
  newWindowRequired: 'This window can no longer start sign-in. Try again in a new popup.',
  cancelled: 'Ceremony cancelled',
  connectionInitializationFailed: 'Unable to initialize ceremony connection',
  invalidProvingRequest: 'Invalid proving request',
  platformNames: { google: 'Google', x: 'X', github: 'GitHub', telegram: 'Telegram' },
} as const

/** Translate transport codes here; popup owns codes, CCDP owns their presentation. */
export const popupErrorMessages = {
  'popup-unavailable':
    'Popup is unavailable. It may have been closed or isolated by the provider (COOP). If you did not close it, the popup connection was lost.',
  'popup-unsupported':
    'This browser could not open the sign-in window. Try again, or open this page in Safari or Chrome.',
  'fallback-unavailable':
    'Unable to reconnect to the application. The sign-in provider may have isolated this window, preventing the ceremony from continuing.',
  'fallback-failed': 'This popup could not establish a fallback connection to the application.',
  'handshake-rejected':
    'The popup connection failed authentication. Check the application and popup origins and connection configuration.',
  'decode-rejected': 'The popup connection received an invalid message.',
  'control-rejected': 'The popup connection received an invalid control message.',
  'continuity-unsupported': 'This browser cannot preserve the popup connection across navigation.',
  'keep-failed': 'Unable to preserve the popup connection before navigation.',
  'claim-failed': 'Unable to restore the popup connection after navigation.',
  'isolation-unavailable': 'The browser isolation required for proving is unavailable.',
  'send-unavailable': 'Unable to send a message because the popup connection is unavailable.',
  'connection-closed': messages.connectionEnded,
} satisfies Record<PopupErrorCode, string>

export type CeremonyStage = Stage

/** Package-owned presentation; stage intervals do not describe exclusive execution time. */
export const CeremonyStage = {
  message(stage: CeremonyStage, platform: string): string {
    return {
      preparation: messages.preparation,
      authorization: messages.authorization(platform),
      'proof-preparation': messages.proofPreparation,
      notarization: messages.notarization,
      'zk-proving': messages.zkProving,
    }[stage]
  },
}
