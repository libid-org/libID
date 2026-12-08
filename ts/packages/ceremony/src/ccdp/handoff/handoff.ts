// Ceremony handoff (ceremony-handoff.md): in an embedded browser, `new` hands the ceremony to the
// system browser; the link opens an application page whose client runs it there. The result comes
// back through storage the application supplies. This is the mechanism: it hands each side's views
// to the application's renderer, or libID's dialog, and guards the person's committing taps itself.

import type { LedgerId } from '@libid/ledger'
import { type Message, type PopupConnection, type PopupDiagnostic, PopupWindow } from '@libid/popup'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { CeremonyError, errorMessage } from '../../errors.js'
import { type CeremonyEvent, EventFeed, now, type StageEvent } from '../../events.js'
import { deriveAuthorizationDigest } from '../../platforms/authorization.js'
import {
  assembleResult,
  type IdentityResult,
  type PlatformId,
  type SupportedCeremonyVersion,
} from '../../platforms/index.js'
import { b64urlDecode, b64urlEncode, hasExactKeys } from '../../primitives.js'
import type { Ceremony } from '../client/ceremony.js'
import { IdentityProof } from '../index.js'
import { isCeremonyId } from '../navigation.js'
import { type CeremonyStage, messages } from '../uiMessages.js'
import { dialogSurface } from './dialog.js'
import {
  exportPublicKey,
  type HandoffId,
  type HandoffKey,
  type HandoffRequest,
  handoffId,
  importPublicKey,
  isSecret,
  MAX_REQUEST_CHARS,
  newReplyKeys,
  newSecret,
  open,
  openWith,
  requestRecord,
  resultRecord,
  seal,
  sealTo,
  storeKey,
} from './records.js'

/**
 * Storage both browsers reach. It sees keys and ciphertext only: each value is a sealed record of
 * at most 262144 characters.
 */
export interface HandoffStore {
  /** Stores `value` under `key` once: a key that already holds a value MUST reject. */
  put(key: HandoffKey, value: string): Promise<void>
  /** The value under `key`, or null when absent or discarded. */
  get(key: HandoffKey): Promise<string | null>
}

/** How the client hands ceremonies off from embedded browsers. */
export interface HandoffOptions {
  store: HandoffStore
  /** The ledger whose notary a handed-off ceremony uses in the system browser. */
  ledger: LedgerId
  /**
   * The operation, in words the person can check, such as "Link wallet 0xab…cd to your account",
   * read from its bytes. The system browser shows it before the person continues; throw for an
   * operation the application does not know, and the ceremony does not run.
   */
  describe(operationDomain: Uint8Array, transactionData: Uint8Array): string
  /**
   * The page the link opens, which creates this client as it loads and does not redirect first,
   * on an origin the OAuth Bridge admits as an application origin. Defaults to the requesting
   * page, whose origin is recommended.
   */
  page?: string
  /**
   * Draws the page's handoff: each view in place of the one before, then null once it closes;
   * libID's dialog when absent. A page shows one handoff at a time. A `render` that draws a view
   * later than it returns returns a promise that settles once the view is drawn; any other value
   * means it is drawn. Each call replaces the one before, even one still drawing: nothing draws
   * after a later view, or after null.
   */
  render?: (view: HandoffView | null) => unknown
  /**
   * The system browser's run, as the requesting page observes its own: each ceremony event, as
   * `onEvent` gives them, and each diagnostic of its popup connection, as `connect`'s
   * `onDiagnostic`. For telemetry; a listener that throws changes nothing.
   */
  onEvent?: (event: CeremonyEvent) => void
  onDiagnostic?: (diagnostic: PopupDiagnostic) => void
  /**
   * False when the application confirms a handed-off account itself: it shows the result's
   * account and acts on it only on the person's own deliberate step, such as a transaction they
   * sign. The client then delivers the result without asking (REQ-HANDOFF-07). Defaults to true.
   */
  confirm?: boolean
  /**
   * REQ-HANDOFF-05: how this page's embedding opens `url` in the system browser, as a function the
   * person's Open calls, or undefined where the application knows none, as in a browser that is
   * not embedded; the link view then offers only the link. Give one only where it was seen to
   * reach the system browser: elsewhere it may load the link inside the embedding, in a tab with no
   * way back. A link that stays there anyway starts again on its requesting page, which copies.
   * One that throws gives none.
   */
  systemBrowser?: (url: string) => (() => void) | undefined
}

/** Where one handoff's views appear: each in place of the one before, until `close`. */
export interface HandoffSurface {
  show(view: HandoffView): unknown
  close(): void
}

/** Why a Handoff Link can't run: malformed, discarded, already answered, or not one this page runs. */
export type UnusableReason =
  | 'invalid'
  | 'expired'
  | 'used'
  | 'unsupported'
  | 'undescribed'
  // REQ-HANDOFF-05: opened inside the embedding whose page requested it.
  | 'requester'

/**
 * What a handoff shows. Every view's `close` dismisses the handoff, as Escape should. A view's
 * functions do nothing once another view replaces it. `start` and `accept` take the person's
 * activation event and ignore one that is synthetic or comes within half a second of its view
 * being drawn or the window appearing; a renderer focuses neither's control as its view appears.
 */
