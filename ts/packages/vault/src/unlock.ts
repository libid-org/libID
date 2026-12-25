import { type Bytes, copyBytes, equalBytes, wipeBytes } from './bytes.js'
import { type Connection, closedError } from './connection.js'
import { VaultError } from './errors.js'
import {
  equalUnlockProtection,
  type PresentedUnlock,
  presentUnlockPasskey,
  UNLOCK_KIND,
  type UnlockProtection,
  unwrapWrappingKey,
} from './protection.js'
import { corrupted } from './readers.js'
import {
  equalWrappingPublicKey,
  openSealed,
  unwrapUnprotectedMlKemSeed,
  type WrappingPrivateKey,
  type WrappingPrivateKeyLease,
  type WrappingPublicKey,
} from './seal.js'
import { KEYS_STORE, META_STORE, readHeader } from './storage.js'
import type { HeaderRecord } from './types.js'

interface ObservedProtectedHeader {
  readonly wrappingPublicKey: WrappingPublicKey
  readonly protection: UnlockProtection
}

interface HeldUnlock {
  readonly wrappingPublicKey: WrappingPublicKey
  readonly protection: UnlockProtection
  readonly privateKey: WrappingPrivateKey
}

/**
 * Per-context in-memory unlock state shared by a `Vault` instance and all of its `Scope`s.
 * Never persisted or broadcast; zeroes the held ML-KEM seed on `lock()`, `close()`, or header change.
 */
export class Unlock {
  #held: HeldUnlock | undefined
  #observedProtected: ObservedProtectedHeader | undefined
  #lockEpoch = 0
  #headerEpoch = 0
  #closed = false

  /** Unlock credential id observed in this context's last protected header read or write. */
  get credentialId(): Bytes | undefined {
    return this.#observedProtected?.protection.credentialId
  }

  /** Monotonic counter incremented ONLY on explicit `lock()` and `close()`. */
  get lockEpoch(): number {
    return this.#lockEpoch
  }

  /** Monotonic counter incremented whenever observed protected-header state changes or tamper fires. */
  get headerEpoch(): number {
    return this.#headerEpoch
  }

  /**
   * Stores unwrapped private material for a protected header in this context only.
   * - When `expectedHeaderEpoch` is provided (from `unlockVault()`), rejects stale completions
   *   after a concurrent `wipe()` / `protect()` / tamper without touching newer `#held` or
   *   `#observedProtected`, and on a stale `lockEpoch` wipes only the obsolete secret without
   *   disturbing a newer successful unlock.
   * - When `expectedHeaderEpoch` is omitted (from `protectVault()`), always records the newly
   *   committed protected header even if `lock()` raced during `protect()`.
   */
  hold(
    header: HeaderRecord & { readonly protection: UnlockProtection },
    privateKey: WrappingPrivateKey,
    expectedLockEpoch: number,
    expectedHeaderEpoch?: number,
  ): void {
    if (this.#closed) {
      wipeBytes(privateKey.mlKemSeed)
      throw closedError()
    }
    if (expectedHeaderEpoch !== undefined) {
      if (this.#headerEpoch !== expectedHeaderEpoch) {
        wipeBytes(privateKey.mlKemSeed)
        throw new VaultError('not-found', 'The vault changed while unlocking')
      }
      if (this.#lockEpoch !== expectedLockEpoch) {
        // Stale unlock lost a race to `lock()` (and possibly a newer `unlock()`): drop only this result.
        wipeBytes(privateKey.mlKemSeed)
        return
      }
      this.#wipeHeld()
      this.#held = {
        wrappingPublicKey: header.wrappingPublicKey,
        protection: header.protection,
        privateKey,
      }
      return
    }

