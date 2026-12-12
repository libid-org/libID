// The logical connection (docs/connection.md, docs/control.md): one
// application endpoint that may see several popup documents, and one popup
// endpoint per document. Both share handler routes and closure; the
// popup side consumes navigation/close controls and reports document departure.

import {
  createReporter,
  type DiagnosticCode,
  type PopupDiagnostic,
  PopupError,
  type PopupErrorCode,
  type Reporter,
  reportUndeliverable,
} from './diagnostics.js'
import {
  activeRegistration,
  CARRIER_CLAIM_TIMEOUT_MS,
  depart,
  KEEPER_REPLY_TIMEOUT_MS,
  PortKeeper,
} from './keeper.js'
import {
  type Carrier,
  type CarrierConstructor,
  DEPARTED,
  decodeControl,
  isAllowedOrigin,
  isCanonicalWebUrl,
  isConnectionId,
  isNavigationCarrier,
  isReservedType,
  MAX_TYPE_LENGTH,
  type Message,
  type MessageType,
  type Navigate,
  type OriginAllowlist,
  onReplacement,
  type PopupControl,
  prepareNavigation,
  requireOrigins,
  routingType,
} from './message.js'
import { listenForPopupPorts, PortCarrier, requestApplicationPort } from './port.js'
import { CurrentWindow, OpenedWindow, type PopupWindow, RENAVIGATE_MS } from './window.js'

/** How a logical connection ended. */
export type ConnectionEnd = { outcome: 'closed' } | { outcome: 'failed'; code: PopupErrorCode }

export interface PopupConnection<Out extends Message, In extends Message = Out> {
  /** The logical connection's UUID, which both endpoints were given. */
  readonly connectionId: string
  /**
   * Settles when this endpoint has selected its first carrier, or rejects if it failed first.
   * The application's also rejects with `connection-closed` if it ends closed first.
   */
  readonly ready: Promise<void>
  /**
   * Settles once on explicit close, reported document departure, or detected failure.
   * Never rejects. An unreachable handle fails only without a carrier or pending recovery.
   * Silence alone does not establish closure.
   */
  readonly closed: Promise<ConnectionEnd>
  /** Authenticated peer of the selected carrier; null before selection or after retirement. */
  readonly peerOrigin: string | null
  send(message: Out): void
  on<N extends In>(message: MessageType<N>, handler: (message: N) => void): () => void
  /**
   * Continuity-preserving navigation between participating documents. `url`
   * carries no fragment; `fragment` supplies one as opaque protocol data,
   * serialized at the call.
   */
  navigate(url: string, fragment?: URLSearchParams): Promise<void>
  /**
   * Navigation to a non-participating document. The destination never
   * crosses any carrier: the application navigates its retained handle
   * directly and the popup replaces itself locally. The current carrier is
   * retired, not preserved.
   */
  navigateAway(url: string, fragment?: URLSearchParams): Promise<void>
  close(): Promise<void>
}

export interface ConnectOptions {
  connectionId: string
  allowedPopupOrigins: OriginAllowlist
  /** Armed once; pending recovery survives handle loss without a connection-layer timeout. */
  fallback?: CarrierConstructor
  /**
   * The first destination keeps its opener (sends no isolating COOP). Before anything loaded, a
   * window then lost at once with this page neither hidden nor unfocused or a blank window nobody
   * sees (neither where a modified activation asked for it), or this page visible again with the
   * window still open, means this browser cannot keep one: the connection fails
   * `popup-unsupported` (REQ-POPUP-LIFE-07). Otherwise a loss could be that destination's own
   * isolation.
   */
  keepsOpener?: boolean
  onDiagnostic?: (event: PopupDiagnostic) => void
}

export interface AcceptOptions {
  connectionId: string
  /** Admission patterns; the selected peer is always bound to its exact origin. */
  allowedApplicationOrigins: OriginAllowlist
  /**
   * Requires cross-origin isolation. A non-isolated document preserves an
   * available MessagePort through the worker, or defers the fallback
   * constructor until after replacement. The same-origin destination resolves against
   * the current document and inherits its captured fragment; it must not
   * spell a fragment itself.
   */
  isolationFallbackUrl?: string
  /**
   * Whether to query active Service Workers on arrival for a preserved carrier.
   * Defaults to `true`. Set `false` on a document that always arrives from a
   * cross-origin navigation where no worker on this origin can hold a kept port;
   * departure continuity is unaffected.
   */
  claim?: boolean
  fallback?: CarrierConstructor
  onDiagnostic?: (event: PopupDiagnostic) => void
}

function requireConnectionId(value: string): string {
  if (!isConnectionId(value)) {
    throw new TypeError('connectionId must be a canonical lowercase RFC 4122 UUIDv4')
  }
  return value
}

/**
 * The navigation target from a fragment-free URL and optional opaque
 * parameters, serialized now so later mutation of `fragment` is invisible.
 */
function destination(url: string, fragment: URLSearchParams | undefined, report: Reporter): string {
  if (!isCanonicalWebUrl(url) || url.includes('#')) {
    report('control-rejected')
    throw new TypeError(
      'navigation requires a canonical absolute HTTPS (or localhost HTTP) URL without credentials or fragment',
    )
  }
  const serialized = fragment?.toString() ?? ''
  return serialized === '' ? url : `${url}#${serialized}`
}

