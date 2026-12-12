import { type ConnectionEnd, type Message, type PopupConnection, PopupError } from '@libid/popup'
import { route } from '../../assets/keys.js'
import { CeremonyError } from '../../errors.js'
import {
  type CeremonyEvent,
  type CoreEvent,
  EventFeed,
  failureEvent,
  isCoreEvent,
  now,
  type OperationEvent,
  type StageEvent,
} from '../../events.js'
import {
  AUTHORIZATION_NONCE_BYTES,
  deriveAuthorizationDigest,
  deriveCodeChallenge,
  deriveCodeVerifier,
} from '../../platforms/authorization.js'
import {
  assembleResult,
  ceremonyFor,
  type IdentityResult,
  type PlatformId,
  platforms,
  type SupportedCeremonyVersion,
} from '../../platforms/index.js'
import { ccdpError } from '../failure.js'
import {
  CeremonyFailed,
  EventMessage,
  IdentityProof,
  type ProveIdentity,
  UserDenied,
} from '../index.js'
import { oauthState, prefetchFragment } from '../navigation.js'
import { messages } from '../uiMessages.js'
import type { CeremonyConfig } from './config.js'

/** One ceremony over a caller-supplied connection; the application owns the window. */
export interface Ceremony<P extends PlatformId = PlatformId> {
  /**
   * Initial CCDP Prefetch URL, including the private ceremony navigation fragment; for a handoff
   * from the start, the Handoff Link's page (a run that goes on as one keeps its Prefetch URL).
   */
  readonly launchUrl: string
  /** Subscribe to advisory events. Returns an unsubscribe function; listener exceptions do not fail the run. */
  onEvent(listener: (event: CeremonyEvent) => void): () => void
  /** Subscribe to the sequential UI projection, including terminal status and error text. */
  onStage(listener: (event: StageEvent) => void): () => void
  /**
   * Start once; resolve accepted/denied output, or reject connection loss and technical failures.
   * Aborting `signal` rejects with status `closed`: a popup run stops as `connection.close()`
   * stops it, closing the connection; a handoff ends as the person's Cancel ends it.
   */
  proveUserIdentity(signal?: AbortSignal): Promise<IdentityResult<P>>
}

/** Validated `new` arguments; byte inputs are read only while deriving the digest. */
interface CeremonyInput<P extends PlatformId> {
  notaryAddress: string
  platformId: P
  version: SupportedCeremonyVersion<P>
  operationDomain: Uint8Array
  transactionData: Uint8Array
}

/** Ordering violations only; other handler failures keep their own, possibly localized, text. */
const sequenceError = (reason: string) => new Error(`Invalid ceremony sequence: ${reason}`)

/** The CCDP messages a run receives. */
type Inbound = EventMessage | IdentityProof | UserDenied | CeremonyFailed

/** A channel's current run, as the channel sees it. */
interface Run {
  ended(end: ConnectionEnd): void
  receive(message: Inbound): void
}

/**
 * One connection's CCDP message handlers, registered at its first run and routed to its current
 * run. Late traffic stays decodable, and dropped, without retaining a finished run's inputs.
 */
class CeremonyChannel {
  /** Connections belong to the application's popup package, so channels are found beside them. */
  static readonly #channels = new WeakMap<PopupConnection<Message>, CeremonyChannel>()
  #run: Run | null = null
  readonly #remove: (() => void)[] = []

  private constructor(private readonly connection: PopupConnection<Message>) {}

  /** Subscribe once per connection. A pending closed promise must not retain every past run. */
  static of(connection: PopupConnection<Message>): CeremonyChannel {
    const existing = CeremonyChannel.#channels.get(connection)
    if (existing) return existing
    const channel = new CeremonyChannel(connection)
    CeremonyChannel.#channels.set(connection, channel)
    void connection.closed.then((end) => {
      CeremonyChannel.#channels.delete(connection)
      channel.#unlisten()
      channel.#run?.ended(end)
    })
    return channel
  }

