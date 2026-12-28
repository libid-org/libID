import {
  accept,
  closeWindow,
  currentWindow,
  type Message,
  type PopupConnection,
} from '@libid/popup'
import { journalEvent } from '../../assets/journal.js'
import { profileKey, route } from '../../assets/keys.js'
import {
  claimRootWorker,
  drainJournal,
  pauseDownloads,
  releaseDownloads,
  remainingDownloads,
} from '../../assets/registration.js'
import {
  type CeremonyEvent,
  EventFeed,
  failureEvent,
  isCoreEvent,
  now,
  type OperationEvent,
} from '../../events.js'
import { deriveCodeChallenge } from '../../platforms/authorization.js'
import type { CodeRenewal } from '../../platforms/context.js'
import {
  ceremonyFor,
  type PlatformCeremonyVersion,
  type PlatformId,
  type SupportedCeremonyVersion,
} from '../../platforms/index.js'
import { acceptReturn } from '../../platforms/oauthReturn.js'
import { type ProverResult, proverFor } from '../../platforms/provers.js'
import { ccdpError, endError, reportFailure } from '../failure.js'
import { EventMessage, IdentityProof, ProveIdentity } from '../index.js'
import { type CeremonyId, oauthState, readProver } from '../navigation.js'
import { takeOpener } from '../openerNote.js'
import { messages, popupErrorMessages } from '../uiMessages.js'
import { isTooOld, renewAuthorization } from './renewAuthorization.js'
import { loadTiming } from './timing.js'
import { eventView, failView } from './ui.js'

type ProverState =
  | { phase: 'connecting' | 'ready'; input: ReturnType<typeof readProver> }
  | { phase: 'proving' | 'ended' }

/** Accept the private callback fragment, run the selected prover and deliver one terminal result. */
export async function startProver(fragment: string): Promise<void> {
  const entered = performance.now()
  try {
    const popup = currentWindow(fragment, { scope: '/' })
    const input = readProver(`#${popup.fragment}`)
    // Popup reports the isolation hop just before it releases this page to the fallback.
    const hop = { leaving: false }
    const connection = accept(popup, {
      connectionId: input.ceremonyId,
      allowedApplicationOrigins: [input.applicationOrigin],
      isolationFallbackUrl: location.origin + route('prover/fallback'),
      onDiagnostic: ({ code }) => {
        if (code === 'isolation-fallback') hop.leaving = true
      },
    })
    await new ProverDocument(connection, input, hop, entered).start()
  } catch (error) {
    const failure = ccdpError(error, 'prover')
    reportFailure(undefined, failure)
    failView(messages.returnToApplication(failure.message))
    window.close()
  }
}

/** Owns readiness, the one-shot OAuth capture and its admission, local UI/feed, and proof delivery. */
class ProverDocument {
  private readonly feed = new EventFeed()
  private readonly ui = eventView(this.feed)
  private readonly controller = new AbortController()
  private state: ProverState
  private readonly ceremonyId: CeremonyId

  constructor(
    private readonly connection: PopupConnection<Message>,
    input: ReturnType<typeof readProver>,
    private readonly hop: { readonly leaving: boolean },
    private readonly entered: number,
  ) {
    this.state = { phase: 'connecting', input }
    this.ceremonyId = input.ceremonyId
  }

  /** Aborted once the run ends, retiring the work it started. */
  private get signal(): AbortSignal {
    return this.controller.signal
  }

  private get ended(): boolean {
    return this.signal.aborted
  }