/**
 * A window lost this soon, before a first destination that keeps its opener loaded, went somewhere
 * the application cannot reach (REQ-POPUP-LIFE-07); later, or after a load, it was closed or
 * isolated.
 */
const LOST_AT_ONCE_MS = 2_000

/** Same origin, path, and query; fragments do not distinguish documents. */
const sameDocument = (url: URL, location: Location): boolean =>
  url.origin === location.origin &&
  url.pathname === location.pathname &&
  url.search === location.search

/** The same-origin HTTPS (or localhost HTTP) isolation fallback, carrying the captured fragment. */
function resolveIsolationFallback(value: string, location: Location, fragment: string): URL {
  let url: URL
  try {
    url = new URL(value, location.href)
  } catch {
    throw new TypeError('isolationFallbackUrl must be a URL')
  }
  if (!isCanonicalWebUrl(url.href) || url.origin !== location.origin || value.includes('#')) {
    throw new TypeError(
      'isolationFallbackUrl must be a same-origin HTTPS (or localhost HTTP) URL without fragment',
    )
  }
  url.hash = fragment
  return url
}

/**
 * Closes a port that carried ClosePopup once the popup answers with its departure, or once a
 * worker keeping it would have handed it on or let it expire: Firefox drops a value waiting in
 * a kept port whose peer closes.
 */
function closeOnDeparture(port: MessagePort): void {
  const close = (): void => {
    clearTimeout(timer)
    port.onmessage = null
    port.close()
  }
  const timer = setTimeout(close, CARRIER_CLAIM_TIMEOUT_MS + KEEPER_REPLY_TIMEOUT_MS)
  port.onmessage = (event: MessageEvent): void => {
    if ((event.data as { type?: unknown } | null)?.type === DEPARTED.type) close()
  }
}

/** A caller type the peer's routing accepts: bounded and not a reserved control. */
function requireRoutable(type: string): void {
  if (isReservedType(type)) throw new TypeError(`"${type}" is a reserved discriminator`)
  if (routingType({ type }) !== type) {
    throw new TypeError(`message type must be 1 to ${MAX_TYPE_LENGTH} characters`)
  }
}

interface Route<In extends Message> {
  decode: (value: unknown) => In
  handler: (message: In) => void
}

/** Shared endpoint state: handler routes, carrier subscription, lifecycle. */
abstract class Endpoint<Out extends Message, In extends Message>
  implements PopupConnection<Out, In>
{
  readonly ready: Promise<void>
  readonly closed: Promise<ConnectionEnd>
  protected readonly controller = new AbortController()
  protected carrier: Carrier | null = null
  protected ended = false
  private readonly routes = new Map<string, Route<In>>()
  private boundOrigin: string | null = null
  private unsubscribe: (() => void) | null = null
  private readonly startedAt = performance.now()
  private resolveReady!: () => void
  private rejectReady!: (error: PopupError) => void
  private settleClosed!: (end: ConnectionEnd) => void

  /**
   * @param closedRejectsReady whether ending closed before selection rejects
   * `ready`; a popup document replacing itself leaves readiness to its successor.
   */
  protected constructor(
    protected readonly report: Reporter,
    private readonly allowedOrigins: OriginAllowlist,
    private readonly closedRejectsReady: boolean,
    readonly connectionId: string,
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.closed = new Promise((resolve) => {
      this.settleClosed = resolve
    })
    // A consumer that only awaits `closed` must not see an unhandled rejection.
    this.ready.catch(() => {})
  }

  get peerOrigin(): string | null {
    return this.boundOrigin
  }

  send(message: Out): void {
    requireRoutable(message.type)
    this.transmit(message)
  }

  /**
   * Sends over the active carrier; a carrier that rejects the value fails the
   * connection. An ended endpoint throws `connection-closed`, as every other
   * operation does.
   */
  protected transmit(value: Message): void {
    if (this.ended) throw new PopupError('connection-closed')
    if (!this.carrier) {
      this.report('send-unavailable')
      throw new PopupError('send-unavailable')
    }
    try {
      this.carrier.send(value)
    } catch (error) {
      this.fail('send-unavailable', true)
      throw error
    }
  }

  on<N extends In>(message: MessageType<N>, handler: (message: N) => void): () => void {
    const { type } = message
    requireRoutable(type)
    if (this.routes.has(type)) throw new TypeError(`"${type}" is already registered`)
    const route: Route<In> = {
      decode: (value) => message.decode(value),
      handler: handler as (message: In) => void,
    }
    this.routes.set(type, route)
    return () => {
      if (this.routes.get(type) === route) this.routes.delete(type)
    }
  }

  abstract navigate(url: string, fragment?: URLSearchParams): Promise<void>
  abstract navigateAway(url: string, fragment?: URLSearchParams): Promise<void>
  abstract close(): Promise<void>

  /** Installs the selected carrier; the class is reported when it was chosen here. */
  protected install(carrier: Carrier, code?: DiagnosticCode): void {
    if (!this.checkPeer(carrier)) return
    this.dropCarrier()
    this.carrier = carrier
    this.boundOrigin = carrier.peerOrigin
    this.unsubscribe = carrier.on((value) => {
      if (this.carrier === carrier) this.receive(value)
    })
    if (code) this.report(code)
    this.resolveReady()
  }

  /** Rejects an invalid binding before either delivery or isolation handoff. */
  protected checkPeer(carrier: Carrier): boolean {
    if (isAllowedOrigin(carrier.peerOrigin, this.allowedOrigins)) return true
    this.discard(carrier)
    this.fail('handshake-rejected')
    return false
  }

  /** Closes a carrier this endpoint will not use. */
  protected discard(carrier: Carrier): void {
    carrier.close()
  }

  protected abstract onControl(control: PopupControl): void

  /**
   * Routes one inbound value. Transport-level rejection fails the
   * connection; an exception thrown by a caller handler is the caller's and
   * propagates to the event loop untouched.
   */
  private receive(value: unknown): void {
    if (this.ended) return
    const type = routingType(value)
    if (type === null) {
      this.fail('decode-rejected')
      return
    }
    if (isReservedType(type)) {
      const control = decodeControl(value as Record<string, unknown>)
      if (control) this.onControl(control)
      else this.fail('control-rejected')
      return
    }
    const route = this.routes.get(type)
    if (!route) {
      this.fail('decode-rejected')
      return
    }
    let message: In
    try {
      message = route.decode(value)
    } catch {
      this.fail('decode-rejected')
      return
    }
    route.handler(message)
  }

  protected dropCarrier(): void {
    this.boundOrigin = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.carrier?.close()
    this.carrier = null
  }

  /**
   * Fails the connection closed. A failure reached through a caller
   * operation reports through that operation; any other is undeliverable
   * and gets the one sanitized console line.
   */
  protected fail(code: PopupErrorCode, viaOperation = false): void {
    if (this.ended) return
    if (viaOperation) this.report(code)
    else reportUndeliverable(this.report, code)
    // A diagnostics listener may close the connection as it hears so: it has ended, closed.
    if (this.ended) return
    this.end({ outcome: 'failed', code })
  }

  protected release(): void {
    if (this.ended) return
    this.end({ outcome: 'closed' })
  }

  private end(end: ConnectionEnd): void {
    this.ended = true
    this.controller.abort()
    this.dropCarrier()
    this.report(
      end.outcome === 'closed' ? 'connection-closed' : 'connection-failed',
      performance.now() - this.startedAt,
    )
    if (end.outcome === 'failed') this.rejectReady(new PopupError(end.code))
    else if (this.closedRejectsReady) this.rejectReady(new PopupError('connection-closed'))
    this.settleClosed(end)
  }
}

