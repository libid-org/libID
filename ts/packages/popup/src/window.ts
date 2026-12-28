// The popup lifecycle object. `open` captures the application's retained
// handle (or its absence, for the native-anchor path); `current` captures the
// popup document, its opener, and the matching Service Worker registration.
// Everything but `opened` and `fragment` is package-internal and reached
// through PopupConnection so continuity and control rules always apply.

import { KEEPER_REPLY_TIMEOUT_MS, unwrapClaimFragment } from './keeper.js'

export interface CurrentOptions {
  /**
   * The exact scope of the registration continuity goes through, resolved
   * against the current document and same-origin. Without it the departing
   * document keeps into the registration that will control its destination
   * and a document claims from every registration on the origin.
   */
  scope?: string
}

/** The listening surface of a Window, injectable for unit tests. */
export interface View {
  readonly document?: { readonly visibilityState: DocumentVisibilityState }
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  addEventListener(
    type: 'visibilitychange' | 'blur',
    listener: () => void,
    options: AddEventListenerOptions,
  ): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

/** Why a retained handle gives no direct control. */
export type Unusable = 'handle-closed' | 'handle-unreadable'

function usable(handle: WindowProxy | null): handle is WindowProxy {
  return handle !== null && unusable(handle) === undefined
}

function unusable(handle: WindowProxy): Unusable | undefined {
  try {
    return handle.closed ? 'handle-closed' : undefined
  } catch {
    return 'handle-unreadable'
  }
}

/**
 * Reading the window's location is refused as another origin's. A window this page just opened
 * is on this page's own `about:blank`, unless the browser did not link it to this page: WebKit
 * then gives its document an opaque origin, and refuses this page's navigation of it too.
 */
function foreign(handle: WindowProxy): boolean {
  try {
    void handle.location.href
    return false
  } catch (error) {
    return (error as { name?: unknown } | null)?.name === 'SecurityError'
  }
}

/**
 * A browser built into another app, whose new windows open where nothing reaches this page and the
 * person may find no way back (REQ-POPUP-LIFE-08): an Android WebView, by its client-hint brand,
 * which wallets that disguise their user agent keep, or its `wv` token; a React Native WebView, on
 * any platform, by the bridge it gives the page, which no browser has; or WebKit on iOS without
 * service workers, which WebKit gives only to the browsers Apple admits, and with an app's script
 * message handlers, which Safari never exposes. Read before any window.
 */
function embeddedBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const hints = (navigator as { userAgentData?: { brands?: { brand: string }[] } }).userAgentData
  if (hints?.brands?.some(({ brand }) => brand === 'Android WebView')) return true
  const agent = String(navigator.userAgent)
  if (/Android/.test(agent) && /; wv\)/.test(agent)) return true
  // MetaMask's view on iOS exposes service workers: only its bridge tells it.
  if ((globalThis as { ReactNativeWebView?: unknown }).ReactNativeWebView !== undefined) return true
  const apple =
    /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)
  // Service workers need a secure context, in any browser; Safari in Lockdown Mode hides them too.
  return (
    apple &&
    globalThis.isSecureContext !== false &&
    !('serviceWorker' in navigator) &&
    (globalThis as { webkit?: { messageHandlers?: unknown } }).webkit?.messageHandlers !== undefined
  )
}

// Placement is a sequence of launch hints, not a registry of live windows:
// COOP can make a still-open popup's retained handle report closed.
let nextLeft = 0
let cascade = 0

function requireOpener(features: string): void {
  if (/\b(noopener|noreferrer)\b/i.test(features)) {
    throw new TypeError('popup features must not sever the opener')
  }
}

/**
 * Attempts `window.open('about:blank', name, 'popup,…')`. The popup is always requested as a
 * separate window; `features` may add size or position and MUST NOT sever the opener. Without a
 * position, new windows are placed side by side, then staggered when the screen is full.
 * Placement is best-effort; browsers and window managers may ignore it. Null where the browser
 * returned this page instead of a window.
 */
