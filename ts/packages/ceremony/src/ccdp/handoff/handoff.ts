// Ceremony handoff (ceremony-handoff.md): a ceremony requested in an embedded browser runs in the
// system browser, and its result comes back through storage the application supplies.

import { type Message, type PopupConnection, PopupWindow } from '@libid/popup'
import { CeremonyError } from '../../errors.js'
import {
  AUTHORIZATION_NONCE_BYTES,
  deriveAuthorizationDigest,
} from '../../platforms/authorization.js'
import {
  assembleResult,
  type IdentityResult,
  type PlatformId,
  type SupportedCeremonyVersion,
} from '../../platforms/index.js'
import { b64urlDecode, b64urlEncode, isFixedBytes } from '../../primitives.js'
import type { Ceremony } from '../client/ceremony.js'
import { IdentityProof } from '../index.js'
import { isCeremonyId } from '../navigation.js'
import {
  type HandoffRequest,
  isSecret,
  MAX_REQUEST_CHARS,
  newSecret,
  open,
  type RecordKind,
  requestRecord,
  resultRecord,
  seal,
  storeKey,
} from './records.js'

/** Storage both documents reach. It sees keys and ciphertext only. */
export interface HandoffStore {
  /** Stores `value` under `key` once: a key that already holds a value MUST reject. */
  put(key: string, value: string): Promise<void>
  /** The value under `key`, or null when absent or discarded. */
  get(key: string): Promise<string | null>
}

/** A ceremony requested here, in an embedded browser, to run in the system browser. */
export interface Handoff<P extends PlatformId = PlatformId> {
  /**
   * The Handoff Link: offer it for copying. It holds the handoff's secret; save it with the
   * application's own state to resume after a reload, and never send it anywhere else.
   */
  readonly url: string
  /** Whether `open` can reach the system browser from this embedding. */
  readonly canOpen: boolean
  /** Within a user activation, open the link in the system browser; false when it cannot. */
  open(): boolean
  /**
   * Resolve once the system browser returns the result, checked against this request; reject
   * on a result that fails that check, on `signal`, or once the store discarded the request.
   */
  proveUserIdentity(signal?: AbortSignal): Promise<IdentityResult<P>>
}

/** The request as the Handoff Document received it. */
export interface ReceivedHandoff<P extends PlatformId = PlatformId> {
  readonly platformId: P
  readonly platformCeremonyVersion: SupportedCeremonyVersion<P>
  /** What the ceremony authorizes: show it, in terms the person can check, before `start`. */
  readonly operationDomain: Uint8Array
  readonly transactionData: Uint8Array
  /** This page is itself in an embedded browser: offer `url` for copying instead of `start`. */
  readonly embedded: boolean
  /** The Handoff Link this page was opened from. */
  readonly url: string
  /**
   * From an anchor's activation: run the ceremony in a popup, store its accepted or denied
   * result for the requesting page, and close the popup. A failed run stores nothing; start again.
   */
  start(event: MouseEvent, features?: string): Ceremony<P>
}

/** The validated, version-selected inputs `CCDPClient.new` takes. */
export interface Selection<P extends PlatformId> {
  platformId: P
  version: SupportedCeremonyVersion<P>
  operationDomain: Uint8Array
  transactionData: Uint8Array
}

/** What the client lends the handoff: its validation, configuration and runs. */
export interface HandoffClient {
  select<P extends PlatformId>(
    platformId: P,
    operationDomain: Uint8Array,
    transactionData: Uint8Array,
    version?: SupportedCeremonyVersion<P>,
  ): Selection<P>
  clientId(platformId: PlatformId): string
  connect(popup: PopupWindow): PopupConnection<Message>
  run<P extends PlatformId>(conn: PopupConnection<Message>, selection: Selection<P>): Ceremony<P>
}

const EVENT = 'handoff'
/** REQ-HANDOFF-06: at most one read of each record per interval while the page is visible. */
const READ_INTERVAL_MS = 2_000
const FEATURES = 'width=480,height=720'

const mismatch = (cause: unknown) =>
  new CeremonyError(EVENT, 'The result that came back does not match this request. Start again.', {
    cause,
  })