class ApplicationEndpoint<Out extends Message, In extends Message> extends Endpoint<Out, In> {
  private readonly stopListening: () => void
  private stopReplacement: (() => void) | null = null
  private fallbackPending: boolean
  private handshakePending = false
  /** When the pending handshake was answered: its hold starts no earlier. */
  private answeredAt = 0
  /** When a direct navigation left the initial `about:blank`, until its destination commits. */
  private navigatedAt: number | undefined
  /** When the handle first read unusable, until a usable reading. */
  private unusableAt: number | undefined
  /**
   * A destination was seen committing, its document asked for a handshake, or a carrier came: the
   * window works.
   */
  private loaded = false
  /** The application page turned visible again after a direct navigation from `about:blank`. */
  private returned = false
  /** The application page was hidden while connected. */
  private hidden: boolean
  /** The application page lost focus while connected, as to a window that took it. */
  private blurred = false
  /** 2 s have passed since the window's creation, or an anchor's activation. */
  private due = false
  private readonly keepsOpener: boolean

  constructor(
    private readonly popup: OpenedWindow,
    options: ConnectOptions,
  ) {
    const allowedPopupOrigins = requireOrigins(options.allowedPopupOrigins, 'allowedPopupOrigins')
    const connectionId = requireConnectionId(options.connectionId)
    super(createReporter(options.onDiagnostic), allowedPopupOrigins, true, connectionId)
    if (popup.connected) throw new Error('PopupWindow is already connected')
    popup.connected = true
    this.fallbackPending = options.fallback !== undefined
    this.keepsOpener = options.keepsOpener === true
    this.hidden = popup.view.document?.visibilityState === 'hidden'

    // Why no window came, when one did but could not be reached.
    if (popup.unreachable) this.report('window-unreachable')
    this.report(popup.opened ? 'window-opened' : 'window-blocked')
    this.stopListening = listenForPopupPorts(
      {
        view: popup.view,
        source: popup.handle,
        onBind: (source) => {
          popup.bind(source)
          this.report('window-bound')
        },
        allowedPopupOrigins,
        connectionId,
      },
      {
        onPort: (port, peerOrigin) =>
          this.install(new PortCarrier(port, peerOrigin), 'carrier-message-port'),
        onFail: () => this.fail('handshake-rejected'),
        onPending: (pending) => {
          this.handshakePending = pending
          if (!pending) return
          this.answeredAt = performance.now()
          // A handshake request comes from the popup's own document: it loaded, so windows work.
          this.loaded = true
        },
      },
    )
    // REQ-POPUP-LIFE-07: no window came for the activation, and no anchor will make one.
    if (popup.refused && !popup.anchor) {
      this.fail('popup-unsupported')
      return
    }
    // A window the person left for and came back from with nothing loaded in it is one the
    // application cannot reach, as one another app opened.
    popup.view.addEventListener(
      'visibilitychange',
      () => {
        if (popup.view.document?.visibilityState !== 'visible') {
          this.hidden = true
          return
        }
        this.checkWindow()
        if (this.navigatedAt !== undefined || this.anchorPending) this.returned = true
        this.checkReturn()
      },
      { signal: this.controller.signal },
    )
    popup.view.addEventListener(
      'blur',
      () => {
        this.blurred = true
      },
      { signal: this.controller.signal },
    )
    if (this.activatedAnchor || (popup.opened && this.keepsOpener)) {
      const due = setTimeout(
        () => {
          this.due = true
          this.checkAnchor()
          this.checkUnseen()
        },
        Math.max(0, LOST_AT_ONCE_MS - (performance.now() - popup.createdAt)),
      )
      this.controller.signal.addEventListener('abort', () => clearTimeout(due), { once: true })
    }

    // Provider pages cannot report departure. A closed handle also means COOP
    // severance, so fail only when neither a carrier nor recovery is available.
    const poll = setInterval(() => this.checkWindow(), 250)
    this.controller.signal.addEventListener('abort', () => clearInterval(poll), { once: true })

    if (options.fallback) {
      // Armed exactly once for the logical connection; observed, never awaited.
      const { fallback } = options
      new Promise<Carrier>((resolve) => resolve(fallback(this.controller.signal))).then(
        (carrier) => {
          this.fallbackPending = false
          if (this.ended) carrier.close()
          else this.install(carrier, 'carrier-fallback')
        },
        () => {
          // Losing standby alone is harmless while the opener/carrier still works.
          this.fallbackPending = false
          this.checkWindow()
          this.checkReturn()
          this.checkAnchor()
          this.checkUnseen()
        },
      )
    }
  }

