import type { ProveIdentity } from '../ccdp/index.js'
import type { OperationEvent } from '../events.js'
import type { PlatformId, platforms, SupportedCeremonyVersion } from './index.js'

/** A string exactly where platform `P`'s ceremony declares PKCE, otherwise null. */
type CodeVerifier<P extends PlatformId> = P extends PlatformId
  ? (typeof platforms)[P]['versions'][SupportedCeremonyVersion<P>]['pkce'] extends true
    ? string
    : null
  : never

/** Per-run inputs and one event producer shared by the Prover page and platform provers. */
export interface ProverContext<P extends PlatformId = PlatformId> {
  request: ProveIdentity
  /** The admitted OAuth return's credential: an authorization code or an ID token. */
  credential: string
  codeVerifier: CodeVerifier<P>
  /** The schedule selected by the platform version, shared with its built asset profile. */
  tokenFirst: boolean
  signal: AbortSignal
  emit(event: OperationEvent): void
  /**
   * Stop the profile's later downloads, keeping their bytes, before a short-lived code's token
   * session opens, so the session has the link to itself.
   */
  pauseDownloads(): void
  /**
   * Continue the paused downloads. Idempotent; a prover calls it once the token session's request
   * was answered, and on every exit before then.
   */
  releaseDownloads(): void
}