    // `protectVault()` just committed a brand-new protected header.
    this.#observedProtected = {
      wrappingPublicKey: header.wrappingPublicKey,
      protection: header.protection,
    }
    this.#headerEpoch += 1
    if (this.#lockEpoch !== expectedLockEpoch) {
      wipeBytes(privateKey.mlKemSeed)
      this.#wipeHeld()
      return
    }
    this.#wipeHeld()
    this.#held = {
      wrappingPublicKey: header.wrappingPublicKey,
      protection: header.protection,
      privateKey,
    }
  }

  /** Locks this context, invalidates in-flight unlocks/protects, and zeroes any in-memory secret material. */
  lock(): void {
    this.#lockEpoch += 1
    this.#wipeHeld()
  }

  /** Permanently marks this unlock state closed and zeroes all in-memory secret material. */
  close(): void {
    this.#closed = true
    this.#lockEpoch += 1
    this.#headerEpoch += 1
    this.#wipeHeld()
    this.#observedProtected = undefined
  }

  /**
   * Synchronous tamper check verifying that `header` has not undergone partial modification
   * relative to a protected header previously observed by this context. Safe inside an open
   * IndexedDB `readwrite` transaction before mutating storage; wipes held secrets before throwing.
   */
  assertHeaderConsistent(header: HeaderRecord | undefined): void {
    if (this.#closed) throw closedError()
    const fault = this.#headerTamperFault(header)
    if (fault !== undefined) {
      this.#wipeHeld()
      this.#headerEpoch += 1
      throw corrupted(fault)
    }
  }

  /**
   * Reconciles in-memory state against the latest `header` read from IndexedDB.
   * - Remembers the full protected header across both locked and unlocked states.
   * - Catches partial tampering in any direction (`wrappingPublicKey` swapped while protection
   *   fields remain unchanged, `protection` altered or downgraded to `'none'` while
   *   `wrappingPublicKey` stays unchanged), wipes held secrets, keeps the observed fingerprint
   *   latched so subsequent calls keep failing closed, and throws `corrupted`.
   * - Drops and zeroes held secrets if another context wiped or legitimately re-protected the vault.
   */
  see(header: HeaderRecord | undefined): void {
    if (this.#closed) throw closedError()
    this.assertHeaderConsistent(header)

    const prev = this.#observedProtected
    if (header?.protection.kind === UNLOCK_KIND) {
      const sameProtected =
        prev !== undefined &&
        equalWrappingPublicKey(prev.wrappingPublicKey, header.wrappingPublicKey) &&
        equalUnlockProtection(prev.protection, header.protection)
      if (!sameProtected) {
        this.#observedProtected = {
          wrappingPublicKey: header.wrappingPublicKey,
          protection: header.protection,
        }
        this.#headerEpoch += 1
      }
    } else if (prev !== undefined) {
      this.#observedProtected = undefined
      this.#headerEpoch += 1
    }

    if (this.#heldFor(header) === undefined) {
      this.#wipeHeld()
    }
  }

  /**
   * Called when `readHeader()` itself rejects with `corrupted` (e.g. an unparseable header in
   * storage): wipes held unlock material and invalidates in-flight unlocks while preserving the
   * `#observedProtected` tamper fingerprint. Transient `unavailable` errors never call this.
   */
  onCorruptedHeader(): void {
    if (this.#closed) return
    this.#wipeHeld()
    this.#headerEpoch += 1
  }

  isUnlocked(header: HeaderRecord | undefined): boolean {
    return this.#heldFor(header) !== undefined
  }

  /**
   * Acquires a short-lived lease over the wrapping private material for `header`.
   * - Unprotected mode: transiently decrypts the ML-KEM seed under the non-extractable AES key and wipes it on `release()`.
   * - Protected mode: returns a copy of this context's unlocked material (wiped on `release()`), or throws `locked`.
   */
  async wrappingPrivateKey(header: HeaderRecord): Promise<WrappingPrivateKeyLease> {
    if (this.#closed) throw closedError()
    if (header.protection.kind === 'none') {
      const { p256PrivateKey, mlKemWrapKey, mlKemIv, wrappedMlKemSeed } = header.protection
      const mlKemSeed = await openSealed(
        () =>
          unwrapUnprotectedMlKemSeed(
            header.v,
            header.wrappingPublicKey,
            mlKemWrapKey,
            mlKemIv,
            wrappedMlKemSeed,
          ),
        'header.protection.wrappedMlKemSeed does not decrypt',
      )
      return {
        p256PrivateKey,
        mlKemSeed,
        release: () => wipeBytes(mlKemSeed),
      }
    }

    const held = this.#heldFor(header)
    if (held === undefined) throw new VaultError('locked', 'The vault is locked')
    const snapshot = copyBytes(held.privateKey.mlKemSeed)
    return {
      p256PrivateKey: held.privateKey.p256PrivateKey,
      mlKemSeed: snapshot,
      release: () => wipeBytes(snapshot),
    }
  }

  #headerTamperFault(header: HeaderRecord | undefined): string | undefined {
    const prev = this.#observedProtected
    if (prev === undefined || header === undefined) return undefined
    const samePk = equalWrappingPublicKey(prev.wrappingPublicKey, header.wrappingPublicKey)
    if (header.protection.kind !== UNLOCK_KIND) {
      if (samePk) {
        return 'header.protection was downgraded while wrappingPublicKey remained unchanged'
      }
      return undefined
    }
    if (samePk) {
      if (!equalUnlockProtection(prev.protection, header.protection)) {
        return 'header.protection was modified while wrappingPublicKey remained unchanged'
      }
      return undefined
    }
    if (
      equalBytes(prev.protection.credentialId, header.protection.credentialId) ||
      equalBytes(prev.protection.salt, header.protection.salt) ||
      equalBytes(prev.protection.wrappedP256PrivateKey, header.protection.wrappedP256PrivateKey) ||
      equalBytes(prev.protection.wrappedMlKemSeed, header.protection.wrappedMlKemSeed)
    ) {
      return 'header.wrappingPublicKey was modified while protection remained unchanged'
    }
    return undefined
  }

  #heldFor(header: HeaderRecord | undefined): HeldUnlock | undefined {
    const held = this.#held
    return held !== undefined &&
      header !== undefined &&
      header.protection.kind === UNLOCK_KIND &&
      equalWrappingPublicKey(held.wrappingPublicKey, header.wrappingPublicKey) &&
      equalUnlockProtection(held.protection, header.protection)
      ? held
      : undefined
  }

  #wipeHeld(): void {
    if (this.#held !== undefined) {
      wipeBytes(this.#held.privateKey.mlKemSeed)
      this.#held = undefined
    }
  }
}