/** REQ-HANDOFF-04: store the Request, then expose the link. */
export async function requestHandoff<P extends PlatformId>(
  client: HandoffClient,
  store: HandoffStore,
  page: string,
  selection: Selection<P>,
): Promise<Handoff<P>> {
  const base = handoffPage(page)
  const id = crypto.randomUUID()
  const secret = newSecret()
  const request: HandoffRequest = {
    platformId: selection.platformId,
    platformCeremonyVersion: selection.version,
    operationDomain: selection.operationDomain,
    transactionData: selection.transactionData,
  }
  const sealed = await seal(secret, id, 'request', { version: 1, ...request })
  if (sealed.length > MAX_REQUEST_CHARS) throw new TypeError('Handoff request is too large')
  await store.put(storeKey(id, 'request'), sealed)
  return new RequestedHandoff(client, store, linkTo(base, id, secret), id, secret, selection)
}

/** REQ-HANDOFF-06: a reloaded page resumes from its link alone, reading the Request back. */
export async function resumeHandoff(
  client: HandoffClient,
  store: HandoffStore,
  url: string,
): Promise<Handoff> {
  const { id, secret } = parseLink(typeof url === 'string' ? new URL(url).hash : '')
  const selection = client.select(...selectionOf(await load(store, id, secret, 'request')))
  return new RequestedHandoff(client, store, url, id, secret, selection)
}

/** REQ-HANDOFF-08 to REQ-HANDOFF-10, in the Handoff Document. */
export async function receiveHandoff(
  client: HandoffClient,
  store: HandoffStore,
  fragment?: string,
): Promise<ReceivedHandoff> {
  const captured = fragment ?? takeFragment()
  const { id, secret } = parseLink(captured)
  const url = `${location.origin}${location.pathname}${location.search}#${captured.replace(/^#/, '')}`
  const selection = client.select(...selectionOf(await load(store, id, secret, 'request')))
  const embedded = !PopupWindow.supported
  return Object.freeze({
    platformId: selection.platformId,
    platformCeremonyVersion: selection.version,
    operationDomain: selection.operationDomain.slice(),
    transactionData: selection.transactionData.slice(),
    embedded,
    url,
    start(event: MouseEvent, features = FEATURES) {
      if (embedded) {
        // The popup would replace this page or never show (REQ-HANDOFF-09).
        event.preventDefault()
        throw new TypeError('An embedded browser cannot run the ceremony')
      }
      const conn = client.connect(PopupWindow.fromAnchor(event, features))
      try {
        return storing(client.run(conn, selection), conn, store, id, secret)
      } catch (error) {
        void conn.close().catch(() => {})
        throw error
      }
    },
  })
}

class RequestedHandoff<P extends PlatformId> implements Handoff<P> {
  constructor(
    private readonly client: HandoffClient,
    private readonly store: HandoffStore,
    readonly url: string,
    private readonly id: string,
    private readonly secret: Uint8Array,
    private readonly selection: Selection<P>,
  ) {}

  get canOpen(): boolean {
    return systemBrowser() !== null
  }

  open(): boolean {
    const opener = systemBrowser()
    opener?.(this.url)
    return opener !== null
  }

  async proveUserIdentity(signal?: AbortSignal): Promise<IdentityResult<P>> {
    for (;;) {
      signal?.throwIfAborted()
      let result: string | null = null
      let requested = true
      try {
        result = await this.store.get(storeKey(this.id, 'result'))
        // ponytail: a second read per interval; a store that reports expiry would save it.
        if (result === null)
          requested = (await this.store.get(storeKey(this.id, 'request'))) !== null
      } catch {
        // An unreachable store is retried; only the caller's signal gives up on it.
      }
      if (result !== null) return this.accept(result)
      if (!requested) throw new CeremonyError(EVENT, 'This request has expired. Start again.')
      await nextRead(signal)
    }
  }

  /** REQ-HANDOFF-07: accept the proof under this request's own digest and client. */
  private async accept(value: string): Promise<IdentityResult<P>> {
    const { platformId, version, operationDomain, transactionData } = this.selection
    try {
      const result = resultRecord(await open(this.secret, this.id, 'result', value))
      if (result.status === 'denied') return { status: 'denied' }
      const nonce = result.authorizationNonce
      if (!isFixedBytes(nonce, AUTHORIZATION_NONCE_BYTES)) throw new TypeError('Invalid nonce')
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
        this.client.clientId(platformId),
        nonce,
        digest,
      )
    } catch (error) {
      throw mismatch(error)
    }
  }
}