  private checkWindow(): void {
    // Reading a cross-origin location throws. Once we know the window loaded, only a
    // pending navigation timing still needs that probe (a handshake can arrive first).
    const observing = !this.loaded || this.navigatedAt !== undefined
    if (!this.ended && observing && this.committed) {
      this.loaded = true
      this.settleCommit('window-committed')
    }
    if (this.ended || this.carrier) return
    // Native-anchor creation has no handle until the first authenticated binding.
    if (!this.popup.opened) return
    const reason = this.popup.unusable
    const now = performance.now()
    if (reason === undefined) {
      if (this.unusableAt !== undefined) this.report('handle-recovered', now - this.unusableAt)
      this.unusableAt = undefined
      return
    }
    // Noted while a fallback or a handshake could still recover: REQ-POPUP-LIFE-07 judges a loss
    // by when it began.
    this.unusableAt ??= now
    if (this.fallbackPending || this.acknowledging(now) || this.renavigating(now)) return
    this.report(reason, now - this.unusableAt)
    this.failLost()
  }

  /**
   * A pending handshake may still be acknowledged while the handle reads unusable, as when COOP
   * severs the handle after the popup took its port, or the handle reads closed while the first
   * destination loads. The hold runs the first navigation's grace from the later of the first
   * unusable reading and the handshake's answer, not the 30-second opener deadline.
   */
  private acknowledging(now: number): boolean {
    return (
      this.handshakePending &&
      now - Math.max(this.unusableAt ?? now, this.answeredAt) < RENAVIGATE_MS
    )
  }

  /** WebKit on iOS can read the handle closed for a moment while the first destination loads. */
  private renavigating(now: number): boolean {
    return this.navigatedAt !== undefined && now - (this.unusableAt ?? now) < RENAVIGATE_MS
  }

  /**
   * REQ-POPUP-LIFE-07: the person came back after a direct navigation, the handle still open and
   * nothing committed, with nothing left that could recover: another app has the window.
   */
  private checkReturn(): void {
    if (!this.returned || this.ended || !this.keepsOpener || this.loaded) return
    if (this.handshakePending || this.fallbackPending) return
    const away = this.anchorPending || (this.navigatedAt !== undefined && this.popup.direct)
    if (!away) return
    this.fail('popup-unsupported')
  }

  /**
   * REQ-POPUP-LIFE-07: an anchor's window takes the person to it at once. A navigation that left
   * this page in view 2 s after the activation, with nothing bound or connected and nothing left
   * that could, made none: dropped, or still loading over this page.
   */
  private checkAnchor(): void {
    if (!this.due || this.hidden || this.ended || this.loaded || !this.anchorPending) return
    if (this.handshakePending || this.fallbackPending) return
    // A modified activation opens a background tab, which leaves this page in view by design.
    if (this.popup.aside || this.popup.view.document?.visibilityState !== 'visible') return
    this.fail('popup-unsupported')
  }

  /**
   * REQ-POPUP-LIFE-07: a window takes the person to it at once, hiding this page or taking its
   * focus. One that left this page in view and focused 2 s after its creation, itself still blank
   * and unfocused or hidden, with nothing left that could recover, never reached the
   * person: the browser keeps it where nobody sees it (Rabby on Android).
   */
  private checkUnseen(): void {
    if (!this.due || !this.keepsOpener || this.hidden || this.blurred || this.ended) return
    if (this.loaded || this.carrier || this.handshakePending || this.fallbackPending) return
    if (this.popup.aside || this.popup.view.document?.visibilityState !== 'visible') return
    if (!this.popup.unseen) return
    this.fail('popup-unsupported')
  }