/**
 * Reads `meta/header` and reconciles `unlock` state without erasing prior tamper fingerprints on
 * read errors. Corrupted storage errors invalidate held unlock state via `Connection`'s callback.
 */
export async function readHeaderInto(
  connection: Connection,
  unlock: Unlock,
): Promise<HeaderRecord | undefined> {
  const header = await connection.transact([META_STORE, KEYS_STORE], 'readonly', readHeader)
  unlock.see(header)
  return header
}

/**
 * Unlocks this context with at most one passkey prompt started synchronously before any await
 * when the unlock credential id is cached. If another tab protected the vault since this instance
 * last read storage, refreshes the header once before prompting instead of failing with `not-found`.
 */
export async function unlockVault(connection: Connection, unlock: Unlock): Promise<void> {
  const startLockEpoch = unlock.lockEpoch
  let asked = unlock.credentialId
  if (asked === undefined) {
    const fresh = await readHeaderInto(connection, unlock)
    if (connection.closed) throw closedError()
    if (!fresh || fresh.protection.kind !== UNLOCK_KIND) {
      throw new VaultError('not-found', 'The vault has no unlock passkey to unlock')
    }
    asked = fresh.protection.credentialId
  }
  const headerEpoch = unlock.headerEpoch
  const pending = presentUnlockPasskey(asked)
  let presented: PresentedUnlock
  try {
    presented = await pending
  } catch (error) {
    if (error instanceof VaultError && error.code === 'cancelled') {
      await failIfReplaced(connection, unlock, asked, error)
    }
    throw error
  }
  const header = await readHeaderInto(connection, unlock)
  if (connection.closed) throw closedError()
  if (!header) {
    throw new VaultError('not-found', 'The vault is empty and has no unlock passkey')
  }
  if (header.protection.kind !== UNLOCK_KIND) {
    throw new VaultError('not-found', 'The vault is unprotected and has no unlock passkey')
  }
  if (!equalBytes(header.protection.credentialId, presented.credentialId)) {
    throw new VaultError('not-found', 'The presented passkey is not the vault unlock passkey')
  }
  if (presented.secret === undefined) {
    throw new VaultError('unsupported', 'The authenticator returned no PRF result')
  }
  const protectedHeader = { ...header, protection: header.protection }
  const privateKey = await unwrapWrappingKey(presented.secret, protectedHeader)
  if (connection.closed) {
    wipeBytes(privateKey.mlKemSeed)
    throw closedError()
  }
  unlock.hold(protectedHeader, privateKey, startLockEpoch, headerEpoch)
}

async function failIfReplaced(
  connection: Connection,
  unlock: Unlock,
  asked: Bytes,
  cause: VaultError,
): Promise<void> {
  await readHeaderInto(connection, unlock)
  if (connection.closed) throw closedError()
  const current = unlock.credentialId
  if (current === undefined || !equalBytes(current, asked)) {
    throw new VaultError(
      'not-found',
      'The unlock passkey named by the vault changed before the prompt completed',
      { cause },
    )
  }
}