function openWindow(name: string, features: string): OpenedWindow | null {
  let windowFeatures = features === '' ? 'popup' : `popup,${features}`
  const positioned = /(?:^|[\s,])(?:left|top|screenx|screeny)(?:[\s,=]|$)/i.test(features)
  let left = nextLeft
  let offset = cascade
  let width = 0
  if (!positioned) {
    const { screen } = window
    // availLeft/Top are supported by desktop engines but absent from lib.dom.
    const bounds = screen as Screen & { availLeft?: number; availTop?: number }
    const requested = [
      ...features.matchAll(/(?:^|[\s,])(?:width|innerwidth)\s*=\s*([+-]?\d+)/gi),
    ].at(-1)?.[1]
    width = Math.min(screen.availWidth, Math.max(100, Number(requested) || window.outerWidth))
    if (left + width > screen.availWidth) {
      offset = (offset + 32) % 256
      left = Math.min(offset, Math.max(0, screen.availWidth - width))
    }
    windowFeatures += `,left=${(bounds.availLeft ?? window.screenX) + left},top=${(bounds.availTop ?? window.screenY) + offset}`
  }
  // Read before opening, which consumes the activation; without the API (older Safari and
  // Firefox), a missing window may be a block for lack of one, which says nothing of the browser.
  const activated = navigator.userActivation?.isActive ?? false
  const handle = window.open('about:blank', name, windowFeatures)
  // REQ-POPUP-LIFE-07: a browser without separate windows (Android WebView by default) returns
  // this page, which it then navigates: no window came, whatever the activation, and none will.
  if (handle === window) return null
  // REQ-POPUP-LIFE-07: a window that reads open on another origin's document from the start (some
  // Safari on iOS) is one this page can neither navigate, close nor be reached from: it counts as
  // no window, which an anchor can still make.
  if (usable(handle) && foreign(handle)) {
    const none = new OpenedWindow(null, window, true)
    none.unreachable = true
    return none
  }
  if (handle && !positioned) {
    nextLeft = left + width + 32
    cascade = offset
  }
  return new OpenedWindow(handle, window, handle === null && activated)
}

/** Until a replaced document first navigates again; WebKit fails a stalled load at about 2.7 s. */
export const RENAVIGATE_MS = 3_000

/** A fresh window name: random, so a page reload never reuses an earlier popup by name. */
const windowName = () => `popup-${crypto.randomUUID()}`

export class PopupWindow {
  protected constructor() {}

  /**
   * Synchronously opens a popup under a fresh name, for an activation with no anchor fallback.
   * `event`, the activation's, tells a modified one (a background tab) where `window.event` can't:
   * in a listener in a shadow tree.
   */
  static open(features = '', event?: Event): PopupWindow {
    requireOpener(features)
    // REQ-POPUP-LIFE-08: where new windows can't reach this page, none is created; the
    // application goes elsewhere.
    if (embeddedBrowser()) return new OpenedWindow(null, window, true)
    const popup = openWindow(windowName(), features) ?? new OpenedWindow(null, window, true)
    if (event) popup.aside ||= modifiedActivation(event as Partial<MouseEvent>)
    return popup
  }

  /**
   * Opens the popup for an anchor's activation, scripted first. When the window opens, the
   * anchor's own navigation is suppressed. When the browser blocks it, that navigation creates
   * the popup under the same name and the connection binds it; a `navigate` during the
   * activation points the anchor at its destination; the anchor needs no target, and its href
   * can stay a placeholder that keeps it focusable.
   */
  static fromAnchor(event: MouseEvent, features = ''): PopupWindow {
    const anchor = event.currentTarget
    try {
      if (typeof HTMLAnchorElement === 'undefined' || !(anchor instanceof HTMLAnchorElement)) {
        throw new TypeError('fromAnchor requires an anchor activation')
      }
      // Link types are ASCII case-insensitive; relList.contains is not.
      if (/(?:^|\s)no(?:opener|referrer)(?:\s|$)/i.test(anchor.rel)) {
        throw new TypeError('the anchor must not sever the opener')
      }
      requireOpener(features)
      // REQ-POPUP-LIFE-08: no window, and no anchor navigation that could replace this page.
      if (embeddedBrowser()) {
        event.preventDefault()
        return new OpenedWindow(null, window, true)
      }
      const name = windowName()
      const popup = openWindow(name, features)
      // A browser that returned this page would navigate it through the anchor too.
      if (!popup) {
        event.preventDefault()
        return new OpenedWindow(null, window, true)
      }
      anchor.target = name
      // Its own event, which `window.event` hides from a listener in a shadow tree.
      popup.aside ||= modifiedActivation(event)
      if (popup.opened) event.preventDefault()
      else popup.anchor = { element: anchor, event }
      return popup
    } catch (error) {
      // A refused activation navigates nowhere, the application page included.
      event.preventDefault()
      throw error
    }
  }

