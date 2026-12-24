import { type Bytes, copyBytes, equalBytes, wipeBytes } from './bytes.js'
import type { Connection } from './connection.js'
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

interface HeldUnlock {
  readonly wrappingPublicKey: WrappingPublicKey
  readonly credentialId: Bytes
  readonly salt: Bytes
  readonly wrappedP256PrivateKey: Bytes
  readonly privateKey: WrappingPrivateKey
}

/**
 * Per-context in-memory unlock state shared by a `Vault` instance and all of its `Scope`s.
 * Never persisted or broadcast; zeroing the held ML-KEM seed on `lock()`, `close()`, or header change.
 */
export class Unlock {
  #held: HeldUnlock | undefined
  #credentialId: Bytes | undefined

  /** Unlock credential id observed in this context's last header read or write. */
  get credentialId(): Bytes | undefined {
    return this.#credentialId
  }

  /** Stores unwrapped private material for a protected header in this context only. */
  hold(
    header: HeaderRecord & { readonly protection: UnlockProtection },
    privateKey: WrappingPrivateKey,
  ): void {
    this.#wipeHeld()
    this.#credentialId = header.protection.credentialId
    this.#held = {
      wrappingPublicKey: header.wrappingPublicKey,
      credentialId: header.protection.credentialId,
      salt: header.protection.salt,
      wrappedP256PrivateKey: header.protection.wrappedP256PrivateKey,
      privateKey,
    }
  }

  /** Locks this context and zeroes any in-memory secret material. */
  lock(): void {
    this.#wipeHeld()
  }

  /**
   * Reconciles in-memory unlock state against the latest `header` read from IndexedDB.
   * - Updates the cached unlock credential id for gesture-safe `unlock()`.
   * - If this context is unlocked and detects that `wrappingPublicKey` was swapped while keeping
   *   the same protection material (`credentialId`, `salt`, or `wrappedP256PrivateKey`), fails
   *   closed with `corrupted` immediately before any new key can be sealed to an attacker's key.
   * - Drops and zeroes held secrets if another context wiped or re-protected the vault.
   */
  see(header: HeaderRecord | undefined): void {
    const held = this.#held
    if (
      held !== undefined &&
      header?.protection.kind === UNLOCK_KIND &&
      !equalWrappingPublicKey(held.wrappingPublicKey, header.wrappingPublicKey) &&
      (equalBytes(held.credentialId, header.protection.credentialId) ||
        equalBytes(held.salt, header.protection.salt) ||
        equalBytes(held.wrappedP256PrivateKey, header.protection.wrappedP256PrivateKey))
    ) {
      this.#wipeHeld()
      this.#credentialId = undefined
      throw corrupted('header.wrappingPublicKey was modified while protection remained unchanged')
    }
    this.#credentialId =
      header?.protection.kind === UNLOCK_KIND ? header.protection.credentialId : undefined
    if (this.#heldFor(header) === undefined) {
      this.#wipeHeld()
    }
  }

  /** Clears the cached credential id after a failed header read so `unlock()` re-reads before prompting. */
  forgetCredential(): void {
    this.#credentialId = undefined
  }

  isUnlocked(header: HeaderRecord | undefined): boolean {
    return this.#heldFor(header) !== undefined
  }

  /**
   * Acquires a short-lived lease over the wrapping private material for `header`.
   * - Unprotected mode: transiently decrypts the ML-KEM seed under the non-extractable AES key and wipes it on `release()`.
   * - Protected mode: returns a view over this context's unlocked material, or throws `locked`.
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
 * Unlocks this context with at most one passkey prompt started synchronously before any await.
 * Never mutates storage; fails closed on tampering or mismatched credentials.
 */
export async function unlockVault(connection: Connection, unlock: Unlock): Promise<void> {
  const asked = unlock.credentialId
  if (asked === undefined) {
    await readHeaderInto(connection, unlock)
    throw new VaultError('not-found', 'The vault has no unlock passkey to unlock')
  }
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
  unlock.hold(protectedHeader, privateKey)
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