export type HandoffView =
  // In the embedded browser, while `proveUserIdentity()` runs: `close` rejects it as `closed`, as
  // aborting its signal does.
  | { kind: 'preparing'; platform: PlatformId; close(): void }
  /**
   * The link to copy; `open` where the embedding can open the system browser (REQ-HANDOFF-05),
   * and only during the person's activation. `stayed` once the link loaded inside this embedding
   * instead, by `open` or pasted there, which then offers only the link.
   */
  | {
      kind: 'link'
      platform: PlatformId
      url: string
      open?: () => void
      stayed?: true
      close(): void
    }
  /** REQ-HANDOFF-07: `account` must show; `reject` rejects the run. */
  | {
      kind: 'confirm'
      platform: PlatformId
      account: string
      accept(event: Event): void
      reject(): void
      close(): void
    }
  // In the system browser, from the link: `close` also ends a run in progress.
  | { kind: 'loading'; close(): void }
  /**
   * REQ-HANDOFF-10: `description` must show, with a warning to continue only from a handoff the
   * person started. `failure` says why the last run ended. `start` opens the ceremony popup; from a
   * native click on an anchor without `rel=noopener`, a blocked one still opens through it.
   */
  | {
      kind: 'ready'
      platform: PlatformId
      description: string
      failure?: string
      start(event: Event): void
      close(): void
    }
  /**
   * `stage` once the run reports one; `cancel` ends the run, back to `ready`, or where the engine
   * says the browser is embedded, to the link first (`embedded` with `tryHere`).
   */
  | {
      kind: 'running'
      platform: PlatformId
      description: string
      stage?: CeremonyStage
      cancel(): void
      close(): void
    }
  | { kind: 'sending'; platform: PlatformId; description: string; close(): void }
  | { kind: 'done'; declined: boolean; close(): void }
  /** `restart` reopens the requesting page here, for a `requester` link (REQ-HANDOFF-05). */
  | { kind: 'unusable'; reason: UnusableReason; restart?: () => void; close(): void }
  /** The store did not answer a read, or a write when `sending`. */
  | { kind: 'unreachable'; sending: boolean; retry(): void; close(): void }
  /**
   * REQ-HANDOFF-09: the link, on a framed page; where the engine says the browser is embedded,
   * first (save on a page Open just loaded) and again after any failed run; on a page Open just
   * loaded, or elsewhere one whose run found popups failing, that cannot start again from the
   * requesting page (else `unusable` with `requester`); and on one whose store did not answer its
   * read where it is framed or embedded.
   * `tryHere` where the engine says the browser is embedded (`PopupWindow.embedded`), recorded or
   * not, save on a framed page, one whose store did not answer, or one Open just loaded there: it
   * shows `ready` anyway, with a failed run's failure.
   */
  | { kind: 'embedded'; framed: boolean; url: string; tryHere?: () => void; close(): void }

/** The validated, version-selected inputs `CCDPClient.new` takes. */
export interface Selection<P extends PlatformId> {
  platformId: P
  version: SupportedCeremonyVersion<P>
  operationDomain: Uint8Array
  transactionData: Uint8Array
}

/** What the client lends the handoff: its options, validation, configuration and runs. */
export interface HandoffClient {
  options: HandoffOptions
  select<P extends PlatformId>(
    platformId: P,
    operationDomain: Uint8Array,
    transactionData: Uint8Array,
    version?: SupportedCeremonyVersion<P>,
  ): Selection<P>
  clientId(platformId: PlatformId): string
  connect(
    popup: PopupWindow,
    options?: { onDiagnostic?: (diagnostic: PopupDiagnostic) => void },
  ): PopupConnection<Message>
  run<P extends PlatformId>(conn: PopupConnection<Message>, selection: Selection<P>): Ceremony<P>
}

/** A Handoff Link taken from this document's address. */
export interface Link {
  id: HandoffId
  secret: Uint8Array
  url: string
}

const EVENT = 'handoff'
const text = messages.handoff
/** REQ-HANDOFF-06: at most one read of each record per interval while the page is visible. */
const READ_INTERVAL_MS = 2_000
/** A pending handoff outlives a reload for as long as stores keep records. */
const PENDING_MS = 3_600_000
/** REQ-HANDOFF-06: each pending handoff under its own key, so tabs never rewrite one another's. */
const PENDING_PREFIX = 'libid-handoff:'
/** Set once an Open loaded a link inside this embedding (REQ-HANDOFF-05). */
const OPEN_STAYS = 'libid-handoff-open-stays'
/**
 * How soon after the person taps Open its link loading in this storage counts as Open staying
 * here; one that loads later was pasted, as after an Open that worked.
 * ponytail: a page that takes longer to load over a slow network flags nothing, and Open stays.
 */
const OPEN_STAYS_MS = 30_000
/**
 * A pending handoff whose link loaded inside this embedding, until its hour ends: a key of its own,
 * so marking it never rewrites, or restores, the entry its requester clears.
 */
const STAYED_PREFIX = 'libid-handoff-stayed:'
const FEATURES = 'width=480,height=720'
/** REQ-HANDOFF-07, -10: how long a committing activation is ignored after its view or window shows. */
// ponytail: fixed delay, about a double click's interval.
const ARM_MS = 500
/** Fired trusted only by the person's input; others, as `abort`, are trusted when scripts cause them. */
const ACTIVATIONS = new Set(['click', 'keydown', 'keyup'])

export function handoffOptions(value: unknown): HandoffOptions {
  if (
    !hasExactKeys(
      value,
      ['store', 'ledger', 'describe'],
      ['page', 'render', 'onEvent', 'onDiagnostic', 'confirm', 'systemBrowser'],
    ) ||
    typeof (value.store as HandoffStore | null)?.put !== 'function' ||
    typeof (value.store as HandoffStore | null)?.get !== 'function' ||
    typeof (value.ledger as LedgerId | null)?.notaryAddress !== 'function' ||
    typeof value.describe !== 'function' ||
    (value.page !== undefined && (typeof value.page !== 'string' || !handoffPage(value.page))) ||
    (['render', 'onEvent', 'onDiagnostic', 'systemBrowser'] as const).some(
      (key) => value[key] !== undefined && typeof value[key] !== 'function',
    ) ||
    (value.confirm !== undefined && typeof value.confirm !== 'boolean')
  )
    throw new TypeError('Invalid handoff options')
  return value as unknown as HandoffOptions
}