  /** See {@link currentWindow}. */
  static readonly current = currentWindow

  /**
   * A browser built into another app, as a wallet's, told before any window: an Android WebView, a
   * React Native WebView, or an iOS app's WebKit view, without service workers and with the app's
   * message handlers. Its
   * new windows open, if at all, where nothing reaches this page, in a tab the person may find no
   * way back from.
   */
  static get embedded(): boolean {
    return embeddedBrowser()
  }

  get opened(): boolean {
    return false
  }

  /**
   * The caller's captured URL fragment without its leading `#` or any
   * internal transport continuity envelope (`REQ-POPUP-CONT-08`).
   */
  get fragment(): string {
    return ''
  }
}

/**
 * The activation carries a modifier or the middle button. Without one given, the event being
 * dispatched, as `window.event` reports it, which a listener in a shadow tree does not see.
 */
function modifiedActivation(
  event = (globalThis as { event?: Partial<MouseEvent> }).event,
): boolean {
  return Boolean(
    event?.ctrlKey || event?.metaKey || event?.shiftKey || event?.altKey || event?.button === 1,
  )
}

/** @internal */
export class OpenedWindow extends PopupWindow {
  handle: WindowProxy | null
  /** One-shot: a second `connect` over the same object throws. */
  connected = false
  /** The anchor a blocked `fromAnchor` activation leaves to create the popup. */
  anchor: { element: HTMLAnchorElement; event: Event } | null = null
  /** When the window was created, which a connection made later counts a loss from. */
  readonly createdAt = performance.now()
  /**
   * The activation asked for a tab or window of its own (Ctrl, Cmd, Shift, Alt or the middle
   * button), which a browser may open behind this page, unseen by design.
   */
  aside = modifiedActivation()
  /** The browser opened a window this page cannot reach: no window came. */
  unreachable = false

  constructor(
    handle: WindowProxy | null,
    readonly view: View,
    /** No window came for a scripted creation under transient activation. */
    readonly refused = false,
  ) {
    super()
    this.handle = handle
  }

  override get opened(): boolean {
    return this.handle !== null
  }

  /** Direct control: a retained handle that does not report closed. */
  get direct(): boolean {
    return usable(this.handle)
  }

  /** Why the retained handle gives no direct control; undefined while it does, or with no handle. */
  get unusable(): Unusable | undefined {
    return this.handle === null ? undefined : unusable(this.handle)
  }

  /**
   * Still on the opener-origin `about:blank` it opened with: no destination has committed. A
   * committed cross-origin document makes the location unreadable.
   */
  get blank(): boolean {
    try {
      return this.direct && this.handle!.location.href === 'about:blank'
    } catch {
      return false
    }
  }

  /**
   * Still blank, and unfocused or hidden: a window shown to the person is focused and visible at
   * once, even in a headless browser, which only pretends its other pages are.
   */
  get unseen(): boolean {
    if (!this.blank) return false
    try {
      const document = this.handle!.document
      return !document.hasFocus() || document.visibilityState !== 'visible'
    } catch {
      return false
    }
  }

  bind(source: WindowProxy): void {
    if (this.handle !== null) throw new Error('popup already bound')
    this.handle = source
  }

  /** False where the browser refuses this page's navigation of the window (a SecurityError). */
  replace(url: string): boolean {
    try {
      this.handle?.location.replace(url)
      return true
    } catch {
      return false
    }
  }

  /** Point a still-dispatching anchor activation at `url`, where its own navigation then goes. */
  pointAnchor(url: string): void {
    if (this.anchor && this.anchor.event.eventPhase !== Event.NONE) this.anchor.element.href = url
  }

  closeHandle(): void {
    try {
      this.handle?.close()
    } catch {
      // A discarded browsing context makes closure best-effort.
    }
  }
}

