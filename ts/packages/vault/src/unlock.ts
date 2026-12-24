import { type Bytes, copyBytes, equalBytes, wipeBytes } from './bytes.js'
import { type Connection, closedError } from './connection.js'
import { VaultError } from './errors.js'
import {
  type PresentedUnlock,
  presentUnlockPasskey,
  UNLOCK_KIND,
  type UnlockProtection,
  unwrapWrappingKey,
} from './protection.js'
import { corrupted } from './readers.js'
import {
  equalWrappingPublicKey,
  unwrapUnprotectedMlKemSeed,
  type WrappingPrivateKey,
  type WrappingPrivateKeyLease,
  type WrappingPublicKey,
} from './seal.js'
import { KEYS_STORE, META_STORE, readHeader } from './storage.js'
import type { HeaderRecord } from './types.js'

interface ObservedProtectedHeader {
  readonly wrappingPublicKey: WrappingPublicKey
  readonly credentialId: Bytes
  readonly salt: Bytes
  readonly wrappedP256PrivateKey: Bytes
}

interface HeldUnlock {
  readonly wrappingPublicKey: WrappingPublicKey
  readonly privateKey: WrappingPrivateKey
}

/**
 * Per-context in-memory unlock state shared by a `Vault` instance and all of its `Scope`s.
 * Never persisted or broadcast; zeroes the held ML-KEM seed on `lock()`, `close()`, or header change.
 */
export class Unlock {
  #held: HeldUnlock | undefined
  #observedProtected: ObservedProtectedHeader | undefined
  #epoch = 0
  #closed = false

  /** Unlock credential id observed in this context's last protected header read or write. */
  get credentialId(): Bytes | undefined {
    return this.#observedProtected?.credentialId
  }

  /** Monotonic counter incremented on every `lock()`, `close()`, or header transition. */
  get epoch(): number {
    return this.#epoch
  }