/** An absolute HTTPS page (HTTP only on loopback) without a fragment or credentials, or null. */
function handoffPage(page: string): URL | null {
  let url: URL
  try {
    url = new URL(page)
  } catch {
    return null
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  // A bare `#` leaves `hash` empty but stays in `href`.
  return !url.href.includes('#') &&
    url.username === '' &&
    url.password === '' &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
    ? url
    : null
}

/**
 * A document's taken link, its newest handoff client and when that one's creation started, how
 * many creations have started and which are still running, and how to dismiss the link shown.
 */
interface Links {
  taken: Link | 'invalid' | null
  receiver?: HandoffClient
  receiverOrder: number
  started: number
  running: Set<number>
  dismiss?: () => void
}
const documents = new WeakMap<object, Links>()
type Records = {
  store: HandoffStore
  request: Promise<string | null>
}
/** A link's Request read, from the store of the client created last for it. */
const records = new WeakMap<Link, Records>()

/** A link's Request, read at once; settled even when nobody reads it. */
function readRecords(store: HandoffStore, id: HandoffId): Records {
  const request = new Promise<string | null>((resolve) =>
    resolve(store.get(storeKey(id, 'request'))),
  )
  request.catch(() => {})
  return { store, request }
}

/**
 * REQ-HANDOFF-08: as a handoff client's creation starts, take and clear a fragment that names a
 * handoff ('invalid' when malformed, as a truncated copy), and from then on those a fragment
 * navigation brings, as when the link opens in a tab already showing its page. Call the returned
 * function once creation ends, with the client or without one when it failed.
 */
export function takeLinks(store?: HandoffStore): (client: HandoffClient | undefined) => void {
  const key = globalThis.document ?? globalThis
  let links = documents.get(key)
  if (!links) {
    const fresh: Links = { taken: null, receiverOrder: 0, started: 0, running: new Set() }
    // A fragment navigation fires popstate before hashchange: the link leaves the address before
    // listeners added after this one see it.
    // Capturing: at the window, capturing listeners run first, even ones added later.
    for (const type of ['popstate', 'hashchange'])
      globalThis.addEventListener?.(
        type,
        (event: Event) => {
          // hashchange carries the link in newURL even once popstate took it: hide it from listeners
          // added after this one, whether or not taking it succeeds.
          const to = (event as Partial<HashChangeEvent>).newURL
          if (to && new URLSearchParams(new URL(to).hash.slice(1)).get('handoff'))
            event.stopImmediatePropagation()
          try {
            take(fresh)
          } catch {
            // A refused address change leaves the link there for the next client to take.
          }
          show(fresh)
        },
        { capture: true },
      )
    documents.set(key, fresh)
    links = fresh
  }
  const state = links
  // Taken first: a refused address change counts no creation.
  take(state)
  // Read while the client is created, which fetches its own configuration first; each creation
  // reads afresh, so one after a failed creation sees a Request that expired meanwhile.
  const { taken } = state
  if (store && taken && taken !== 'invalid') records.set(taken, readRecords(store, taken.id))
  const order = ++state.started
  state.running.add(order)
  return (client) => {
    state.running.delete(order)
    const before = { receiver: state.receiver, receiverOrder: state.receiverOrder }
    // Newest by when creation started: an older client that finishes later replaces nothing.
    if (client && order > state.receiverOrder) {
      state.receiver = client
      state.receiverOrder = order
    }
    try {
      show(state)
    } catch (error) {
      // Its creation fails, so the client before stays the receiver.
      Object.assign(state, before)
      throw error
    }
  }
}

function take(links: Links) {
  const place = globalThis.location as Location | undefined
  const params = new URLSearchParams(place?.hash.slice(1))
  if (!place || !params.get('handoff')) return
  const href = place.href
  const cleared = new URL(href)
  cleared.hash = ''
  history.replaceState(history.state, '', cleared.href)
  links.taken = parseLink(params, href) ?? 'invalid'
}

/**
 * The newest client shows the link once none started after it is still being created, else the
 * link waits; it
 * replaces the one shown before, ending its run.
 */
function show(links: Links) {
  const { taken, receiver } = links
  // Only a client that started later could take its place.
  if (!taken || !receiver || Math.max(0, ...links.running) > links.receiverOrder) return
  links.taken = null
  // A run waits on screen only in a browser told embedded, or where popups failed when it started,
  // unframed (REQ-HANDOFF-09), so it is left be, whatever the record says since: as a wallet page given its own run's link,
  // whose Result only it opens.
  if (onScreen.has(globalThis.document ?? globalThis) && !links.dismiss) {
    // REQ-HANDOFF-05: the wallet loaded the run's link into this page: the run's next read says so.
    if (taken !== 'invalid' && isPending(taken.id)) markStayed(taken.id)
    return
  }
  // A closed view leaves nothing behind: its link and Request go with the handle. A renderer may
  // close it while it shows the first view, before the handle returns, which is then not kept.
  let open = true
  const handle: { dismiss?: () => void } = {}
  try {
    links.dismiss?.()
    handle.dismiss = receiveHandoff(receiver, taken, () => {
      open = false
      if (links.dismiss === handle.dismiss) links.dismiss = undefined
    })
  } catch (error) {
    // As a failed creation does: a renderer that could not close the handoff before, or start
    // this one, leaves the link to the next client.
    links.taken = taken
    throw error
  }
  if (open) links.dismiss = handle.dismiss
}

/**
 * A handoff's surface. Its views' functions go stale once replaced; `deliberate` admits only the
 * person's own activation, not one too soon after its view or the window appears, as when a window
 * over this one closes between the clicks of a double click.
 */
function present(options: HandoffOptions) {
  const page = globalThis.document as Document | undefined
  const key = page ?? globalThis
  // A page shows one handoff: a new one ends the one before, as its Close does, and replaces it at
  // once, before that one's run settles.
  onScreen.get(key)?.()
  const { render } = options
  const surface = render ? { show: render, close: () => render(null) } : dialogSurface()
  let current: HandoffView | undefined
  let closed = false
  let armed = 0
  // A view the surface has yet to draw admits no activation.
  let drawing = false
  const arm = () => {
    armed = performance.now() + ARM_MS
  }
  globalThis.addEventListener?.('focus', arm)
  // A page that turns visible may not take focus, as on iOS.
  page?.addEventListener?.('visibilitychange', arm)
  const presenter = {
    show(view: HandoffView) {
      // A closed handoff shows nothing more, as a run that ends after the person left.
      if (closed) return
      current = view
      const live = Object.entries(view).map(([key, value]) => [
        key,
        typeof value === 'function'
          ? (...args: unknown[]) => {
              if (current === view) return value(...args)
              // A replaced control still on screen does nothing, its default action included: an
              // anchor that opened the popup would navigate it.
              const event = args[0] as Partial<Event> | null | undefined
              event?.preventDefault?.()
            }
          : value,
      ])
      // Nothing passes while it draws, as an activation the renderer replays from an earlier view.
      drawing = true
      let drawn: unknown
      try {
        drawn = surface.show(Object.freeze(Object.fromEntries(live)) as HandoffView)
      } catch (error) {
        // A renderer that fails to draw ends the handoff, as Close does; the error stays its own.
        view.close()
        throw error
      }
      // Counted from when it is drawn, however late: as `show` returns, or as its promise, of any
      // realm, settles.
      arm()
      drawing = typeof (drawn as PromiseLike<unknown> | null)?.then === 'function'
      const done = () => {
        if (current !== view) return
        drawing = false
        arm()
      }
      if (drawing)
        Promise.resolve(drawn).then(done, (error: unknown) => {
          // As a `show` that throws: the view never drew.
          if (current === view) view.close()
          globalThis.reportError?.(error)
        })
    },
    close() {
      if (closed) return
      closed = true
      current = undefined
      if (onScreen.get(key) === replaced) onScreen.delete(key)
      globalThis.removeEventListener?.('focus', arm)
      page?.removeEventListener?.('visibilitychange', arm)
      surface.close()
    },
    // By when the activation happened, not when a busy page gets to it; only in this window, whose
    // clock and focus the pause follows.
    deliberate: (event: Event) =>
      event.isTrusted &&
      ACTIVATIONS.has(event.type) &&
      ((event as UIEvent).view ?? globalThis) === globalThis &&
      !drawing &&
      event.timeStamp >= armed,
  }
  const replaced = () => {
    current?.close()
    presenter.close()
  }
  onScreen.set(key, replaced)
  return presenter
}
/** Ends the handoff a document shows. */
const onScreen = new WeakMap<object, () => void>()

/** Exactly `handoff` and `secret`, once each. */
function parseLink(params: URLSearchParams, url: string): Link | null {
  const id = params.get('handoff') ?? ''
  const secret = b64urlDecode(params.get('secret') ?? '')
  return [...params.keys()].length === 2 && isCeremonyId(id) && isSecret(secret)
    ? { id, secret, url }
    : null
}

/**
 * The Requesting Document's run (REQ-HANDOFF-04 to 07): store the Request, show the link, read
 * the Result. A pending handoff for the same inputs resumes after a reload.
 */
export function requestingCeremony<P extends PlatformId>(
  client: HandoffClient,
  inputs: Selection<P>,
): Ceremony<P> {
  // `new` snapshots its inputs; the run reads them later.
  const selection = {
    ...inputs,
    // Copies: a Buffer's `slice` is a view of the caller's bytes.
    operationDomain: new Uint8Array(inputs.operationDomain),
    transactionData: new Uint8Array(inputs.transactionData),
  }
  const page = handoffPage(client.options.page ?? location.href.replace(/#.*$/, ''))
  if (!page) throw new TypeError('Invalid handoff page')
  const fingerprint = fingerprintOf(selection)
  // This document's locks, read as `new` runs, as the rest of its inputs are.
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  const feed = new EventFeed()
  let started = false
  return Object.freeze({
    // The link commits to a reply key the run generates; its view shows it.
    launchUrl: page.href,
    onEvent: (listener: (event: CeremonyEvent) => void) => feed.onEvent(listener),
    onStage: (listener: (event: StageEvent) => void) => feed.onStage(listener),
    proveUserIdentity(signal?: AbortSignal) {
      if (signal !== undefined && !(signal instanceof AbortSignal))
        return Promise.reject(new TypeError('Invalid signal'))
      if (started) return Promise.reject(new Error('Ceremony is one-shot'))
      started = true
      // An aborted signal starts nothing: the run only ends, as `closed`.
      if (!signal?.aborted)
        feed.emit({ event: EVENT, phase: 'started', timestamp: now(), status: 'active' })
      return request(client, selection, page, fingerprint, locks, signal).then(
        (result) => {
          feed.emit(
            result.status === 'denied'
              ? { status: 'denied', timestamp: now() }
              : { event: 'prover', phase: 'finished', timestamp: now(), status: 'completed' },
          )
          return result
        },
        (cause: unknown) => {
          // Whatever failed, the application's renderer included, ends as this handoff's failure.
          const error =
            cause instanceof CeremonyError
              ? cause
              : new CeremonyError(EVENT, errorMessage(cause), { cause })
          feed.emit({
            status: error.status,
            event: EVENT,
            message: error.message,
            timestamp: now(),
          })
          throw error
        },
      )
    },
  } satisfies Ceremony<P>)
}

/**
 * REQ-HANDOFF-04: a started popup run in a browser not yet recorded whose own popup fails
 * `popup-unsupported`, recording the browser, goes on as a handoff of the same inputs, on the same
 * page: showing the link needs no activation, and Copy and Open take their own. `run` is made over
 * `conn` only after this observes it, so the popup's ending is known before the run's failure.
 */
export function handingOff<P extends PlatformId>(
  conn: PopupConnection<Message>,
  client: HandoffClient,
  inputs: Selection<P>,
): (run: Ceremony<P>) => Ceremony<P> {
  // `new` snapshots its inputs; a handoff reads them later.
  const selection = {
    ...inputs,
    operationDomain: new Uint8Array(inputs.operationDomain),
    transactionData: new Uint8Array(inputs.transactionData),
  }
  let unsupported = false
  void conn.closed.then((end) => {
    unsupported = end.outcome === 'failed' && end.code === 'popup-unsupported'
  })
  return (run) => {
    const feed = new EventFeed()
    let started = false
    // The started run's failure, held back until its rejection says whether a handoff takes over.
    let failure: CeremonyEvent | undefined
    run.onEvent((event) => {
      if (started && event.status === 'failed') failure = event
      else feed.emit(event)
    })
    return Object.freeze({
      launchUrl: run.launchUrl,
      onEvent: (listener: (event: CeremonyEvent) => void) => feed.onEvent(listener),
      onStage: (listener: (event: StageEvent) => void) => feed.onStage(listener),
      proveUserIdentity(signal?: AbortSignal) {
        if (signal !== undefined && !(signal instanceof AbortSignal))
          return Promise.reject(new TypeError('Invalid signal'))
        // A later start is the run's to refuse as one-shot: only the first can hand off, even one
        // made as the popup fails, before the first hears of it.
        if (started) return run.proveUserIdentity(signal)
        started = true
        return run.proveUserIdentity(signal).catch((error: unknown) => {
          const held = failure
          let handoff: Ceremony<P> | undefined
          if (held && unsupported && !PopupWindow.supported && !signal?.aborted) {
            try {
              handoff = requestingCeremony(client, selection)
            } catch {
              // Its own failure stands.
            }
          }
          if (!handoff) {
            if (held) feed.emit(held)
            throw error
          }
          handoff.onEvent((event) => feed.emit(event))
          return handoff.proveUserIdentity(signal)
        })
      },
    } satisfies Ceremony<P>)
  }
}

function linkTo(page: URL, id: HandoffId, secret: Uint8Array): Link {
  const url = new URL(page)
  url.hash = new URLSearchParams({ handoff: id, secret: b64urlEncode(secret) }).toString()
  return { id, secret, url: url.href }
}

async function request<P extends PlatformId>(
  client: HandoffClient,
  selection: Selection<P>,
  page: URL,
  fingerprint: string,
  locks: LockManager | undefined,
  signal: AbortSignal | undefined,
): Promise<IdentityResult<P>> {
  const cancelled = () =>
    new CeremonyError(EVENT, text.cancelled, { status: 'closed', cause: signal?.reason })
  // Aborted before it starts: nothing shows.
  if (signal?.aborted) throw cancelled()
  // REQ-HANDOFF-07: another site could draw over the account the person confirms.
  if (window.top !== window.self) throw new CeremonyError(EVENT, text.framedRequest)
  // The Handoff Document would refuse it; refuse before the person carries a link.
  if (described(client.options.describe, selection) === null)
    throw new CeremonyError(EVENT, text.undescribedRequest)
  const stop = new AbortController()
  // The run holds its handoff until it settles, so no other tab resumes it meanwhile.
  const released = Promise.withResolvers<void>()
  const dismissed = Promise.withResolvers<never>()
  dismissed.promise.catch(() => {})
  const close = () => {
    dismissed.reject(cancelled())
    // At once: a step between its awaits, as storing the pending handoff, sees the cancel.
    stop.abort()
  }
  const surface = present(client.options)
  // Aborted as the handoff before it closed: this one shows and starts nothing.
  if (signal?.aborted) {
    surface.close()
    throw cancelled()
  }
  // The application's abort ends it as the person's Cancel does; added once the run can let go.
  signal?.addEventListener('abort', close, { signal: stop.signal })
  const platform = selection.platformId
  // The pending handoff this run holds from its claim: it settles with the run, whenever a Cancel
  // comes.
  let held: string | undefined
  const prepare = async () => {
    // REQ-HANDOFF-06: the newest pending handoff no live document runs, as one a reload left,
    // and still pending once this run holds it.
    for (const entry of readPending(fingerprint, page)) {
      if (!(await claim(locks, entry.link.id, released.promise))) continue
      if (!isPending(entry.link.id)) continue
      held = entry.link.id
      if (stop.signal.aborted) {
        // Cancelled while it waited, once the run had settled: settled too.
        clearPending(entry.link.id)
        stop.signal.throwIfAborted()
      }
      try {
        return { link: entry.link, privateKey: await importReplyKey(entry.privateKey) }
      } catch {
        // A key this browser can no longer use: a fresh handoff replaces the entry.
        clearPending(entry.link.id)
        break
      }
    }
    const claimed = (id: string) => {
      held = id
      return claim(locks, id, released.promise)
    }
    return store(client, selection, page, fingerprint, stop.signal, claimed)
  }
  try {
    surface.show({ kind: 'preparing', platform, close })
    const { link, privateKey } = await Promise.race([prepare(), dismissed.promise])
    // REQ-HANDOFF-05: not where an Open has already stayed inside this embedding.
    const opener = openStays() ? undefined : systemBrowser(client.options.systemBrowser, link.url)
    // REQ-HANDOFF-05: only during the person's activation, whoever draws the button.
    const activated = () =>
      (globalThis.navigator as Navigator | undefined)?.userActivation?.isActive ?? true
    const open =
      opener &&
      (() => {
        if (!activated()) return
        markOpened(link.id)
        opener()
      })
    const show = (stayed: boolean) =>
      surface.show({
        kind: 'link',
        platform,
        url: link.url,
        ...(stayed ? { stayed } : open && { open }),
        close,
      })
    // REQ-HANDOFF-05: once the link loaded inside this embedding, only the link remains.
    let stayed = hasStayed(link.id)
    show(stayed)
    let value: string | null = null
    while (value === null) {
      // Dismissed first: a Close before the reads ends the run as closed, not as their abort.
      value = await Promise.race([
        dismissed.promise,
        awaitResult(client.options.store, link, stop.signal, () => !stayed && hasStayed(link.id)),
      ])
      if (value === null) {
        // Outside the race, so a renderer's error fails the run as on any other view.
        stayed = true
        show(true)
      }
    }
    const result = await Promise.race([
      accept(client, selection, link, privateKey, value),
      dismissed.promise,
    ])
    if (result.status === 'denied' || client.options.confirm === false) return result
    const choice = Promise.withResolvers<boolean>()
    surface.show({
      kind: 'confirm',
      platform,
      account: result.identity.userName,
      // REQ-HANDOFF-07: confirming commits the person, so it is guarded here, whoever draws it.
      accept: (event) => surface.deliberate(event) && choice.resolve(true),
      reject: () => choice.resolve(false),
      close,
    })
    if (!(await Promise.race([choice.promise, dismissed.promise])))
      throw new CeremonyError(EVENT, text.notYouError)
    return result
  } finally {
    stop.abort()
    if (held) clearPending(held)
    released.resolve()
    // Last: a renderer that fails to remove its view leaves nothing of the handoff behind.
    surface.close()
  }
}

/** REQ-HANDOFF-04: the Request with a fresh reply key, stored before the link shows. */
async function store<P extends PlatformId>(
  client: HandoffClient,
  selection: Selection<P>,
  page: URL,
  fingerprint: string,
  signal: AbortSignal,
  claimed: (id: string) => Promise<boolean>,
): Promise<{ link: Link; privateKey: CryptoKey }> {
  const keys = await newReplyKeys()
  const replyKey = await exportPublicKey(keys.publicKey)
  const link = linkTo(page, handoffId(replyKey), newSecret())
  const sealed = await seal(link.secret, link.id, 'request', {
    version: 1,
    platformId: selection.platformId,
    platformCeremonyVersion: selection.version,
    operationDomain: selection.operationDomain,
    transactionData: selection.transactionData,
    replyKey,
  })
  if (sealed.length > MAX_REQUEST_CHARS) throw new TypeError('Handoff request is too large')
  // A handoff cancelled while sealing stores nothing.
  signal.throwIfAborted()
  await client.options.store.put(storeKey(link.id, 'request'), sealed)
  const privateKey = await crypto.subtle.exportKey('jwk', keys.privateKey)
  await claimed(link.id)
  // A handoff cancelled while storing leaves nothing to resume.
  if (!signal.aborted)
    writePending(link.id, {
      fingerprint,
      url: link.url,
      from: location.href,
      privateKey,
      expires: Date.now() + PENDING_MS,
    })
  return { link, privateKey: keys.privateKey }
}

const importReplyKey = (jwk: JsonWebKey) =>
  crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])

/**
 * REQ-HANDOFF-06: read until the Result arrives or the store discarded the Request; null when
 * `interrupt` asks the caller to show a change before reading on.
 */
async function awaitResult(
  store: HandoffStore,
  link: Link,
  signal: AbortSignal,
  interrupt: () => boolean,
): Promise<string | null> {
  for (;;) {
    signal.throwIfAborted()
    // Before the reads, so the caller's next ones come an interval after the last.
    if (interrupt()) return null
    let result: string | null = null
    let expired = false
    try {
      // The Request first: a Result written as it expires is still read here.
      // ponytail: a second read per interval; a store that reports expiry would save it.
      const requested = (await store.get(storeKey(link.id, 'request'))) !== null
      if (!signal.aborted) {
        result = await store.get(storeKey(link.id, 'result'))
        expired = !requested && result === null
      }
    } catch {
      // An unreachable store is retried, expiry included: only both reads conclude it.
    }
    // A Cancel during a read above has already fired its abort.
    signal.throwIfAborted()
    if (result !== null) return result
    if (expired) throw new CeremonyError(EVENT, text.expired)
    await nextRead(signal)
  }
}

/** REQ-HANDOFF-07: accept the proof under this request's own digest and client. */
async function accept<P extends PlatformId>(
  client: HandoffClient,
  { platformId, version, operationDomain, transactionData }: Selection<P>,
  link: Link,
  privateKey: CryptoKey,
  value: string,
): Promise<IdentityResult<P>> {
  try {
    const result = resultRecord(await openWith(privateKey, link.id, value))
    if (result.status === 'denied') return { status: 'denied' }
    // The digest checks the nonce's length.
    const nonce = result.authorizationNonce
    const digest = deriveAuthorizationDigest({
      operationDomain,
      transactionData,
      authorizationNonce: nonce,
      platformCeremonyVersion: version,
    })
    return assembleResult(
      platformId,
      version,
      IdentityProof.decode(result.identityProof),
      client.clientId(platformId),
      nonce,
      digest,
    )
  } catch (cause) {
    throw new CeremonyError(EVENT, text.mismatch, { cause })
  }
}

/**
 * The Handoff Document (REQ-HANDOFF-08 to 11): show the Request as the application describes it,
 * run the ceremony from the person's tap, and seal its outcome to the requester.
 */
export function receiveHandoff(
  client: HandoffClient,
  taken: Link | 'invalid',
  closed = () => {},
): () => void {
  let conn: PopupConnection<Message> | undefined
  // Each connection once: closing one reports a diagnostic, whose listener may close the handoff.
  const end = () => {
    const ending = conn
    conn = undefined
    void ending?.close().catch(() => {})
  }
  const surface = present(client.options)
  // Escape and Close also end a run in progress.
  let left = false
  const close = () => {
    // Once: a diagnostics listener may close again as this closes the connection.
    if (left) return
    left = true
    end()
    closed()
    // Last, as on the requesting side.
    surface.close()
  }
  const unusable = (reason: UnusableReason): HandoffView => ({ kind: 'unusable', reason, close })
  // A store that did not answer loses nothing; the link is gone from the address, so retry here.
  const unreachable = (retry: () => void, sending = false): HandoffView => ({
    kind: 'unreachable',
    sending,
    retry,
    close,
  })
  if (taken === 'invalid') surface.show(unusable('invalid'))
  else load(taken)
  return close

  // The first view draws as creation ends: a renderer that fails then leaves the link to the next
  // client.
  function load(link: Link) {
    surface.show({ kind: 'loading', close })
    void read(link)
  }

  /** REQ-HANDOFF-05: closes where it can, else starts again on the requesting page, here. */
  function requester(from: string): HandoffView {
    window.close()
    return {
      kind: 'unusable',
      reason: 'requester',
      close,
      restart: () => {
        // Its own address first, as a fragment-only change would not load the page.
        history.replaceState(null, '', from)
        location.reload()
      },
    }
  }

  async function read(link: Link) {
    // A renderer may close the loading view as it draws: nothing follows.
    if (left) return
    const { store } = client.options
    // REQ-HANDOFF-09: in a frame, another site's content could hide the Description. A browser
    // libID recorded still runs: the record may come from a failure that does not repeat there.
    const framed = window.top !== window.self
    // REQ-HANDOFF-05: the requesting page's Open just loaded its link here, inside the same
    // embedding, which may not let the person back to that page: close, or start again here, where
    // Open no longer shows. A link the person brought here runs first.
    // A handoff whose page this can't name or mark, as one its requester just settled, only
    // copies, as a frame does, where nothing closes and starting again could request nothing.
    const stayed = !framed && isPending(link.id, true)
    const from = stayed ? markStayed(link.id) : undefined
    if (from) return surface.show(requester(from))
    const elsewhere = framed || stayed
    let value: string | null
    // Read as the client was created, or now; a retry reads again.
    const early = records.get(link)
    records.delete(link)
    const reads = early?.store === store ? early : readRecords(store, link.id)
    try {
      value = await reads.request
    } catch {
      // Embedded, the person can still carry the link to a browser whose store answers.
      if (elsewhere || PopupWindow.embedded)
        return surface.show({ kind: 'embedded', framed, url: link.url, close })
      return surface.show(unreachable(() => load(link)))
    }
    if (value === null) return surface.show(unusable('expired'))
    let selection: Selection<PlatformId>
    let request: HandoffRequest
    let replyKey: CryptoKey
    try {
      request = requestRecord(await open(link.secret, link.id, 'request', value))
      replyKey = await importPublicKey(request.replyKey)
      // Only the Requesting Document's own Request fits its link, before or after the store's hour.
      if (handoffId(request.replyKey) !== link.id) throw new TypeError('Invalid handoff request')
    } catch {
      return surface.show(unusable('invalid'))
    }
    try {
      selection = client.select(
        request.platformId as PlatformId,
        request.operationDomain,
        request.transactionData,
        request.platformCeremonyVersion as SupportedCeremonyVersion<PlatformId>,
      )
    } catch {
      // A whole link, for a platform or version this page's client does not run.
      return surface.show(unusable('unsupported'))
    }
    const words = described(client.options.describe, selection)
    if (words === null) return surface.show(unusable('undescribed'))
    const description: string = words
    if (elsewhere) return surface.show({ kind: 'embedded', framed, url: link.url, close })
    const platform = selection.platformId
    const ready = (failure: string): HandoffView => {
      // Once per view: a second tap before the view changes would start a second run.
      let started = false
      return {
        kind: 'ready',
        platform,
        description,
        ...(failure && { failure }),
        // REQ-HANDOFF-10: starting commits the person, so it is guarded here, whoever draws it.
        start: (event) => {
          if (started || !surface.deliberate(event)) return event.preventDefault()
          started = true
          void start(event)
        },
        close,
      }
    }
    // An embedded browser would open the popup as a tab nobody returns from: the link first.
    if (PopupWindow.embedded)
      return surface.show({
        kind: 'embedded',
        framed,
        url: link.url,
        tryHere: () => surface.show(ready('')),
        close,
      })
    surface.show(ready(''))

    async function start(event: Event) {
      // The tapped anchor stays in place until its activation ends: a blocked popup opens from it.
      let view: HandoffView | null = null
      let deferred = true
      const show = (next: HandoffView) => {
        view = next
        if (!deferred) surface.show(next)
      }
      setTimeout(() => {
        deferred = false
        if (view) surface.show(view)
      })
      const progress = (stage?: CeremonyStage) =>
        show({
          kind: 'running',
          platform,
          description,
          ...(stage !== undefined && { stage }),
          cancel: end,
          close,
        })
      let result: IdentityResult<PlatformId> | undefined
      let failure = ''
      // REQ-HANDOFF-09: whether this run, not another tab of this origin, found popups failing.
      let unsupported = false
      try {
        // REQ-HANDOFF-09: the person chose to try here, where an earlier failure may not repeat: the
        // window comes even where libID recorded one.
        PopupWindow.forget()
        // Only a click navigates the anchor, as a blocked popup needs, and only one whose navigation
        // nothing cancelled.
        const anchor =
          event.type === 'click' &&
          !event.defaultPrevented &&
          typeof HTMLAnchorElement !== 'undefined' &&
          event.currentTarget instanceof HTMLAnchorElement
        let popup: PopupWindow
        if (anchor) popup = PopupWindow.fromAnchor(event as MouseEvent, FEATURES)
        else {
          // The popup is its own window: the element's default action, as a link's, would
          // leave this page.
          event.preventDefault()
          popup = PopupWindow.open(FEATURES, event)
          // With no anchor to open it instead, a blocked popup would never connect.
          if (!popup.opened) {
            // Recorded by this creation, if at all, in the task that forgot the record.
            unsupported = !PopupWindow.supported
            throw new CeremonyError(EVENT, text.blocked)
          }
        }
        const { onEvent, onDiagnostic } = client.options
        conn = client.connect(popup, onDiagnostic ? { onDiagnostic } : {})
        // Heard before the run hears it, which rejects only then.
        void conn.closed.then((end) => {
          unsupported = end.outcome === 'failed' && end.code === 'popup-unsupported'
        })
        // A diagnostics listener may close the handoff as the connection opens: nothing runs.
        if (left) return
        const run = client.run(conn, selection)
        if (onEvent) run.onEvent(onEvent)
        run.onStage((update) => {
          if (update.status === 'active') progress(update.stage)
        })
        progress()
        result = await run.proveUserIdentity()
      } catch (error) {
        event.preventDefault()
        failure = errorMessage(error)
      } finally {
        end()
      }
      // A person who left writes nothing, even for a run that finished as they did.
      if (left) return
      // REQ-HANDOFF-11: a failed run stores nothing, and the person may start again. A Result
      // another tab of the link sent meanwhile refuses the next one's write, which then says so.
      // REQ-HANDOFF-09: a run that found popups failing here too sends the link elsewhere instead,
      // or, where its requester waits in this browser, starts again there (REQ-HANDOFF-05).
      const again: HandoffView = { kind: 'embedded', framed, url: link.url, close }
      // REQ-HANDOFF-09: where the engine tells the browser, recorded or not, the link first again,
      // the run still on the person's request, which shows the failure.
      if (!result && PopupWindow.embedded)
        return show({ ...again, tryHere: () => surface.show(ready(failure)) })
      if (!result && unsupported && !PopupWindow.supported) {
        const from = !framed && isPending(link.id) ? markStayed(link.id) : undefined
        return show(from ? requester(from) : again)
      }
      if (!result) return show(ready(failure))
      const key = storeKey(link.id, 'result')
      const sealing = sealTo(replyKey, link.id, resultRecordOf(result))
      const declined = result.status === 'denied'
      // The run is over, sealing included: Close only leaves a store that doesn't answer, and
      // replaces a retry's button.
      const deliver = async () => {
        show({ kind: 'sending', platform, description, close })
        const sealed = await sealing
        // A person who left while it was sealed, or as a renderer drew `sending`, sends nothing.
        if (left) return
        try {
          await store.put(key, sealed)
        } catch {
          // The first write wins (REQ-HANDOFF-03): an answer that went missing, or another Result.
          let stored: string | null = null
          try {
            stored = await store.get(key)
          } catch {
            // Unknown yet: the person may try again.
          }
          if (stored === null) return show(unreachable(() => void deliver(), true))
          if (stored !== sealed) return show(unusable('used'))
        }
        show({ kind: 'done', declined, close })
      }
      await deliver()
    }
  }
}

/** The application's way to the system browser: none where it gives none, or throws. */
function systemBrowser(
  opens: HandoffOptions['systemBrowser'],
  url: string,
): (() => void) | undefined {
  try {
    const opener: unknown = opens?.(url)
    return typeof opener === 'function' ? (opener as () => void) : undefined
  } catch {
    return undefined
  }
}

/** REQ-HANDOFF-10: the application's words for the Request, or null when it has none. */
function described(
  describe: HandoffOptions['describe'],
  { operationDomain, transactionData }: Selection<PlatformId>,
): string | null {
  try {
    const words: unknown = describe(operationDomain.slice(), transactionData.slice())
    return typeof words === 'string' && words.trim() !== '' ? words : null
  } catch {
    return null
  }
}

/** The Result record: the proof message as CCDP delivered it, and the run's nonce. */
function resultRecordOf<P extends PlatformId>(result: IdentityResult<P>): object {
  if (result.status === 'denied') return { version: 1, status: 'denied' }
  const { platformId, oauthClientId, userId, userName } = result.identity
  return {
    version: 1,
    status: 'accepted',
    authorizationNonce: result.oauthProof.authorizationNonce,
    identityProof: {
      type: 'identity-proof',
      identity: { platformId, oauthClientId, userId, userName },
      proof: result.oauthProof.proof,
    },
  }
}

/** The inputs a pending handoff resumes for: platform, version, and both byte inputs. */
function fingerprintOf({
  platformId,
  version,
  operationDomain,
  transactionData,
}: Selection<PlatformId>) {
  const prefix = new TextEncoder().encode(`${platformId}/${version}/`)
  return b64urlEncode(sha256(concatBytes(prefix, operationDomain, transactionData)))
}

interface Pending {
  fingerprint: string
  url: string
  privateKey: JsonWebKey
  expires: number
  /** The requesting page's address, where a link that stayed inside the embedding starts again. */
  from: string
  /** When the person tapped Open: the link loading in this storage soon after is Open's. */
  opened?: number
}

/**
 * This origin's pending entries; REQ-HANDOFF-06: one past its hour is dropped, link and key, as is
 * one that does not parse.
 */
function storedPending(): Pending[] {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    return keys.flatMap((key) => {
      // A mark ends with its handoff's hour.
      if (key?.startsWith(STAYED_PREFIX) && !(Number(localStorage.getItem(key)) > Date.now()))
        localStorage.removeItem(key)
      if (!key?.startsWith(PENDING_PREFIX)) return []
      let value: Partial<Pending> | null = null
      try {
        value = JSON.parse(localStorage.getItem(key) ?? 'null')
      } catch {
        // Dropped below.
      }
      const valid =
        typeof value?.url === 'string' &&
        URL.canParse(value.url) &&
        typeof value.expires === 'number'
      if (valid && value!.expires! > Date.now()) return [value as Pending]
      localStorage.removeItem(key)
      return []
    })
  } catch {
    // Unavailable storage holds nothing.
    return []
  }
}

