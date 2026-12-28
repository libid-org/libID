import type { ProveIdentity } from '../ccdp/index.js'
import type { OperationEvent } from '../events.js'
import type { PlatformId, platforms, SupportedCeremonyVersion } from './index.js'

/** A string exactly where platform `P`'s ceremony declares PKCE, otherwise null. */
type CodeVerifier<P extends PlatformId> = P extends PlatformId
  ? (typeof platforms)[P]['versions'][SupportedCeremonyVersion<P>]['pkce'] extends true
    ? string
    : null
  : never

/** A new code for the same request. */
export interface RenewedCode {
  credential: string
  /** Its age now, in milliseconds. */
  age(): number
}

/** Replaces a short-lived code that ran out before it was sent. */
export interface CodeRenewal {
  /** Whether the admitted code is too old to send. */
  needed(): boolean
  /**
   * Ask the person for a new code for the same request, once `ready` resolves. `setupStarted` is
   * when the token session's setup began, on the `performance.now` clock, and `signal` aborts when
   * a session is lost. Downloads are paused from the person's press on, until `releaseDownloads`.
   */
  renew(options: {
    setupStarted: number
    ready: Promise<unknown>
    signal: AbortSignal
  }): Promise<RenewedCode>
}

/** Per-run inputs and one event producer shared by the Prover page and platform provers. */
export interface ProverContext<P extends PlatformId = PlatformId> {
  request: ProveIdentity
  /** The admitted OAuth return's credential: an authorization code or an ID token. */
  credential: string
  /** The credential's age now, in milliseconds: at least how long this page has run. */
  credentialAge(): number
  codeVerifier: CodeVerifier<P>
  /** The schedule selected by the platform version, shared with its built asset profile. */
  tokenFirst: boolean
  /** Null where the platform's codes live long or its Callback handles no renewed return. */
  renewal: CodeRenewal | null
  signal: AbortSignal
  emit(event: OperationEvent): void
  /**
   * Stop the profile's later downloads, keeping their bytes, before a short-lived code's token
   * session opens, so the session has the link to itself.
   */
  pauseDownloads(): void
  /**
   * Continue the paused downloads. Idempotent; a prover calls it once the token session's request
   * was answered or waits for a new code, and on every exit.
   */
  releaseDownloads(): void
}
