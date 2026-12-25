export type VaultErrorCode =
  /** Retryable infrastructure fault (IndexedDB I/O, quota, WebCrypto generation, write contention, focus timeout). */
  | 'unavailable'
  /** Stored data is malformed, tampered with, or fails decryption/verification. Vault fails closed and never repairs. */
  | 'corrupted'
  /**
   * Something in storage was written by a newer Vault, such as another tab that has been updated, or
   * the app before a rollback. Nothing is damaged: have the user reload or update, never wipe.
   */
  | 'incompatible'
  /** No such key in this scope, no such unlock method, or the passkey presented is another one. */
  | 'not-found'
  /** Passkey prompt was declined, timed out, or the authenticator holds no matching credential. */
  | 'cancelled'
  /** Browser, origin, algorithm, or authenticator lacks required WebCrypto or WebAuthn support. */
  | 'unsupported'
  /** The password does not unlock the vault. */
  | 'wrong-password'
  /** Operation requires unlocking a protected vault first. */
  | 'locked'
  /** Protection was requested on a vault that is already protected. */
  | 'protected'
  /**
   * The vault is not protected yet: it signs nothing with the keys it stores and has nothing to
   * unlock, and with `requireProtection` it stores no key either.
   */
  | 'unprotected'
  /** The only unlock method left cannot be removed. */
  | 'last-method'
  /**
   * The protected vault this `Vault` object opened is gone from storage: wiped, evicted, set up
   * again, or tampered with. Close it, tell the user, and call `Vault.open()` again. What took its
   * place is reported as `corrupted` or `incompatible` instead if it cannot be read.
   */
  | 'replaced'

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