  /** Install routes only on start. A partial registration can be retried by the next run. */
  listen(): void {
    if (this.#remove.length) return
    try {
      for (const type of [EventMessage, IdentityProof, UserDenied, CeremonyFailed])
        this.#remove.push(
          this.connection.on(type, (message: Inbound) => this.#run?.receive(message)),
        )
    } catch (error) {
      this.#unlisten()
      throw error
    }
  }

  attach(run: Run): void {
    this.#run = run
  }

  detach(run: Run): void {
    if (this.#run === run) this.#run = null
  }

  #unlisten(): void {
    for (const remove of this.#remove.splice(0)) remove()
  }
}

export class ClientCeremony<P extends PlatformId> implements Ceremony<P> {
  readonly launchUrl: string
  private state: 'new' | 'prefetch' | 'oauth' | 'proving' | 'done' = 'new'
  /** The operation whose platform refusal the CCDP reported as an expired authorization. */
  private expiredIn: string | undefined
  private readonly feed = new EventFeed()
  private readonly observations = new Set<string>()
  private proofWorkStarted = false
  private readonly platform: P
  private readonly version: SupportedCeremonyVersion<P>
  private readonly platformEvents: readonly CoreEvent[]
  private readonly authorizationNonce = crypto.getRandomValues(
    new Uint8Array(AUTHORIZATION_NONCE_BYTES),
  )
  private readonly authorizationDigest: Uint8Array
  private readonly request: ProveIdentity
  private authorizationUrl: string
  private readonly prefetchUrl: string
  private readonly ccdpOrigin: string
  private readonly bridgeOrigin: string
  private readonly fragment: URLSearchParams
  private result: PromiseWithResolvers<IdentityResult<P>> | undefined
  /** Aborted as the run finishes, letting go of the caller's signal. */
  private readonly settled = new AbortController()
  private readonly channel: CeremonyChannel
  private startFailure: CeremonyError | undefined

  constructor(
    id: string,
    private readonly connection: PopupConnection<Message>,
    input: CeremonyInput<P>,
    config: CeremonyConfig,
    private readonly releaseId: () => void,
  ) {
    this.platform = input.platformId
    const platformConfig = config.platforms[this.platform]
    this.version = input.version
    // Deriving here, before `new` returns, makes later caller mutation irrelevant.
    const digest = deriveAuthorizationDigest({
      operationDomain: input.operationDomain,
      transactionData: input.transactionData,
      authorizationNonce: this.authorizationNonce,
      platformCeremonyVersion: this.version,
    })
    this.authorizationDigest = digest
    const platformCeremony = ceremonyFor(this.platform, this.version)
    this.platformEvents = platformCeremony.events
    const codeVerifier = platformCeremony.pkce
      ? deriveCodeVerifier(digest, this.authorizationNonce)
      : null
    this.authorizationUrl = platformCeremony.buildAuthorizationUrl({
      clientId: platformConfig.clientId,
      redirectUri: config.redirectUri,
      state: oauthState(id),
      authorizationDigest: digest,
      codeChallenge: codeVerifier === null ? null : deriveCodeChallenge(codeVerifier),
    })
    this.request = {
      type: 'prove-identity',
      platformId: this.platform,
      platformCeremonyVersion: this.version,
      clientId: platformConfig.clientId,
      redirectUri: config.redirectUri,
      codeVerifier,
      notaryAddress: input.notaryAddress,
      ...(platformConfig.clientCredential === undefined
        ? {}
        : { clientCredential: platformConfig.clientCredential }),
    }
    this.ccdpOrigin = config.ccdpOrigin
    this.bridgeOrigin = new URL(config.redirectUri).origin
    this.prefetchUrl = config.ccdpOrigin + route('prefetch')
    this.fragment = prefetchFragment(id, this.platform, this.version)
    this.launchUrl = `${this.prefetchUrl}#${this.fragment}`
    Object.defineProperty(this, 'launchUrl', { writable: false })
    // An ending before start still frees the ID and informs observers.
    this.channel = CeremonyChannel.of(connection)
    this.channel.attach(this)
  }

  ended(end: ConnectionEnd): void {
    this.fail(
      end.outcome === 'failed'
        ? new PopupError(end.code)
        : new CeremonyError(this.interruptedEvent(), messages.connectionEnded, {
            status: 'closed',
          }),
    )
  }

  onEvent(listener: (event: CeremonyEvent) => void): () => void {
    return this.state === 'done' ? () => {} : this.feed.onEvent(listener)
  }

  onStage(listener: (event: StageEvent) => void): () => void {
    return this.state === 'done' ? () => {} : this.feed.onStage(listener)
  }

  private emit(event: OperationEvent): void {
    this.feed.emit({ ...event, status: 'active' })
  }

  private receiveEvent({ type: _type, ...event }: EventMessage): void {
    const attributes = event.instrumentation?.attributes
    if (
      this.state === 'proving' &&
      this.connection.peerOrigin === this.ccdpOrigin &&
      event.event === 'platform-refusal' &&
      attributes?.reason === 'authorization-expired'
    )
      this.expiredIn = typeof attributes.operation === 'string' ? attributes.operation : undefined
    if (event.event === 'prefetch-dispatch') this.prefetched(event)
    else if (event.event === 'prover') this.proverReady(event)
    else {
      if (isCoreEvent(event.event)) this.observe(event.event, event.phase)
      this.emit(event)
    }
  }

  /** Prefetch readiness releases the one-shot authorization navigation. */
  private prefetched(event: OperationEvent): void {
    this.expect('prefetch')
    this.expectCcdp()
    if (event.phase !== 'finished') throw sequenceError('Invalid prefetch readiness')
    this.state = 'oauth'
    const url = this.authorizationUrl
    this.authorizationUrl = ''
    this.emit(event)
    if (this.state !== 'oauth') return
    this.emit({ event: 'authorization', phase: 'started', timestamp: now() })
    if (this.state === 'oauth')
      void this.connection
        .navigateAway(url)
        .catch((error) => this.fail(this.failure(error, 'authorization')))
  }

  private proverReady(event: OperationEvent): void {
    this.expect('oauth')
    // The request carries the code verifier, which the Bridge's Callback must never hold.
    this.expectCcdp()
    if (event.phase !== 'started') throw sequenceError('Invalid prover readiness')
    this.state = 'proving'
    // Readiness processing precedes observers; no subscription is needed to start proving.
    this.connection.send({ ...this.request })
    this.emit(event)
  }

  /** Readiness and results count only from a CCDP document; the Bridge is also an admitted popup origin. */
  private expectCcdp(): void {
    if (this.connection.peerOrigin !== this.ccdpOrigin)
      throw sequenceError('Message from outside the CCDP')
  }

  /** Core observations must fit the run's state and platform, once each, started before finished. */
  private observe(event: CoreEvent, phase: OperationEvent['phase']): void {
    if (event === 'authorization') {
      if (this.connection.peerOrigin !== this.bridgeOrigin)
        throw sequenceError('Authorization observation from outside the Bridge')
    } else this.expectCcdp()
    if (event === 'authorization' || event === 'prover-fallback') {
      this.expect('oauth')
      if (event === 'authorization' && phase !== 'finished')
        throw sequenceError('Invalid authorization observation')
    } else {
      this.expect('proving')
      if (!this.platformEvents.includes(event))
        throw sequenceError('Event does not apply to platform')
      this.proofWorkStarted = true
    }
    const key = `${event}/${phase ?? ''}`
    if (this.observations.has(key)) throw sequenceError('Duplicate core occurrence')
    if (
      phase === 'finished' &&
      event !== 'authorization' &&
      !this.observations.has(`${event}/started`)
    )
      throw sequenceError('Core finish precedes start')
    this.observations.add(key)
  }

  /** One CCDP message for this run; a failure in handling it fails the run. */
  receive(message: Inbound): void {
    if (this.state === 'new' || this.state === 'done') return
    try {
      if (message.type === 'event') this.receiveEvent(message)
      else if (message.type === 'identity-proof') this.receiveProof(message)
      else if (message.type === 'user-denied') this.receiveDenial()
      else
        this.fail(
          new CeremonyError(message.event, message.message, {
            ...(this.expiredIn === message.event && { reason: 'authorization-expired' }),
          }),
        )
    } catch (error) {
      this.fail(error)
    }
  }

  private receiveProof(message: IdentityProof): void {
    this.expect('proving')
    this.expectCcdp()
    const result = assembleResult(
      this.platform,
      this.version,
      message,
      this.request.clientId,
      this.authorizationNonce,
      this.authorizationDigest,
    )
    this.finish(
      { event: 'prover', phase: 'finished', status: 'completed', timestamp: now() },
      result,
    )
  }

  private receiveDenial(): void {
    this.expect('proving')
    this.expectCcdp()
    if (this.proofWorkStarted) throw sequenceError('Denial after proof work began')
    this.finish({ status: 'denied', timestamp: now() }, { status: 'denied' })
  }

  private expect(state: typeof this.state): void {
    if (this.state !== state) throw sequenceError('Unexpected ceremony message')
  }

  proveUserIdentity(signal?: AbortSignal): Promise<IdentityResult<P>> {
    if (signal !== undefined && !(signal instanceof AbortSignal))
      return Promise.reject(new TypeError('Invalid signal'))
    if (this.startFailure) {
      const failure = this.startFailure
      this.startFailure = undefined
      return Promise.reject(failure)
    }
    if (this.state !== 'new') return Promise.reject(new Error('Ceremony is one-shot'))
    this.state = 'prefetch'
    const result = Promise.withResolvers<IdentityResult<P>>()
    this.result = result
    const cancel = () => {
      this.fail(
        new CeremonyError(this.interruptedEvent(), messages.cancelled, {
          status: 'closed',
          cause: signal?.reason,
        }),
      )
      // Stopping a run is closing its connection: none outlives a cancelled run.
      void this.connection.close().catch(() => {})
    }
    if (signal?.aborted) {
      cancel()
      return result.promise
    }
    signal?.addEventListener('abort', cancel, { signal: this.settled.signal })
    try {
      this.channel.listen()
    } catch {
      this.fail(new Error(messages.connectionInitializationFailed))
      return result.promise
    }
    this.emit({ event: 'prefetch-dispatch', phase: 'started', timestamp: now() })
    if (this.state === 'prefetch')
      void this.connection
        .navigate(this.prefetchUrl, this.fragment)
        .catch((error) => this.fail(ccdpError(error, 'prefetch-dispatch')))
    return result.promise
  }

  /** The operation a failure interrupts. */
  private interruptedEvent(): string {
    if (this.state === 'new' || this.state === 'prefetch') return 'prefetch-dispatch'
    // Once the return reached Callback, the Prover is what is still pending.
    const returned =
      this.observations.has('authorization/finished') || this.observations.has('prover-fallback/')
    return this.state === 'oauth' && !returned ? 'authorization' : 'prover'
  }

  private fail(error: unknown): void {
    if (this.state === 'done') return
    const failure = this.failure(error, this.interruptedEvent())
    if (this.state === 'new') this.startFailure = failure
    this.finish(failureEvent(failure), failure)
  }

  /**
   * A failure of `event` in CCDP text. The platform's window lost during authorization names the
   * platform, and how to recover where its login page isolates the window.
   */
  private failure(error: unknown, event: string): CeremonyError {
    const lost = error instanceof PopupError && error.code === 'popup-unavailable'
    if (!lost || event !== 'authorization') return ccdpError(error, event)
    const { platform } = this
    const text = messages.windowLost(
      messages.platformNames[platform],
      platforms[platform].loginIsolatesWindow,
    )
    return new CeremonyError(event, text, { cause: error })
  }

  /** Release the run before its one terminal update, then settle with the captured resolvers. */
  private finish(
    event: Exclude<CeremonyEvent, { status: 'active' }>,
    outcome: IdentityResult<P> | CeremonyError,
  ): void {
    const result = this.result
    this.channel.detach(this)
    this.state = 'done'
    this.releaseId()
    this.observations.clear()
    this.request.codeVerifier = null
    this.authorizationUrl = ''
    this.authorizationNonce.fill(0)
    this.authorizationDigest.fill(0)
    this.result = undefined
    this.settled.abort()
    this.feed.emit(event)
    if (outcome instanceof CeremonyError) result?.reject(outcome)
    else result?.resolve(outcome)
  }
}