  /**
   * An anchor left to navigate under an activation: without one, the browser blocks its
   * navigation as it did the window, which says nothing of the browser.
   */
  private get activatedAnchor(): boolean {
    return this.popup.anchor !== null && this.popup.refused
  }

  /** An activated anchor, with no window bound from it yet. */
  private get anchorPending(): boolean {
    return this.activatedAnchor && !this.popup.opened
  }

  /**
   * REQ-POPUP-LIFE-07: lost at once, before anything loaded, is a browser that cannot keep it,
   * unless the window reached the person by then, hiding this page or taking its focus: WebKit on
   * iOS reads it closed while a slow first destination loads, its new tab hiding this page.
   */
  private lostCode(): 'popup-unsupported' | 'popup-unavailable' {
    const at = this.unusableAt ?? performance.now()
    return !this.keepsOpener ||
      this.loaded ||
      // A modified activation's window may open behind this page, hiding and focusing nothing.
      this.popup.aside ||
      this.hidden ||
      this.blurred ||
      at - this.popup.createdAt >= LOST_AT_ONCE_MS
      ? 'popup-unavailable'
      : 'popup-unsupported'
  }

  private failLost(viaOperation = false): void {
    // A diagnostics listener may close the connection as it hears why the handle is unusable.
    if (this.ended) return
    this.fail(this.lostCode(), viaOperation)
  }

  /**
   * A navigation found the handle lost: it ends the connection as the window check would. A loss
   * something could still recover fails only the navigation, as unavailable: the window check
   * judges it later.
   */
  private lostAtNavigation(): PopupError {
    const now = performance.now()
    if (this.carrier || this.fallbackPending || this.acknowledging(now) || this.renavigating(now)) {
      // A carrier outlives a lost handle: there is no loss to time.
      if (!this.carrier) this.unusableAt ??= now
      this.report('popup-unavailable')
      return new PopupError('popup-unavailable')
    }
    this.unusableAt ??= now
    const reason = this.popup.unusable
    if (reason !== undefined) this.report(reason, now - this.unusableAt)
    // A diagnostics listener may have closed the connection as it heard why.
    if (this.ended) return new PopupError('connection-closed')
    const code = this.lostCode()
    this.failLost(true)
    return new PopupError(code)
  }

  /**
   * The browser refused to let this page navigate a window whose handle reads open (WebKit's
   * SecurityError "The operation is insecure."): nothing links the window to this page, which may
   * not close it either, and nothing it loads could reach this page. The connection ends as for a
   * lost window.
   */
  private refusedAtNavigation(): PopupError {
    this.report('handle-unnavigable')
    // A diagnostics listener may have closed the connection as it heard why.
    if (this.ended) return new PopupError('connection-closed')
    const code = this.lostCode()
    this.failLost(true)
    return new PopupError(code)
  }

  protected onControl(control: PopupControl): void {
    if (control.type === 'document-departed') this.release()
    else this.fail('control-rejected')
  }

  /**
   * A carrier that cannot cross a document replacement reports its own
   * replacement, prepared by the popup before it navigated; the application
   * installs the authenticated result under the same logical connection.
   */
  protected override install(carrier: Carrier, code?: DiagnosticCode): void {
    if (!this.ended) this.settleCommit('window-committed')
    // A diagnostics listener may close the connection as it hears so: the carrier goes unused.
    if (this.ended) {
      this.discard(carrier)
      return
    }
    super.install(carrier, code)
    // A selected carrier comes from a document that committed and ran: new windows work here.
    if (this.carrier === carrier) {
      this.loaded = true
      // A loss the carrier outlived is over; a later one is timed afresh.
      this.unusableAt = undefined
    }
    if (this.ended || !isNavigationCarrier(carrier)) return
    this.stopReplacement = carrier[onReplacement]((pending) => {
      pending.then(
        (next) => {
          if (this.ended || this.carrier !== carrier) next.close()
          else this.install(next, 'carrier-fallback')
        },
        () => {
          // A failed replacement leaves the previous carrier in place; the
          // destination reports the failure through its own readiness.
        },
      )
    })
  }

  protected override dropCarrier(): void {
    this.stopReplacement?.()
    this.stopReplacement = null
    super.dropCarrier()
  }

  async navigate(url: string, fragment?: URLSearchParams): Promise<void> {
    if (this.ended) throw new PopupError('connection-closed')
    const target = destination(url, fragment, this.report)
    if (this.carrier) {
      const control: Navigate = { type: 'navigate', url: target }
      this.transmit(control)
      this.report('control-connected')
      return
    }
    if (this.popup.direct) {
      // A recovery or a commit since the last poll counts before this navigation.
      this.checkWindow()
      if (this.ended) throw new PopupError('connection-closed')
      const blank = this.popup.blank
      if (!this.popup.replace(target)) throw this.refusedAtNavigation()
      if (blank) this.navigatedAt = performance.now()
      this.report('control-direct')
      return
    }
    // Native-anchor binding pending: the activation's own navigation proceeds, here.
    if (!this.popup.opened) {
      this.popup.pointAnchor(target)
      return
    }
    throw this.lostAtNavigation()
  }