  async start(): Promise<void> {
    try {
      this.connection.on(ProveIdentity, (request) => {
        void this.prove(request).catch((error) => this.fail(error))
      })
      // The fallback document continues this ceremony; leaving still ends this run, releasing its capture.
      void this.connection.closed.then((end) => {
        if (end.outcome === 'closed' && this.hop.leaving) {
          if (!this.ended) this.cleanup()
        } else {
          this.fail(endError(end, messages.proverClosed))
        }
      })
      const isolated =
        crossOriginIsolated &&
        typeof SharedArrayBuffer !== 'undefined' &&
        typeof Worker !== 'undefined'
      // When already isolated this document will not hop to fallback; claim root control while
      // connecting, deferring any rejection until the connection is ready to report it.
      const claiming = isolated ? claimRootWorker(this.signal) : undefined
      claiming?.catch(() => {})
      await this.connection.ready
      const connected = performance.now()
      if (this.ended) return
      if (!isolated) throw new Error(popupErrorMessages['isolation-unavailable'])
      await claiming
      if (this.ended) return
      if (this.state.phase !== 'connecting') throw new Error(messages.invalidProvingRequest)
      this.state.phase = 'ready'
      if (location.pathname === route('prover/fallback'))
        this.emit({ event: 'prover-fallback', timestamp: performance.timeOrigin })
      this.emit({
        event: 'prover',
        phase: 'started',
        timestamp: now(),
        instrumentation: {
          attributes: {
            ...loadTiming(this.entered),
            'connection-ms': connected - this.entered,
          },
        },
      })
    } catch (error) {
      this.fail(error)
    }
  }

  private async prove(request: ProveIdentity): Promise<void> {
    if (this.ended) return
    const prover = proverFor(request.platformId, request.platformCeremonyVersion)
    if (this.state.phase !== 'ready' || !prover) throw new Error(messages.invalidProvingRequest)
    const { input } = this.state
    this.state = { phase: 'proving' }
    // Every prover starts from an admitted return, before loading it or using the network.
    const accepted = acceptReturn(prover.platformId, prover.version, request, {
      state: oauthState(input.ceremonyId),
      oauthReturn: input.oauthReturn,
    })
    if (accepted === null) return this.deny()
    const profile = profileKey(prover.platformId, prover.version)
    void this.observeDownloads(profile)
    // Once per pause, and no pause after the run: nothing would release it.
    let released = false
    let over = false
    const pause = () => {
      if (over) return
      released = false
      pauseDownloads(profile)
    }
    const release = () => {
      if (!released) releaseDownloads(profile)
      released = true
    }
    const { progressWeights, tokenFirst } = ceremonyFor(prover.platformId, prover.version)
    try {
      this.ui.trackProof(progressWeights)
    } catch {
      /* Presentation cannot prevent proof execution. */
    }
    const module = await prover.load()
    this.signal.throwIfAborted()
    // A wrong wall clock can make the code older than it is, never younger than this page.
    const { returnedAt = Infinity } = input
    const credentialAge = () => Math.max(Date.now() - returnedAt, performance.now())
    try {
      const result = await module.prove({
        request,
        ...accepted,
        credentialAge,
        tokenFirst,
        renewal: this.renewalOf(prover.platformId, prover.version, request, input, {
          age: credentialAge,
          pauseDownloads: pause,
        }),
        signal: this.signal,
        emit: (event) => this.emit(event),
        pauseDownloads: pause,
        releaseDownloads: release,
      })
      await this.deliver(result)
    } finally {
      over = true
    }
  }

  /** Null where the platform's codes live long, or its Callback handles no renewed return. */
  private renewalOf<P extends PlatformId>(
    platformId: P,
    version: SupportedCeremonyVersion<P>,
    request: ProveIdentity,
    { returnedAt, applicationOrigin }: ReturnType<typeof readProver>,
    run: { age(): number; pauseDownloads(): void },
  ): CodeRenewal | null {
    const { renewal }: PlatformCeremonyVersion = ceremonyFor(platformId, version)
    const { clientId, redirectUri, codeVerifier } = request
    if (!renewal || returnedAt === undefined || codeVerifier === null) return null
    const lifetimeMs = renewal.codeLifetimeSeconds * 1000
    return {
      needed: () => isTooOld(run.age(), lifetimeMs),
      renew: async (options) => {
        const code = await renewAuthorization({
          ...options,
          ...run,
          platform: messages.platformNames[platformId],
          site: new URL(applicationOrigin).host,
          lifetimeMs,
          view: this.ui,
          authorizationUrl: (state) =>
            renewal.buildAuthorizationUrl({
              clientId,
              redirectUri,
              state,
              codeChallenge: deriveCodeChallenge(codeVerifier),
            }),
          accept: (oauthReturn, state) =>
            acceptReturn(platformId, version, request, { state, oauthReturn })?.credential ?? null,
        })
        if (code === null) {
          this.deny()
          this.signal.throwIfAborted()
          throw new Error(messages.authorizationDeclined)
        }
        return code
      },
    }
  }