/** @internal */
export class CurrentWindow implements PopupWindow {
  constructor(
    readonly view: Window,
    /**
     * The registrations a document claims from, or with `url` the one a
     * departing document keeps into for that destination; resolved per use.
     */
    readonly registrations: (url?: string) => Promise<readonly ServiceWorkerRegistration[]>,
    fragment = '',
  ) {
    const unwrapped = unwrapClaimFragment(fragment)
    this.fragment = unwrapped.fragment
    this.claimToken = unwrapped.claimToken
  }

  /** The captured caller fragment without its `#` or internal transport envelope, until `accept` takes it. */
  fragment: string

  /** Per-hop continuity capability unwrapped from the arrival fragment, until `accept` takes it. */
  claimToken: string | null

  get opened(): boolean {
    return true
  }

  /**
   * Replaces this document, then again while it is still here, at doubling
   * intervals from `RENAVIGATE_MS`. WebKit can leave a navigation that switches
   * browsing context group uncommitted for good, and a fresh one usually gets
   * through (https://bugs.webkit.org/show_bug.cgi?id=327297). A navigation that is
   * only slow restarts a few times at most and keeps its port: the worker holds
   * it while this document is present.
   */
  replace(url: string, delay = RENAVIGATE_MS): void {
    this.view.location.replace(url)
    setTimeout(() => this.replace(url, delay * 2), delay)
  }

  /** Whether this document is cross-origin isolated, by any policy. */
  get isolated(): boolean {
    return this.view.crossOriginIsolated === true
  }

  /** The opener while it is usable; a closed opener counts as absent. */
  get opener(): WindowProxy | null {
    const opener = this.view.opener as WindowProxy | null
    return usable(opener) ? opener : null
  }
}

/**
 * Adopts the current popup document; creates nothing. `fragment` is the
 * document's URL fragment as the host captured it, for a bootstrap that
 * clears the URL before importing the package; it defaults to the current
 * `location.hash`. Any internal transport continuity envelope is stripped
 * immediately from `window.fragment` (without mutating `location.hash`, so a
 * host that did not already clear the URL should call `history.replaceState`
 * if it does not want the already-spent token left in the address bar), leaving
 * only the caller's opaque fragment, which the package keeps only while an
 * isolation fallback may still need it. `scope` pins continuity to one
 * registration, which need not exist yet.
 */
export function currentWindow(fragment?: string, options: CurrentOptions = {}): PopupWindow {
  if (window.top !== window) throw new TypeError('current requires a top-level popup document')
  const container = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
  const controlling = (url: string): Promise<ServiceWorkerRegistration | undefined> =>
    container?.getRegistration(url).catch(() => undefined) ?? Promise.resolve(undefined)
  let registrations: (url?: string) => Promise<readonly ServiceWorkerRegistration[]>
  if (options.scope === undefined) {
    registrations = async (url) => {
      if (url === undefined) return container?.getRegistrations().catch(() => []) ?? []
      const found = await controlling(url)
      return found ? [found] : []
    }
  } else {
    const scope = new URL(options.scope, window.location.href)
    if (scope.origin !== window.location.origin) {
      throw new TypeError('worker scope must be same-origin')
    }
    // getRegistration answers with the registration controlling the scope
    // URL; a shorter scope that merely contains it does not count.
    registrations = async () => {
      const found = await controlling(scope.href)
      return found?.scope === scope.href ? [found] : []
    }
  }
  return new CurrentWindow(window, registrations, fragment ?? window.location.hash)
}

/**
 * Closes a popup document's window once everything the document sent has left its process. An
 * isolated popup's process ends with its window, and WebKit on Linux then drops whatever its
 * Network Process had not yet read, a port's last messages included. That process also answers a
 * worker lookup, only after reading everything sent earlier, so the answer shows it arrived. The
 * application cannot answer instead: a phone may freeze its tab until this window closes.
 */
export async function closeWindow(view: Pick<Window, 'close'> = window): Promise<void> {
  try {
    await Promise.race([
      navigator.serviceWorker?.getRegistration(),
      new Promise((resolve) => setTimeout(resolve, KEEPER_REPLY_TIMEOUT_MS)),
    ])
  } catch {
    // No answer to wait for; the window closes all the same.
  }
  view.close()
}