  async navigateAway(url: string, fragment?: URLSearchParams): Promise<void> {
    if (this.ended) throw new PopupError('connection-closed')
    const target = destination(url, fragment, this.report)
    if (!this.popup.opened) {
      this.popup.pointAnchor(target)
      return
    }
    if (!this.popup.direct) throw this.lostAtNavigation()
    this.checkWindow()
    if (this.ended) throw new PopupError('connection-closed')
    // Retire the carrier; the window listener stays armed for the next
    // participating document.
    this.dropCarrier()
    const blank = this.popup.blank
    if (!this.popup.replace(target)) throw this.refusedAtNavigation()
    if (blank) this.navigatedAt = performance.now()
    this.report('control-direct')
  }

  async close(): Promise<void> {
    if (this.ended) return
    if (this.popup.direct) {
      this.popup.closeHandle()
    } else if (this.carrier) {
      try {
        this.carrier.send({ type: 'close-popup' })
        if (this.carrier instanceof PortCarrier) closeOnDeparture(this.carrier.detach().port)
      } catch {
        // A dead carrier cannot carry the control; local release still runs.
      }
    }
    // A blocked anchor's activation still dispatching would open the popup at its placeholder.
    const pending = this.popup.anchor
    if (pending && pending.event.eventPhase !== Event.NONE) pending.event.preventDefault()
    this.release()
  }

  protected override release(): void {
    if (this.ended) return
    this.settleCommit(this.committed ? 'window-committed' : 'window-uncommitted')
    this.stopListening()
    super.release()
  }

  protected override fail(code: PopupErrorCode, viaOperation = false): void {
    if (this.ended) return
    this.settleCommit(this.committed ? 'window-committed' : 'window-uncommitted')
    this.stopListening()
    super.fail(code, viaOperation)
  }

  /** The popup left its initial `about:blank` and still answers to the handle. */
  private get committed(): boolean {
    return this.popup.direct && !this.popup.blank
  }

  /**
   * Reports, once, how long the first destination took to commit, or that the connection ended
   * before any commit was seen. A destination that severs the handle as it commits (COOP) is
   * never seen committing.
   */
  private settleCommit(code: 'window-committed' | 'window-uncommitted'): void {
    const at = this.navigatedAt
    if (at === undefined) return
    // Settled before the report: a listener that closes the connection then settles nothing again.
    this.navigatedAt = undefined
    this.report(code, performance.now() - at)
  }
}

class PopupEndpoint<Out extends Message, In extends Message> extends Endpoint<Out, In> {
  /**
   * Set once this document accepts a control or starts leaving; it then
   * takes no further control, and its own navigation throws `popup-unavailable`.
   */
  private leaving = false
  /** A port on its way to the worker; closure before the transfer must still report departure. */
  private handoff: MessagePort | null = null
  /** Its hash holds the captured fragment until this endpoint ends. */
  private readonly isolationFallback: URL | null

  constructor(
    private readonly popup: CurrentWindow,
    options: AcceptOptions,
  ) {
    const allowedOrigins = requireOrigins(
      options.allowedApplicationOrigins,
      'allowedApplicationOrigins',
    )
    super(
      createReporter(options.onDiagnostic),
      allowedOrigins,
      false,
      requireConnectionId(options.connectionId),
    )
    this.isolationFallback =
      options.isolationFallbackUrl === undefined
        ? null
        : resolveIsolationFallback(
            options.isolationFallbackUrl,
            popup.view.location,
            // Only a non-isolated document leaves for the fallback; it never installs here.
            popup.isolated ? '' : popup.fragment,
          )
    // The endpoint takes the snapshot and drops it on ending; a hop reads it before releasing.
    popup.fragment = ''
    this.controller.signal.addEventListener(
      'abort',
      () => {
        if (this.isolationFallback) this.isolationFallback.hash = ''
      },
      { once: true },
    )
    const onPageHide = () => {
      // A port on its way to the worker still reports departure: closed before the worker took it.
      if (this.handoff || !(this.ended || this.leaving)) this.depart()
    }
    // WebKit otherwise skips pagehide when closing a window. This listener never
    // prompts or reports departure; a beforeunload can still be cancelled.
    const beforeUnload = () => {}
    popup.view.addEventListener('beforeunload', beforeUnload, { signal: this.controller.signal })
    popup.view.addEventListener('pagehide', onPageHide, { signal: this.controller.signal })
    void this.select(allowedOrigins, options.fallback, options.claim !== false)
  }

