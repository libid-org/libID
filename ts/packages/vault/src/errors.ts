export type VaultErrorCode =
  /** Retryable infrastructure fault (IndexedDB I/O, quota, WebCrypto generation, write contention, focus timeout). */
  | 'unavailable'
  /** Stored data is malformed, tampered with, or fails decryption/verification. Vault fails closed and never repairs. */
  | 'corrupted'
  /** Storage was written by a newer format version or uses an unknown well-formed key type. */
  | 'incompatible'
  /** Key does not exist in this scope, or unlock credential is absent or no longer matches storage. */
  | 'not-found'
  /** Passkey prompt was declined, timed out, or the authenticator holds no matching credential. */
  | 'cancelled'
  /** Browser, origin, algorithm, or authenticator lacks required WebCrypto or WebAuthn support. */
  | 'unsupported'
  /** Operation requires unlocking a protected vault first. */
  | 'locked'
  /** Protection was requested on a vault that is already protected. */
  | 'protected'

/** Every domain and infrastructure failure reported by Vault. Branch on `code`; retry only when `retryable` is true. */
export class VaultError extends Error {
  override readonly name = 'VaultError'
  readonly code: VaultErrorCode
  readonly retryable: boolean

  constructor(code: VaultErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.retryable = code === 'unavailable'
  }
}

/**
 * Classifies an unexpected WebCrypto failure: preserves existing `VaultError`, maps
 * `NotSupportedError` to non-retryable `'unsupported'`, and maps other failures to `'unavailable'`.
 */
export function webCryptoError(message: string, cause: unknown): VaultError {
  if (cause instanceof VaultError) return cause
  if (cause instanceof DOMException && cause.name === 'NotSupportedError') {
    return new VaultError('unsupported', message, { cause })
  }
  return new VaultError('unavailable', message, { cause })
}
