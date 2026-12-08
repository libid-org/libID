import type { LedgerId } from '@libid/ledger'
import { type ConnectOptions, type Message, PopupConnection, PopupWindow } from '@libid/popup'
import {
  MAX_TRANSACTION_DATA_BYTES,
  OPERATION_DOMAIN_BYTES,
} from '../../platforms/authorization.js'
import {
  commonVersions,
  type PlatformId,
  type SupportedCeremonyVersion,
  supportedPlatforms,
} from '../../platforms/index.js'
import { hasExactKeys, isFixedBytes, isOrigin } from '../../primitives.js'
import {
  dropExpiredPending,
  type HandoffClient,
  type HandoffOptions,
  handingOff,
  handoffOptions,
  requestingCeremony,
  type Selection,
  takeLinks,
} from '../handoff/handoff.js'
import { isCeremonyId } from '../navigation.js'
import { type Ceremony, ClientCeremony } from './ceremony.js'
import { type CeremonyConfig, fetchCeremonyConfig } from './config.js'
import { fetchPlatformVersions, type PlatformVersions } from './versions.js'

/** Application-scoped Bridge configuration used to construct independent ceremony runs. */
export interface CCDPClient {
  /**
   * Connect an application-owned popup under a fresh connection ID, admitting only this Bridge
   * and its configured CCDP. Other popup options pass through; the caller retains the connection
   * and owns closure, save where `new` hands off one whose creation made no window, which it closes.
   */
  connect<Out extends Message = Message, In extends Message = Out>(
    popup: PopupWindow,
    options?: Omit<ConnectOptions, 'allowedPopupOrigins' | 'connectionId' | 'keepsOpener'>,
  ): PopupConnection<Out, In>
  /**
   * Platforms the Bridge configures and the Distribution bundles at a version this package
   * implements, in catalog order.
   */
  readonly enabledPlatforms: readonly PlatformId[]
  /**
   * Ascending intersection of the package catalog and the Distribution's list; an immutable
   * list, empty for a platform the Bridge does not configure.
   */
  enabledVersions<P extends PlatformId>(platformId: P): readonly SupportedCeremonyVersion<P>[]
  /**
   * Snapshot the ledger's notary address and input bytes before OAuth; invalid inputs throw
   * synchronously.
   * The connection's `connectionId` is the ceremony ID; use one connection per live run.
   * Omitted version selects the highest compatible version, not a disclosure preference.
   * In an embedded browser, with `handoff` configured, the run hands off to the system browser
   * (ceremony-handoff.md); libID shows the link and delivers the result here. There `ledgerId`
   * must have the handoff ledger's notary, which the system browser uses, and a Request too large
   * for the store rejects the run.
   */
  new: <P extends PlatformId>(
    conn: PopupConnection<Message>,
    platformId: P,
    ledgerId: LedgerId,
    operationDomain: Uint8Array,
    transactionData: Uint8Array,
    ceremonyVersion?: SupportedCeremonyVersion<P>,
  ) => Ceremony<P>
}

/** Ceremony IDs with a live run, across every client: a run is refused where it is created. */
const liveIds = new Set<string>()

/**
 * Fetch and validate the Bridge configuration, then the configured Distribution's version
 * list, once each. Rejects when either is unavailable or malformed, since every ceremony
 * needs both. An optional `signal` cancels either in-flight fetch. With `handoff`, embedded
 * browsers hand ceremonies to the system browser, and a page opened from a handoff link runs it:
 * create the client as that page loads.
 */
export async function createCCDPClient(options: {
  oauthBridge: string
  signal?: AbortSignal
  handoff?: HandoffOptions
}): Promise<CCDPClient> {
  if (
    !hasExactKeys(options, ['oauthBridge'], ['signal', 'handoff']) ||
    (options.signal !== undefined && !(options.signal instanceof AbortSignal))
  )
    throw new TypeError('Invalid client options')
  const handoff = options.handoff === undefined ? undefined : handoffOptions(options.handoff)
  // Before the first await, so the link's secret leaves the address bar first.
  const created = handoff ? takeLinks(handoff.store) : undefined
  if (handoff) dropExpiredPending()
  let lend: HandoffClient | undefined
  try {
    const config = await fetchCeremonyConfig(options.oauthBridge, options.signal)
    const versions = await fetchPlatformVersions(config.ccdpOrigin, options.signal)
    const built = ccdpClientFromConfig(config, versions, handoff)
    lend = built.lend
    return built.client
  } finally {
    created?.(lend)
  }
}