  /**
   * Selects this document's one carrier: a preserved port (unless `claim` is false), then the
   * opener handshake, then the fallback constructor. Runs after construction returns, so handlers
   * the caller registers synchronously precede the first delivery.
   */
  private async select(
    allowedOrigins: OriginAllowlist,
    fallback: CarrierConstructor | undefined,
    claim: boolean,
  ): Promise<void> {
    try {
      // A preserved port can only be held by an already active worker.
      if (claim) {
        const workers = (await this.popup.registrations()).flatMap((r) => r.active ?? [])
        if (workers.length > 0) {
          const port = await this.claimFrom(workers)
          if (this.ended) return port ? this.discard(port) : undefined
          if (port) return this.admit(port, 'carrier-restored')
          this.report('claim-empty')
        }
      }
      const opener = this.popup.opener
      if (opener) {
        const port = await requestApplicationPort({
          view: this.popup.view,
          opener,
          allowedOrigins,
          connectionId: this.connectionId,
          signal: this.controller.signal,
        })
        if (this.ended) return port ? this.discard(port) : undefined
        if (port) return this.admit(port, 'carrier-message-port')
        this.report('opener-timeout')
      }
      if (!fallback) return this.fail('fallback-unavailable', true)
      if (this.isolationFallback && !this.popup.isolated) {
        if (this.ended) return
        // Nothing exists to preserve yet, so the hop precedes the carrier:
        // the destination establishes the only one from the same still-
        // unused round, and no connection is spent on this document.
        if (sameDocument(this.isolationFallback, this.popup.view.location)) {
          return this.fail('isolation-unavailable', true)
        }
        this.report('isolation-fallback')
        const { href } = this.isolationFallback
        this.release()
        this.popup.replace(href)
        return
      }
      const carrier = await fallback(this.controller.signal)
      if (this.ended) return this.discard(carrier)
      return this.install(carrier, 'carrier-fallback')
    } catch (error) {
      if (this.ended) return
      this.fail(error instanceof PopupError ? error.code : 'fallback-failed', true)
    }
  }

  /**
   * Asks every worker at once; at most one holds this connection's port. A
   * malformed answer fails the claim, and any port another worker returned
   * then reports departure rather than leak.
   */
  private async claimFrom(workers: ServiceWorker[]): Promise<PortCarrier | null> {
    const answers = await Promise.allSettled(
      workers.map((w) => new PortKeeper(w).claim(this.connectionId)),
    )
    const claimed = answers.flatMap((a) => (a.status === 'fulfilled' && a.value ? [a.value] : []))
    if (answers.some((a) => a.status === 'rejected')) {
      for (const { port } of claimed) depart(port)
      throw new PopupError('claim-failed')
    }
    const [first, ...extra] = claimed
    for (const { port } of extra) port.close()
    return first ? new PortCarrier(first.port, first.peerOrigin, first.backlog) : null
  }

  /**
   * Installs an authenticated port, unless this document must be isolated
   * and is not: then the port, still unstarted so every value the
   * application already sent stays queued inside it, is kept through the
   * worker and the document replaces itself with the isolation fallback,
   * where the port continues. `ready` stays pending here; the replacement
   * becomes ready instead.
   */
  private async admit(
    carrier: PortCarrier,
    code: 'carrier-restored' | 'carrier-message-port',
  ): Promise<void> {
    const { location } = this.popup.view
    if (!this.isolationFallback || this.popup.isolated) return this.install(carrier, code)
    if (!this.checkPeer(carrier)) return
    this.report(code)
    if (sameDocument(this.isolationFallback, location)) {
      // Already the isolation fallback and still not isolated: the host's
      // policy is not taking effect. Never loop, and end the application's
      // side too, which would otherwise keep waiting on this carrier.
      this.discard(carrier)
      return this.fail('isolation-unavailable', true)
    }
    this.leaving = true
    this.report('isolation-fallback')
    this.carrier = carrier // retired by release(), never started for delivery
    try {
      await this.leaveFor(this.isolationFallback.href, true)
    } catch {
      // already failed through `ready`
    }
  }

  protected onControl(control: PopupControl): void {
    if (control.type === 'document-departed') {
      this.fail('control-rejected')
      return
    }
    if (this.leaving) return
    this.leaving = true
    if (control.type === 'close-popup') {
      this.closePopup()
    } else if (sameDocument(new URL(control.url), this.popup.view.location)) {
      // A fragment navigation keeps this document, so no destination would take the port.
      if (this.carrier) this.discard(this.carrier)
      this.fail('control-rejected')
    } else {
      void this.replaceDocument(control.url, false).catch(() => {})
    }
  }

  async navigate(url: string, fragment?: URLSearchParams): Promise<void> {
    if (this.ended) throw new PopupError('connection-closed')
    const target = destination(url, fragment, this.report)
    if (sameDocument(new URL(url), this.popup.view.location)) {
      // A fragment navigation keeps this document; there is nothing to preserve.
      throw new TypeError('navigation requires a different document')
    }
    if (this.leaving) throw new PopupError('popup-unavailable')
    this.leaving = true
    // Acts locally: the destination and its fragment reach no control,
    // diagnostic, or signal.
    await this.replaceDocument(target, true)
  }

  async navigateAway(url: string, fragment?: URLSearchParams): Promise<void> {
    if (this.ended) throw new PopupError('connection-closed')
    const target = destination(url, fragment, this.report)
    if (this.leaving) throw new PopupError('popup-unavailable')
    this.leaving = true
    this.release()
    this.popup.replace(target)
  }

  async close(): Promise<void> {
    if (this.ended) return
    this.closePopup()
  }