  /**
   * Stores unwrapped private material for a protected header in this context only.
   * If `lock()` or `close()` occurred after `expectedEpoch` was captured, wipes the secret
   * immediately instead of re-unlocking a locked or closed context.
   */
  hold(
    header: HeaderRecord & { readonly protection: UnlockProtection },
    privateKey: WrappingPrivateKey,
    expectedEpoch: number,
  ): void {
    if (this.#closed) {
      wipeBytes(privateKey.mlKemSeed)
      throw closedError()
    }
    if (this.#epoch !== expectedEpoch) {
      wipeBytes(privateKey.mlKemSeed)
      return
    }
    this.#wipeHeld()
    this.#observedProtected = {
      wrappingPublicKey: header.wrappingPublicKey,
      credentialId: header.protection.credentialId,
      salt: header.protection.salt,
      wrappedP256PrivateKey: header.protection.wrappedP256PrivateKey,
    }
    this.#held = {
      wrappingPublicKey: header.wrappingPublicKey,
      privateKey,
    }
  }

  /** Locks this context, invalidates in-flight unlocks, and zeroes any in-memory secret material. */
  lock(): void {
    this.#epoch += 1
    this.#wipeHeld()
  }

  /** Permanently marks this unlock state closed and zeroes all in-memory secret material. */
  close(): void {
    this.#closed = true
    this.#epoch += 1
    this.#wipeHeld()
    this.#observedProtected = undefined
  }

  /**
   * Reconciles in-memory state against the latest `header` read from IndexedDB.
   * - Remembers protected header public fields across both locked and unlocked states.
   * - If `wrappingPublicKey` changes while any protection field (`credentialId`, `salt`, or
   *   `wrappedP256PrivateKey`) stays the same, wipes held secrets, keeps the observed fingerprint
   *   so subsequent calls keep failing closed, and throws `corrupted`.
   * - Drops and zeroes held secrets if another context wiped or legitimately re-protected the vault.
   */
  see(header: HeaderRecord | undefined): void {
    const prev = this.#observedProtected
    if (
      prev !== undefined &&
      header?.protection.kind === UNLOCK_KIND &&
      !equalWrappingPublicKey(prev.wrappingPublicKey, header.wrappingPublicKey) &&
      (equalBytes(prev.credentialId, header.protection.credentialId) ||
        equalBytes(prev.salt, header.protection.salt) ||
        equalBytes(prev.wrappedP256PrivateKey, header.protection.wrappedP256PrivateKey))
    ) {
      this.#epoch += 1
      this.#wipeHeld()
      throw corrupted('header.wrappingPublicKey was modified while protection remained unchanged')
    }

    if (header?.protection.kind === UNLOCK_KIND) {
      const sameProtected =
        prev !== undefined &&
        equalWrappingPublicKey(prev.wrappingPublicKey, header.wrappingPublicKey) &&
        equalBytes(prev.credentialId, header.protection.credentialId)
      if (!sameProtected) {
        this.#epoch += 1
        this.#observedProtected = {
          wrappingPublicKey: header.wrappingPublicKey,
          credentialId: header.protection.credentialId,
          salt: header.protection.salt,
          wrappedP256PrivateKey: header.protection.wrappedP256PrivateKey,
        }
      }
    } else if (prev !== undefined) {
      this.#epoch += 1
      this.#observedProtected = undefined
    }

    if (this.#heldFor(header) === undefined) {
      this.#wipeHeld()
    }
  }

  /** Clears cached observed header after a failed storage read. */
  forgetCredential(): void {
    this.#epoch += 1
    this.#wipeHeld()
    this.#observedProtected = undefined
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
    if (header.protection.kind === 'none') {
      const { p256PrivateKey, mlKemWrapKey, mlKemIv, wrappedMlKemSeed } = header.protection
      let mlKemSeed: Bytes
      try {
        mlKemSeed = await unwrapUnprotectedMlKemSeed(
          header.v,
          header.wrappingPublicKey,
          mlKemWrapKey,
          mlKemIv,
          wrappedMlKemSeed,
        )
      } catch (cause) {
        throw corrupted('header.protection.wrappedMlKemSeed does not decrypt', cause)
      }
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

  #heldFor(header: HeaderRecord | undefined): HeldUnlock | undefined {
    const held = this.#held
    return held !== undefined &&
      header !== undefined &&
      header.protection.kind === UNLOCK_KIND &&
      equalWrappingPublicKey(held.wrappingPublicKey, header.wrappingPublicKey)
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

/** Reads `meta/header` and reconciles `unlock` state; forgets cached credential id on storage error. */
export async function readHeaderInto(
  connection: Connection,
  unlock: Unlock,
): Promise<HeaderRecord | undefined> {
  let header: HeaderRecord | undefined
  try {
    header = await connection.transact([META_STORE, KEYS_STORE], 'readonly', readHeader)
  } catch (error) {
    unlock.forgetCredential()
    throw error
  }
  unlock.see(header)
  return header
}

/**
 * Unlocks this context with at most one passkey prompt started synchronously before any await
 * when the unlock credential id is cached. If another tab protected the vault since this instance
 * last read storage, refreshes the header once before prompting instead of failing with `not-found`.
 */
export async function unlockVault(connection: Connection, unlock: Unlock): Promise<void> {
  let asked = unlock.credentialId
  if (asked === undefined) {
    const fresh = await readHeaderInto(connection, unlock)
    if (!fresh || fresh.protection.kind !== UNLOCK_KIND) {
      throw new VaultError('not-found', 'The vault has no unlock passkey to unlock')
    }
    asked = fresh.protection.credentialId
  }
  const startEpoch = unlock.epoch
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
  unlock.hold(protectedHeader, privateKey, startEpoch)
}

async function failIfReplaced(
  connection: Connection,
  unlock: Unlock,
  asked: Bytes,
  cause: VaultError,
): Promise<void> {
  await readHeaderInto(connection, unlock)
  const current = unlock.credentialId
  if (current === undefined || !equalBytes(current, asked)) {
    throw new VaultError(
      'not-found',
      'The unlock passkey named by the vault changed before the prompt completed',
      { cause },
    )
  }
}