/** Run as a handoff client is created, so an abandoned handoff does not outlive its hour there. */
export function dropExpiredPending() {
  storedPending()
}

/** Pending handoffs for the same inputs and page, newest first; storage failures only lose them. */
function readPending(fingerprint: string, page: URL): { link: Link; privateKey: JsonWebKey }[] {
  return storedPending()
    .sort((a, b) => b.expires - a.expires)
    .flatMap(({ fingerprint: inputs, url: href, privateKey }) => {
      const url = new URL(href)
      const params = new URLSearchParams(url.hash.slice(1))
      url.hash = ''
      const link = inputs === fingerprint && url.href === page.href && parseLink(params, href)
      return link ? [{ link, privateKey }] : []
    })
}

/**
 * Hold handoff `id` for this document until `released` settles; false when another live document
 * holds it. A document that unloads, as on a reload, lets go of its handoffs.
 */
function claim(
  locks: LockManager | undefined,
  id: string,
  released: Promise<void>,
): Promise<boolean> {
  // ponytail: without Web Locks, tabs with the same inputs may share one pending handoff.
  if (typeof locks?.request !== 'function') return Promise.resolve(true)
  return new Promise((resolve) => {
    locks
      .request(PENDING_PREFIX + id, { ifAvailable: true }, (lock) => {
        resolve(lock !== null)
        return lock && released
      })
      .catch(() => resolve(true))
  })
}