  /**
   * How long Prefetch's downloads ran on after proving began. Proving overlaps them, so this
   * bounds, not measures, the wait they caused. Retrievals lost before proving, as with a
   * stopped worker, are `missing`; the Prover fetches them itself, untimed. `download-ms` is how
   * long the root worker took from Prefetch's dispatch until every download settled.
   */
  private async observeDownloads(profile: string): Promise<void> {
    const started = performance.now()
    try {
      const { pending, missing, took, crs } = await remainingDownloads(profile, this.signal)
      const remaining = pending ? performance.now() - started : 0
      this.emit({
        event: 'asset-download',
        timestamp: now(),
        instrumentation: {
          // With anything missing the wait is unknown, never zero.
          attributes: {
            pending,
            missing,
            ...crs,
            ...(missing ? {} : { 'remaining-ms': remaining }),
            ...(!missing && took !== undefined && { 'download-ms': took }),
          },
        },
      })
      // A stall can outlive Prefetch. Forward its journal entry here if proving is still
      // active. On early exit the next Prefetch can collect outstanding entries.
      const worker = missing && navigator.serviceWorker?.controller
      if (worker && !this.ended) {
        for (const mark of await drainJournal(worker, this.signal)) this.emit(journalEvent(mark))
      }
    } catch {
      /* Observation loss cannot alter proving. */
    }
  }

  private deny(): void {
    this.connection.send({ type: 'user-denied' })
    this.endPage({ status: 'denied', timestamp: now() })
  }

  private async deliver(result: ProverResult): Promise<void> {
    if (this.ended) return
    const message = IdentityProof.decode({ type: 'identity-proof', ...result })
    try {
      await this.ui.finishProof()
    } catch {
      /* Presentation cannot prevent proof delivery. */
    }
    if (this.ended) return
    this.connection.send(message)
    this.cleanup()
    // Queue the proof before retiring this endpoint. The Application may only read it
    // once visible again. Neither posting nor closing acknowledges delivery.
    void this.connection.close().catch(() => {})
    this.ui.delivered()
  }

  private emit(event: OperationEvent): void {
    if (this.ended) return
    const message = EventMessage.decode({ type: 'event', ...event })
    try {
      this.connection.send(message)
    } catch (error) {
      if (isCoreEvent(event.event)) {
        this.fail(error)
        return
      }
      // Observation loss cannot alter proving.
    }
    this.feed.emit({ ...event, status: 'active' })
  }

  private fail(error: unknown): void {
    if (this.ended) return
    const failure = ccdpError(error, 'prover')
    reportFailure(this.connection, failure)
    this.endPage(failureEvent(failure))
  }

  /** A refused close leaves the endpoint available to the Application's next page. */
  private endPage(event: Extract<CeremonyEvent, { status: 'denied' | 'failed' | 'closed' }>): void {
    this.feed.emit(event)
    this.cleanup()
    void closeWindow()
  }

  /** Ending also aborts the prover and stops its UI; later observations are dropped. */
  private cleanup(): void {
    // Failure or leaving before ProveIdentity must release the OAuth capture just as execution does.
    this.state = { phase: 'ended' }
    this.ui.stop()
    this.controller.abort()
    // This page has its opener: nothing needs the way back any more.
    takeOpener(this.ceremonyId)
  }
}
