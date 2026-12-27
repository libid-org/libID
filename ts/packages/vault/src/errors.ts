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
  /** No such key in this vault, no such unlock method, or the passkey presented is another one. */
  | 'not-found'
  /** Passkey prompt was declined, timed out, or the authenticator holds no matching credential. */
  | 'cancelled'
  /** Browser, origin, algorithm, or authenticator lacks required WebCrypto or WebAuthn support. */
  | 'unsupported'
  /** The password does not open the lock. */
  | 'wrong-password'
  /**
   * This one unlock method does not open the lock any more, but others still may. The passkey gave
   * another secret than when it was set up, as one may on another device, the browser lost the key it
   * keeps next to the password, or what is stored of the method was changed. Offer another method,
   * never `wipe()`.
   */
  | 'method-failed'
  /** The lock is protected, and has to be unlocked first. */
  | 'locked'
  /** Protection was requested on a lock that is already protected. */
  | 'protected'
  /**
   * The lock is not protected yet: there is nothing to unlock, and its vaults sign nothing with the
   * keys they store. With `requireProtection` they store none either, but for passkeys.
   */
  | 'unprotected'
  /** The only unlock method left cannot be removed. */
  | 'last-method'
  /**
   * The protected lock this `Lock` object opened is gone from storage: wiped, evicted, set up
   * again, or tampered with. Close it, tell the user, and call `Lock.open()` again. What took its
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

/** Has `run` say `code` instead of `corrupted`, for what is no damage to the lock as a whole. */
export async function insteadOfCorrupted<T>(
  code: VaultErrorCode,
  message: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (cause) {
    if (!(cause instanceof VaultError && cause.code === 'corrupted')) throw cause
    throw new VaultError(code, message, { cause })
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