/**
 * Whether handoff `id` is pending in this origin's storage, and not yet expired; with `opened`,
 * also whether the person tapped Open for it moments ago, so its link loading here is Open's.
 */
function isPending(id: string, opened = false) {
  try {
    const pending: Partial<Pending> | null = JSON.parse(
      localStorage.getItem(PENDING_PREFIX + id) ?? 'null',
    )
    if (typeof pending?.expires !== 'number' || pending.expires <= Date.now()) return false
    return (
      !opened || (typeof pending.opened === 'number' && Date.now() - pending.opened < OPEN_STAYS_MS)
    )
  } catch {
    return false
  }
}

function hasStayed(id: string) {
  try {
    return localStorage.getItem(STAYED_PREFIX + id) !== null
  } catch {
    return false
  }
}

/**
 * Marks the pending handoff `id` as opened inside this embedding, and Open as staying here for
 * good; returns the page that requested it, on this origin.
 */
function markStayed(id: string): string | undefined {
  try {
    const pending: Partial<Pending> | null = JSON.parse(
      localStorage.getItem(PENDING_PREFIX + id) ?? 'null',
    )
    if (!pending) return undefined
    // A link pasted into the embedding, never opened or long after Open, says nothing of Open.
    if (typeof pending.opened === 'number' && Date.now() - pending.opened < OPEN_STAYS_MS)
      localStorage.setItem(OPEN_STAYS, '1')
    localStorage.setItem(STAYED_PREFIX + id, String(pending.expires))
    const from =
      typeof pending.from === 'string' && URL.canParse(pending.from) ? new URL(pending.from) : null
    return from?.origin === location.origin ? from.href : undefined
  } catch {
    // Unreadable or full storage marks nothing a page could act on: the link stays to copy.
    return undefined
  }
}