  /**
   * Replaces this document. A same-origin target keeps the port through the
   * worker first; a cross-origin target cannot, so the endpoint releases and
   * the destination authenticates a fresh carrier through its opener or
   * fallback constructor. Failure is reported through the invoking operation
   * when there is one, otherwise as undeliverable.
   */
  private async replaceDocument(url: string, viaOperation: boolean): Promise<void> {
    const carrier = this.carrier
    if (
      new URL(url).origin !== this.popup.view.location.origin &&
      !(carrier && isNavigationCarrier(carrier))
    ) {
      // Nothing crosses an origin: the destination authenticates afresh.
      this.release()
      this.popup.replace(url)
      return
    }
    await this.leaveFor(url, viaOperation)
  }

  /**
   * Leaves this document for `url` with continuity: a port is kept through
   * the worker; a navigation carrier prepares its replacement first and is
   * then retired; any other carrier cannot continue. Failure is reported
   * through the invoking operation when there is one and rethrown.
   */
  private async leaveFor(url: string, viaOperation: boolean): Promise<void> {
    const carrier = this.carrier
    if (carrier instanceof PortCarrier) {
      const peerOrigin = carrier.peerOrigin
      const { port, backlog } = carrier.detach()
      this.dropCarrier()
      await this.keepThrough(port, backlog, peerOrigin, url, viaOperation)
      this.release() // the port is the worker's now; this endpoint is done
      this.popup.replace(url)
      return
    }
    if (!carrier || !isNavigationCarrier(carrier)) {
      this.fail('continuity-unsupported', viaOperation)
      throw new PopupError('continuity-unsupported')
    }
    let target: string
    try {
      target = await carrier[prepareNavigation](url)
    } catch {
      this.fail('continuity-unsupported', viaOperation)
      throw new PopupError('continuity-unsupported')
    }
    if (this.ended) throw new PopupError('connection-closed')
    // Release before leaving; nothing the application sends from here on
    // reaches a document until the destination authenticates its successor.
    this.release()
    this.popup.replace(target)
  }

  /**
   * Hands one port to the worker for the next same-origin document at `url`.
   * Fails the endpoint and throws when no worker is active, the keep is
   * refused, or the connection ended meanwhile.
   */
  private async keepThrough(
    port: MessagePort,
    backlog: unknown[],
    peerOrigin: string,
    url: string,
    viaOperation: boolean,
  ): Promise<void> {
    const failed: (code: PopupErrorCode) => never = (code) => {
      // Before the worker takes the port, end the application's side here; the worker then
      // ends it only on a duplicate keep, and an expired port closes silently.
      this.handoff = null
      depart(port) // a no-op once transferred
      this.fail(code, viaOperation)
      throw new PopupError(code)
    }
    this.handoff = port
    // The registration that will control the destination is the one its
    // document claims from, whichever one controls this document. The host
    // may still be registering it here, so wait briefly for it to activate.
    const registration = await activeRegistration(
      async () => (await this.popup.registrations(url))[0],
      this.controller.signal,
    )
    const worker = registration?.active ?? null
    if (this.ended) failed('connection-closed')
    if (!worker) failed('continuity-unsupported')
    const startedAt = performance.now()
    try {
      // The transfer happens in this call, taking the backlog as it stands.
      const kept = new PortKeeper(worker).keep(
        this.connectionId,
        port,
        peerOrigin,
        backlog,
        this.controller.signal,
      )
      this.handoff = null
      await kept
    } catch {
      if (this.ended) throw new PopupError('connection-closed')
      failed('keep-failed')
    }
    if (this.ended) throw new PopupError('connection-closed')
    this.report('keep-acknowledged', performance.now() - startedAt)
  }

  /**
   * Closes a carrier the application may already hold, reporting departure
   * first: a closed carrier alone tells it nothing. Best-effort, and never a
   * reporting failure.
   */
  protected override discard(carrier: Carrier): void {
    try {
      carrier.send(DEPARTED)
    } catch {
      // No acknowledgement or retry can outlive this document reliably.
    }
    carrier.close()
  }

  /** Ends this endpoint, telling the application its document departed. */
  private depart(): void {
    if (this.carrier) this.discard(this.carrier)
    if (this.handoff) depart(this.handoff)
    this.handoff = null
    this.release()
  }

  private closePopup(): void {
    this.depart()
    this.popup.view.close()
  }
}

export const PopupConnection = {
  connect<Out extends Message, In extends Message = Out>(
    popupWindow: PopupWindow,
    options: ConnectOptions,
  ): PopupConnection<Out, In> {
    if (!(popupWindow instanceof OpenedWindow)) {
      throw new TypeError('connect requires the PopupWindow returned by PopupWindow.open')
    }
    return new ApplicationEndpoint<Out, In>(popupWindow, options)
  },

  /**
   * Constructs the popup endpoint synchronously so handlers registered before
   * the caller yields precede every delivery; `ready` settles once a carrier
   * is selected.
   */
  accept<Out extends Message, In extends Message = Out>(
    popupWindow: PopupWindow,
    options: AcceptOptions,
  ): PopupConnection<Out, In> {
    if (!(popupWindow instanceof CurrentWindow)) {
      throw new TypeError('accept requires the PopupWindow returned by PopupWindow.current')
    }
    return new PopupEndpoint<Out, In>(popupWindow, options)
  },
}
