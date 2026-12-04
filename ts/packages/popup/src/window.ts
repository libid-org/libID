// The popup lifecycle object. `open` captures the application's retained
// handle (or its absence, for the native-anchor path); `current` captures the
// popup document, its opener, and the matching Service Worker registration.
// Everything but `opened` is package-internal and reached through
// PopupConnection so continuity and control rules always apply.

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
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

function usable(handle: WindowProxy | null): handle is WindowProxy {
  if (handle === null) return false
  try {
    return !handle.closed
  } catch {
    return false
  }
}

/**
 * A browser embedded in another app (a webview), where a new window is no separate top-level
 * traversable (ASM-POPUP-05). Android System WebView names itself in the client hints brands,
 * even when the app rewrites its user agent; an iOS WKWebView with a native bridge, as every
 * wallet has, exposes `window.webkit.messageHandlers`, which Safari does not.
 * ponytail: two signals measured in Rabby and OKX on both platforms; add one per new host.
 */
function embedded(): boolean {
  const hints = (globalThis.navigator as { userAgentData?: { brands?: { brand: string }[] } })
    ?.userAgentData
  if (hints?.brands?.some(({ brand }) => brand === 'Android WebView')) return true
  const webkit = (globalThis.window as { webkit?: { messageHandlers?: unknown } } | undefined)
    ?.webkit
  return typeof webkit?.messageHandlers === 'object' && webkit.messageHandlers !== null
}

// Placement is a sequence of launch hints, not a registry of live windows:
// COOP can make a still-open popup's retained handle report closed.
let nextLeft = 0
let cascade = 0

/**
 * Attempts `window.open('about:blank', name, 'popup,…')`. The popup is always requested as a
 * separate window; `features` may add size or position and MUST NOT sever the opener. Without a
 * position, new windows are placed side by side, then staggered when the screen is full.
 * Placement is best-effort; browsers and window managers may ignore it.
 */
function openWindow(name: string, features: string): OpenedWindow {
  if (/\b(noopener|noreferrer)\b/i.test(features)) {
    throw new TypeError('popup features must not sever the opener')
  }
  // Opening there replaces or blanks the application page, or opens nothing visible.
  if (embedded()) return new OpenedWindow(null, window, true)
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
  const handle = window.open('about:blank', name, windowFeatures)
  if (handle && !positioned) {
    nextLeft = left + width + 32
    cascade = offset
  }
  return new OpenedWindow(handle, window)
}

/** Until a replaced document first navigates again; WebKit fails a stalled load at about 2.7 s. */
export const RENAVIGATE_MS = 3_000

/** A fresh window name: random, so a page reload never reuses an earlier popup by name. */
const windowName = () => `popup-${crypto.randomUUID()}`

export class PopupWindow {
  protected constructor() {}

  /** Synchronously opens a popup under a fresh name, for an activation with no anchor fallback. */
  static open(features = ''): PopupWindow {
    return openWindow(windowName(), features)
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
      const name = windowName()
      const popup = openWindow(name, features)
      anchor.target = name
      if (popup.opened || popup.unsupported) event.preventDefault()
      else popup.anchor = { element: anchor, event }
      return popup
    } catch (error) {
      // A refused activation navigates nowhere, the application page included.
      event.preventDefault()
      throw error
    }
  }

  /**
   * Adopts the current popup document; creates nothing. `fragment` is the
   * document's URL fragment as the host captured it, for a bootstrap that
   * clears the URL before importing the package; it defaults to the current
   * `location.hash`. The package treats it as opaque and keeps a snapshot
   * only while an isolation fallback may still need it.
   * `scope` pins continuity to one registration, which need not exist yet.
   */
  static current(fragment?: string, options: CurrentOptions = {}): PopupWindow {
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
   * False in a browser embedded in another app (a webview), whose new windows replace or blank
   * the application page or never show. There `open` and `fromAnchor` create nothing, the
   * anchor navigates nowhere, and the connection fails with `popup-unsupported`.
   */
  static get supported(): boolean {
    return !embedded()
  }

  get opened(): boolean {
    return false
  }
}

/** @internal */
export class OpenedWindow extends PopupWindow {
  handle: WindowProxy | null
  /** One-shot: a second `connect` over the same object throws. */
  connected = false
  /** The anchor a blocked `fromAnchor` activation leaves to create the popup. */
  anchor: { element: HTMLAnchorElement; event: Event } | null = null

  constructor(
    handle: WindowProxy | null,
    readonly view: View,
    /** Never attempted: an embedded browser (`PopupWindow.supported` is false). */
    readonly unsupported = false,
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

  bind(source: WindowProxy): void {
    if (this.handle !== null) throw new Error('popup already bound')
    this.handle = source
  }

  replace(url: string): void {
    this.handle?.location.replace(url)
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
export class CurrentWindow extends PopupWindow {
  constructor(
    readonly view: Window,
    /**
     * The registrations a document claims from, or with `url` the one a
     * departing document keeps into for that destination; resolved per use.
     */
    readonly registrations: (url?: string) => Promise<readonly ServiceWorkerRegistration[]>,
    fragment = '',
  ) {
    super()
    this.fragment = fragment.startsWith('#') ? fragment.slice(1) : fragment
  }

  /** The captured fragment without its `#`, until `accept` takes it. */
  fragment: string

  override get opened(): boolean {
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