/** The requesting page's own write, before Open navigates: the other tab only reads the entry. */
function markOpened(id: string) {
  try {
    const pending = JSON.parse(localStorage.getItem(PENDING_PREFIX + id) ?? 'null')
    if (pending)
      localStorage.setItem(PENDING_PREFIX + id, JSON.stringify({ ...pending, opened: Date.now() }))
  } catch {
    // Unreadable or full storage loses only the flag: this browser keeps offering Open.
  }
}

// ponytail: kept for good; a wallet update that fixes its Open goes unnoticed until storage clears.
function openStays() {
  try {
    return localStorage.getItem(OPEN_STAYS) !== null
  } catch {
    return false
  }
}

function writePending(id: string, pending: Pending) {
  try {
    localStorage.setItem(PENDING_PREFIX + id, JSON.stringify(pending))
  } catch {
    // Unavailable or full storage only loses the resume.
  }
}

function clearPending(id: string) {
  try {
    localStorage.removeItem(PENDING_PREFIX + id)
    localStorage.removeItem(STAYED_PREFIX + id)
  } catch {
    // As above.
  }
}

/** The next read: after the interval while visible, or as soon as the page shows again. */
function nextRead(signal: AbortSignal): Promise<void> {
  const page = globalThis.document as Document | undefined
  const visible = () => page === undefined || page.visibilityState === 'visible'
  return new Promise((resolve, reject) => {
    const settle = (done: () => void) => {
      clearTimeout(timer)
      page?.removeEventListener('visibilitychange', onVisibility)
      signal.removeEventListener('abort', onAbort)
      done()
    }
    const onVisibility = () => visible() && settle(resolve)
    const onAbort = () => settle(() => reject(signal.reason))
    const timer = setTimeout(() => visible() && settle(resolve), READ_INTERVAL_MS)
    page?.addEventListener('visibilitychange', onVisibility)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
