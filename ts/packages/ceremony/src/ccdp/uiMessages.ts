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
   * The platform's window lost during authorization, in place of `popup-unavailable`'s text. After
   * a login page that isolates the window, the platform never returns to the authorization, so the
   * person logs in first and tries again.
   */
  windowLost: (platform: string, loginIsolatesWindow: boolean) =>
    loginIsolatesWindow
      ? `The ${platform} window closed or lost its connection. If ${platform} asked you to log in, log in to ${platform} in this browser first, then try again.`
      : `The ${platform} window closed before you finished. Try again.`,
  returnToApplication: (message: string) => `${message} Return to your application.`,
  /** The failure page's button, for a browser that refused to close it at once. */
  closeTab: 'Close this tab and go back',
  /** A delivered proof still needs its opener, the previous tab when the popup is a tab, as in a handoff. */
  backToPreviousTab: (message: string) => `${message} Go back to the previous tab.`,
  unsupportedVersion:
    'This ceremony version is no longer supported. Update the application and try again.',
  unableToContinue: 'Unable to continue.',
  notFoundTitle: 'Not found',
  notFound: 'Not found.',
  missingRoot: 'Missing ceremony root',
  oauthReturnTooLarge: 'OAuth return too large',
  invalidOAuthState: 'Invalid OAuth state',
  invalidCallbackInputs: 'Invalid Callback inputs',
  missingApplicationOrigin: 'Authenticated Application origin unavailable',
  callbackClosed: 'Callback connection closed',
  proverClosed: 'Prover connection closed',
  connectionEnded: 'Popup connection ended',
  cancelled: 'Ceremony cancelled',
  connectionInitializationFailed: 'Unable to initialize ceremony connection',
  invalidProvingRequest: 'Invalid proving request',
  /** The handoff dialogs (ceremony-handoff.md). */
  handoff: {
    preparing: 'Preparing a link…',
    title: 'Continue in your browser',
    explain: (platform: string) =>
      `This browser can't open the ${platform} sign-in window. Open this link in Safari or Chrome, finish there, then come back here.`,
    open: 'Open in browser',
    copy: 'Copy link',
    copied: 'Link copied.',
    selected: 'The link is selected: copy it, then open it in your browser.',
    linkLabel: 'Link to open in your browser',
    waiting: 'Waiting for your browser…',
    cancel: 'Cancel',
    cancelled: 'Sign-in was cancelled.',
    checkTitle: 'Check your account',
    signedIn: (platform: string, user: string) => `Signed in with ${platform} as ${user}.`,
    continue: 'Continue',
    notYou: 'Not you? Start again',
    notYouError: 'Start again to sign in with your own account.',
    expired: 'This request has expired. Start again.',
    mismatch: 'The result that came back does not match this request. Start again.',
    loading: 'Loading…',
    confirmTitle: (platform: string) => `Continue with ${platform}?`,
    confirm: (platform: string) =>
      `Continue only if you started this yourself. Your ${platform} account confirms:`,
    start: (platform: string) => `Continue with ${platform}`,
    embeddedTitle: 'Open in your browser',
    embedded: "This browser can't open the sign-in window. Copy this link into Safari or Chrome.",
    framed: "This page can't sign you in inside another site. Open this link in its own tab.",
    mayEmbed:
      "This app's browser may not open the sign-in window. Copy this link into Safari or Chrome.",
    tryHere: 'Try here anyway',
    framedRequest: "This page can't sign you in inside another site. Open it in its own tab.",
    undescribedRequest: "The app can't show what this sign-in is for, so it can't continue.",
    unusableTitle: "This link can't be used",
    invalid: 'This link is incomplete. Copy it again from the app you came from.',
    linkExpired: 'This link has expired. Start again from the app you came from.',
    used: 'This link was already used. Go back to the app you came from.',
    undescribed: "The app can't show what this link asks for, so it can't continue.",
    requester:
      "The link opened inside this app, where you can't sign in. Start again here, then copy the link into Safari or Chrome.",
    restart: 'Start again',
    stayed:
      'The link opened inside this app. Copy it into Safari or Chrome, finish there, then come back here.',
    unsupported: "This page can't run the sign-in this link asks for.",
    blocked:
      'Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.',
    doneTitle: 'Done',
    done: 'Go back to the app you came from to finish.',
    declined: 'Sign-in was declined. Go back to the app you came from.',
    unreachableTitle: "Couldn't reach the app",
    unreachable: 'Check your connection, then try again.',
    sending: 'Sending the result back…',
    unsent: "The result couldn't be sent back. Check your connection, then try again.",
    tryAgain: 'Try again',
    close: 'Close',
  },
  platformNames: { google: 'Google', x: 'X', github: 'GitHub' },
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