/** Wraps a run so its accepted or denied result reaches the store before it resolves. */
function storing<P extends PlatformId>(
  run: Ceremony<P>,
  conn: PopupConnection<Message>,
  store: HandoffStore,
  id: string,
  secret: Uint8Array,
): Ceremony<P> {
  return Object.freeze({
    launchUrl: run.launchUrl,
    onEvent: (listener) => run.onEvent(listener),
    onStage: (listener) => run.onStage(listener),
    async proveUserIdentity() {
      try {
        const result = await run.proveUserIdentity()
        const sealed = await seal(secret, id, 'result', resultRecordOf(result))
        try {
          await store.put(storeKey(id, 'result'), sealed)
        } catch (cause) {
          throw new CeremonyError(
            EVENT,
            'The result could not be returned to the page that asked for it. This link may have been used already.',
            { cause },
          )
        }
        return result
      } finally {
        void conn.close().catch(() => {})
      }
    },
  } satisfies Ceremony<P>)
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

async function load(store: HandoffStore, id: string, secret: Uint8Array, kind: RecordKind) {
  const value = await store.get(storeKey(id, kind))
  if (value === null) throw new CeremonyError(EVENT, 'This request has expired. Start again.')
  return open(secret, id, kind, value)
}

function selectionOf(
  record: unknown,
): [PlatformId, Uint8Array, Uint8Array, SupportedCeremonyVersion<PlatformId>] {
  const r = requestRecord(record)
  return [
    r.platformId as PlatformId,
    r.operationDomain,
    r.transactionData,
    r.platformCeremonyVersion as SupportedCeremonyVersion<PlatformId>,
  ]
}

/** An absolute HTTPS page (HTTP only on loopback) without a fragment. */
function handoffPage(page: string): URL {
  const url = new URL(page)
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
  )
    throw new TypeError('Invalid handoff page')
  return url
}

function linkTo(base: URL, id: string, secret: Uint8Array): string {
  const link = new URL(base)
  link.hash = new URLSearchParams({ handoff: id, secret: b64urlEncode(secret) }).toString()
  return link.href
}

/** REQ-HANDOFF-08: exactly `handoff` and `secret`, once each. */
function parseLink(fragment: string): { id: string; secret: Uint8Array } {
  const params = new URLSearchParams(fragment.replace(/^#/, ''))
  const keys = [...params.keys()]
  const id = params.get('handoff') ?? ''
  const secret = b64urlDecode(params.get('secret') ?? '')
  if (keys.length !== 2 || !isCeremonyId(id) || !isSecret(secret))
    throw new TypeError('Invalid handoff link')
  return { id, secret }
}

/** Capture and clear the fragment before anything renders, stores or fetches. */
function takeFragment(): string {
  const { hash, pathname, search } = location
  history.replaceState(history.state, '', `${pathname}${search}`)
  return hash
}

/**
 * How this embedding reaches the system browser (REQ-HANDOFF-05), or null. react-native-webview
 * hands new windows to the system browser on Android and foreign schemes to the OS on iOS, where
 * `x-safari-` opens Safari (iOS 17+); measured in Rabby. OKX routes both into itself: copy only.
 * ponytail: one embedding known; add others as they are measured.
 */
function systemBrowser(): ((url: string) => void) | null {
  if (PopupWindow.supported) return (url) => void window.open(url, '_blank', 'noopener')
  if (!('ReactNativeWebView' in window)) return null
  const hints = (navigator as { userAgentData?: { brands?: { brand: string }[] } }).userAgentData
  if (hints?.brands?.some(({ brand }) => brand === 'Android WebView'))
    return (url) => void window.open(url, '_blank')
  return (url) => window.location.assign(`x-safari-${url}`)
}

/** The next read: after the interval while visible, or as soon as the page shows again. */
function nextRead(signal?: AbortSignal): Promise<void> {
  const page = globalThis.document as Document | undefined
  const visible = () => page === undefined || page.visibilityState === 'visible'
  return new Promise((resolve, reject) => {
    const settle = (done: () => void) => {
      clearTimeout(timer)
      page?.removeEventListener('visibilitychange', onVisibility)
      signal?.removeEventListener('abort', onAbort)
      done()
    }
    const onVisibility = () => visible() && settle(resolve)
    const onAbort = () => settle(() => reject(signal?.reason))
    const timer = setTimeout(() => visible() && settle(resolve), READ_INTERVAL_MS)
    page?.addEventListener('visibilitychange', onVisibility)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