/** Construction from an already validated, frozen Bridge configuration and Distribution list. */
function ccdpClientFromConfig(
  config: CeremonyConfig,
  versions: PlatformVersions,
  handoff: HandoffOptions | undefined,
) {
  const popupOrigins = [...new Set([new URL(config.redirectUri).origin, config.ccdpOrigin])]
  // A platform the Bridge does not configure has no client, whatever the Distribution bundles.
  const enabledVersions = <P extends PlatformId>(platform: P) =>
    commonVersions(
      platform,
      Object.hasOwn(config.platforms, platform) ? (versions[platform] ?? []) : [],
    )
  const enabledPlatforms = Object.freeze(
    supportedPlatforms.filter((p) => enabledVersions(p).length > 0),
  )
  // REQ-HANDOFF-04: whether each connection's creation, as it connected, made no window where the
  // engine says the browser is embedded; read then, as a trial the person asked for covers that
  // creation only.
  const windowless = new WeakMap<object, boolean>()
  // Contextually typed by CCDPClient, whose declarations carry the documented signatures.
  const client: CCDPClient = {
    enabledPlatforms,
    enabledVersions,
    connect(popup, options = {}) {
      // The client generates the ID, as the carried protocol (REQ-POPUP-ID-02); each is fresh.
      const connection = PopupConnection.connect(popup, {
        ...options,
        // Prefetch, the first destination, keeps its opener (`COOP: unsafe-none`).
        keepsOpener: true,
        connectionId: crypto.randomUUID(),
        allowedPopupOrigins: popupOrigins,
      })
      windowless.set(connection, !popup.opened && !PopupWindow.supported)
      return connection
    },
    new(conn, platformId, ledgerId, operationDomain, transactionData, ceremonyVersion) {
      // A connection constructed elsewhere may carry any value; only a canonical UUID runs.
      const id = conn.connectionId
      if (typeof id !== 'string' || !isCeremonyId(id))
        throw new TypeError('Invalid ceremony selection')
      const selection = select(platformId, operationDomain, transactionData, ceremonyVersion)
      const notaryAddress = snapshotNotaryAddress(ledgerId)
      const made = windowless.get(conn)
      if (lend && (made ?? !PopupWindow.supported)) {
        // The system browser runs on the handoff's ledger, so another one here would go unused.
        if (notaryAddress !== snapshotNotaryAddress(lend.options.ledger))
          throw new TypeError('Ledger differs from the handoff ledger')
        // A blocked anchor's navigation would replace this page: closing cancels it. One `connect`
        // did not make may hold a window, and stays its creator's to close.
        if (made) void conn.close().catch(() => {})
        return requestingCeremony(lend, selection)
      }
      // REQ-HANDOFF-04: a popup that fails here goes on as a handoff, without another tap.
      const handoff =
        lend && notaryAddress === snapshotNotaryAddress(lend.options.ledger)
          ? handingOff(conn, lend, selection)
          : undefined
      const run = popupCeremony(conn, selection, notaryAddress)
      return handoff ? handoff(run) : run
    },
  }
  /**
   * A popup run over `conn`: `new`'s where no handoff applies, and the Handoff Document's own,
   * which runs even where the engine says the browser is embedded (REQ-HANDOFF-09).
   */
  function popupCeremony<P extends PlatformId>(
    conn: PopupConnection<Message>,
    selection: Selection<P>,
    notaryAddress: string,
  ): Ceremony<P> {
    const id = conn.connectionId
    if (liveIds.has(id)) throw new TypeError('Ceremony ID is already live')
    const { platformId, version, operationDomain, transactionData } = selection
    const input = { notaryAddress, platformId, version, operationDomain, transactionData }
    const run = new ClientCeremony(id, conn, input, config, () => {
      liveIds.delete(id)
    })
    liveIds.add(id)
    return run
  }
  /** Platform admission, version selection and input bounds, as `new` applies them. */
  function select<P extends PlatformId>(
    platformId: P,
    operationDomain: Uint8Array,
    transactionData: Uint8Array,
    ceremonyVersion?: SupportedCeremonyVersion<P>,
  ): Selection<P> {
    if (!enabledPlatforms.includes(platformId)) throw new TypeError('Invalid ceremony selection')
    const version = selectVersion(enabledVersions(platformId), ceremonyVersion)
    if (!isFixedBytes(operationDomain, OPERATION_DOMAIN_BYTES))
      throw new TypeError('Operation domain must be 32 bytes')
    if (
      !(transactionData instanceof Uint8Array) ||
      transactionData.length > MAX_TRANSACTION_DATA_BYTES
    )
      throw new TypeError('Invalid transaction bytes')
    return { platformId, version, operationDomain, transactionData }
  }
  /** The handoff's view of this client; the Handoff Document runs on the configured ledger. */
  const lend: HandoffClient | undefined = handoff && {
    options: handoff,
    select,
    clientId: (platform) => config.platforms[platform].clientId,
    connect: (popup, options) => client.connect(popup, options),
    run: (conn, s) => popupCeremony(conn, s, snapshotNotaryAddress(handoff.ledger)),
  }
  return { client: Object.freeze(client), lend }
}

/** An omitted version selects the highest compatible one. */
function selectVersion<V>(available: readonly V[], requested: V | undefined): V {
  const version = requested === undefined ? available[available.length - 1] : requested
  if (!available.includes(version)) throw new TypeError('Unsupported ceremony version')
  return version
}

/** Read the notary address once; later replacement of the method cannot affect the run. */
function snapshotNotaryAddress(ledgerId: LedgerId): string {
  if (!ledgerId || typeof ledgerId.notaryAddress !== 'function')
    throw new TypeError('Missing notary address')
  const notaryAddress = ledgerId.notaryAddress()
  if (!isOrigin(notaryAddress)) throw new TypeError('Invalid notary origin')
  return notaryAddress
}
