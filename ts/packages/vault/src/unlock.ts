import { type Bytes, equalBytes, toBase64Url, wipeBytes } from './bytes.js'
import type { Connection } from './connection.js'
import { VaultError, type VaultErrorCode } from './errors.js'
import type { KeyTypeName } from './key-types.js'
import {
  PROTECTED_KIND,
  presentUnlockPasskey,
  stretchPassword,
  unwrapWrappingKey,
} from './protection.js'
import { passkeyIds, sameVault } from './records.js'
import { type Open, openDirect, openHybrid, type WrappingPrivateKey } from './seal.js'
import { clearAll, keepOrAddKeyRecord, putHeader, readHeader } from './storage.js'
import type {
  HeaderRecord,
  KeyRecord,
  ProtectedHeader,
  StoredUnlockMethod,
  UnlockIdentity,
  UnprotectedHeader,
} from './types.js'
import type { UnlockRequest } from './unlock-method.js'

const LOCKING_CODES: ReadonlySet<VaultErrorCode> = new Set([
  'corrupted',
  'incompatible',
  'replaced',
])

/** An unlock method the user presented, with the secret that opens it. */
export interface PresentedMethod {
  readonly vault: ProtectedHeader
  readonly method: StoredUnlockMethod
  /** Whether it is a passkey that is of no use without the vault. */
  readonly unlockOnly: boolean
  readonly secret: CryptoKey
}

interface Presented {
  /** Whether a stored method is the presented one. */
  readonly is: (method: StoredUnlockMethod) => boolean
  readonly unlockOnly: boolean
  readonly secret: CryptoKey | undefined
}

/**
 * What one `Vault` object knows about the header.
 *
 * The first protected vault seen is pinned by its wrapping public key: from then on every read and
 * write checks, inside its own transaction, that storage still holds that vault, and throws
 * `replaced` otherwise. Its unlock methods may change and are kept as last seen. An unlocked private
 * key belongs to the pinned vault and lives only in memory.
 */
export class Unlock {
  /** A part of every key id, and of the mark in every passkey that is a key. */
  readonly vaultName: string
  /** Relying party ID for passkeys that are created or picked. The others name their own. */
  readonly rpId: string
  readonly #connection: Connection
  readonly #requireProtection: boolean
  #pinned: ProtectedHeader | undefined
  #privateKey: WrappingPrivateKey | undefined
  /** Aborted by `lock()`: work started before it must not leave the vault unlocked. */
  #session = new AbortController()
  #unlocking: Promise<void> | undefined
  /** Passkeys that only unlock, and that this object created or that opened the vault. */
  readonly #ownPasskeys = new Set<string>()

  constructor(connection: Connection, vaultName: string, rpId: string, requireProtection = false) {
    this.#connection = connection
    this.vaultName = vaultName
    this.rpId = rpId
    this.#requireProtection = requireProtection
  }

  /** Signal of the current session, to pass to `adopt()` once the key is ready. */
  get session(): AbortSignal {
    return this.#session.signal
  }

  get pinned(): ProtectedHeader | undefined {
    return this.#pinned
  }

  get unlocked(): boolean {
    return this.#privateKey !== undefined
  }

  /**
   * Runs `body` in one transaction that first reads and checks the header, so nothing is read or
   * written under a header other than the pinned one. Once `session` has ended it pins nothing, as
   * that would bind this object to a vault it has not opened.
   */
  transact<T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction, header: HeaderRecord | undefined) => Promise<T>,
    session?: AbortSignal,
  ): Promise<T> {
    const check = async (tx: IDBTransaction) => {
      const header = await readHeader(tx)
      this.#connection.signal.throwIfAborted()
      if (!session?.aborted) this.#pin(header)
      return header
    }
    return this.#lockOnFailure(mode, check, body)
  }

  /** Reads and checks the header in a transaction of its own. */
  header(session?: AbortSignal): Promise<HeaderRecord | undefined> {
    return this.transact('readonly', async (_tx, header) => header, session)
  }

  /**
   * Erases everything, whatever state it is in, but throws `replaced` for a valid vault other than
   * the pinned one, and `incompatible` for one that only a newer build can read. Returns the erased
   * header if it was unlocked.
   */
  async wipe(): Promise<ProtectedHeader | undefined> {
    let erased = this.#privateKey && this.#pinned
    const check = async (tx: IDBTransaction) => {
      const header = await readHeader(tx).catch((error: unknown) => {
        if (error instanceof VaultError && error.code === 'corrupted') return undefined
        throw error
      })
      if (header) {
        this.#pin(header)
        erased &&= this.#pinned
      } else {
        this.lock()
      }
    }
    await this.#lockOnFailure('readwrite', check, async (tx) => clearAll(tx))
    this.reset()
    return erased
  }

  /**
   * Locks when storage, down to the database itself, turns out not to hold the vault the private
   * key opens. A transient `unavailable` says nothing about that, nor does a bad key record that
   * `body` comes across after `check`.
   */
  async #lockOnFailure<H, T>(
    mode: IDBTransactionMode,
    check: (tx: IDBTransaction) => Promise<H>,
    body: (tx: IDBTransaction, checked: H) => Promise<T>,
  ): Promise<T> {
    let sound = false
    try {
      return await this.#connection.transact(mode, async (tx) => {
        const checked = await check(tx)
        sound = true
        return body(tx, checked)
      })
    } catch (error) {
      if (!sound && error instanceof VaultError && LOCKING_CODES.has(error.code)) this.lock(error)
      throw error
    }
  }

  /** Pins the first protected vault; from then on throws `replaced` for any other. */
  #pin(header: HeaderRecord | undefined): void {
    if (this.#pinned && !sameVault(this.#pinned, header)) {
      throw new VaultError(
        'replaced',
        'The protected vault opened here is no longer in storage; reopen the vault to continue',
      )
    }
    if (header?.kind === PROTECTED_KIND) this.#pinned = header
  }

  /** Throws `unprotected` if `requireProtection` forbids storing a key under `header`. */
  assertMayStore(header: HeaderRecord | undefined): void {
    if (this.#requireProtection && header?.kind !== PROTECTED_KIND) {
      throw new VaultError('unprotected', 'The vault must be protected before it stores keys')
    }
  }

  /**
   * `assertMayStore()` ahead of any prompt. Returns `undefined` when no read is needed, so the
   * caller can keep its user gesture by not awaiting.
   */
  checkMayStore(): Promise<void> | undefined {
    if (!this.#requireProtection || this.#pinned) return undefined
    return this.header().then((header) => this.assertMayStore(header))
  }

  /**
   * Opens records read together with `header`, to sign with them. Throws `locked` while the vault is
   * locked, and `unprotected` before it is protected.
   */
  openFor(header: HeaderRecord): Open {
    return async (sealed, aad) => {
      this.#connection.signal.throwIfAborted()
      if (header.kind === 'none') {
        throw new VaultError('unprotected', 'The vault must be protected before it signs')
      }
      if (!this.#privateKey) throw new VaultError('locked', 'The vault is locked')
      return openHybrid(this.#privateKey, header.wrappingPublicKey)(sealed, aad)
    }
  }

  /** Opens records of an unprotected vault, for `protect()` to re-seal them. */
  openUnprotected({ key }: UnprotectedHeader): Open {
    const open = openDirect(key)
    return async (sealed, aad) => {
      this.#connection.signal.throwIfAborted()
      return open(sealed, aad)
    }
  }

  /** Pins the header `protect()` just committed, and unlocks it unless `session` was locked meanwhile. */
  adopt(header: ProtectedHeader, privateKey: WrappingPrivateKey, session: AbortSignal): void {
    this.#pinned ??= header
    this.#hold(privateKey, session)
  }

  /** Every change of the pinned vault ends the session, so a live session's key belongs to it. */
  #hold(privateKey: WrappingPrivateKey, session: AbortSignal): void {
    if (session.aborted || this.#privateKey) wipeBytes(privateKey.mlKemSecretKey)
    else this.#privateKey = privateKey
  }

  /**
   * Unlocks with at most one passkey prompt, started before any await when a vault is pinned.
   * Already unlocked, it only checks the header; concurrent calls share one prompt.
   */
  unlock(request: UnlockRequest): Promise<void> {
    const prompts = request.type === 'passkey'
    // A prompt may still be open although a password unlocked the vault meanwhile.
    if (prompts && this.#unlocking && !this.#privateKey) return this.#unlocking
    const { session } = this
    const unlocking = this.#unlock(request, session)
      .catch((error: unknown) => {
        session.throwIfAborted()
        throw error
      })
      .finally(() => {
        if (this.#unlocking === unlocking) this.#unlocking = undefined
      })
    if (prompts) this.#unlocking = unlocking
    return unlocking
  }

  async #unlock(request: UnlockRequest, session: AbortSignal): Promise<void> {
    if (this.#privateKey || !this.#pinned) await this.header(session)
    session.throwIfAborted()
    // Also when a `protect()` finished during that read.
    if (this.#privateKey) return
    this.#hold(await this.open(await this.present(request, session)), session)
    session.throwIfAborted()
  }

  /** Unwraps the private key with a method the user presented. */
  async open({ vault, method, unlockOnly, secret }: PresentedMethod): Promise<WrappingPrivateKey> {
    const privateKey = await unwrapWrappingKey(secret, vault, method)
    if (unlockOnly) this.own(method)
    return privateKey
  }

  /** Records that a passkey is there to unlock the vault, and for nothing else. */
  own(identity: UnlockIdentity): void {
    if (identity.type === 'passkey') this.#ownPasskeys.add(toBase64Url(identity.credentialId))
  }

  /**
   * Whether a passkey is known to be there to unlock the vault, and for nothing else. Storage does
   * not tell: an edited header can name any passkey of the user's, and whoever else accepts a
   * signing key still does once the vault is gone.
   */
  owns(credentialId: Bytes): boolean {
    return this.#ownPasskeys.has(toBase64Url(credentialId))
  }

  /**
   * Asks for a passkey, or stretches the password, and finds the unlock method it belongs to.
   * Starts a passkey prompt before any await when the pinned header has a passkey.
   */
  async present(request: UnlockRequest, signal: AbortSignal): Promise<PresentedMethod> {
    // Without a passkey to ask for at once, go by the current header: it may have one by now.
    const known = passkeyIds(this.#pinned?.methods ?? [])
    if (request.type === 'password' || known.length === 0) await this.header(signal)
    signal.throwIfAborted()
    const pinned = this.#pinned
    if (!pinned) throw notProtected()
    const presented =
      request.type === 'password'
        ? await presentPassword(pinned, request.password)
        : await this.#presentPasskey(pinned, signal)
    await this.header(signal)
    signal.throwIfAborted()
    // Another context may have changed the methods meanwhile.
    const vault = this.#pinned
    if (!vault) throw notProtected()
    const method = vault.methods.find(presented.is)
    if (!method) {
      throw notUnlockedBy(request.type)
    }
    if (!presented.secret) {
      throw new VaultError('unsupported', 'The authenticator returned no PRF result')
    }
    return { vault, method, unlockOnly: presented.unlockOnly, secret: presented.secret }
  }

  async #presentPasskey(pinned: ProtectedHeader, signal: AbortSignal): Promise<Presented> {
    const passkeys = pinned.methods.filter((method) => method.type === 'passkey')
    // One prompt asks for passkeys of one relying party.
    const { rpId } = passkeys.find((method) => method.rpId === this.rpId) ?? passkeys[0] ?? {}
    if (rpId === undefined) throw noSuchMethod('passkey')
    const ids = passkeyIds(passkeys.filter((method) => method.rpId === rpId))
    try {
      const { credentialId, unlockOnly, secret } = await presentUnlockPasskey(ids, pinned.id, {
        vaultName: this.vaultName,
        rpId,
        signal,
      })
      return {
        is: (method) => method.type === 'passkey' && equalBytes(method.credentialId, credentialId),
        unlockOnly,
        secret,
      }
    } catch (error) {
      signal.throwIfAborted()
      // A passkey of a vault wiped elsewhere may be gone: say `replaced` rather than `cancelled`.
      // Otherwise this makes the next prompt offer passkeys added elsewhere.
      if (error instanceof VaultError && error.code === 'cancelled') await this.header(signal)
      throw error
    }
  }

  /**
   * Commits `method`, which opens `vault`, and the key its passkey is, if any; returns that as
   * stored. A new password replaces the one before, and a passkey itself.
   */
  addMethod(
    vault: ProtectedHeader,
    method: StoredUnlockMethod,
    key?: KeyRecord<KeyTypeName>,
  ): Promise<KeyRecord<KeyTypeName> | undefined> {
    return this.#changeMethods((current) => {
      // This object may have wiped the vault and protected another one meanwhile.
      if (!sameVault(vault, current)) throw notUnlockedBy(method.type)
      return [...current.methods.filter((other) => !isReplacedBy(other, method)), method]
    }, key)
  }

  /** Removes the unlock method `is` picks, and returns it. */
  async removeMethod(is: (method: StoredUnlockMethod) => boolean): Promise<StoredUnlockMethod> {
    let removed: StoredUnlockMethod | undefined
    await this.#changeMethods(({ methods }) => {
      if (!this.#privateKey) throw new VaultError('locked', 'The vault is locked')
      removed = methods.find(is)
      if (!removed) throw new VaultError('not-found', 'The vault has no such unlock method')
      if (methods.length === 1) {
        throw new VaultError('last-method', 'The only unlock method cannot be removed')
      }
      return methods.filter((method) => method !== removed)
    })
    return removed!
  }

  async #changeMethods(
    change: (current: ProtectedHeader) => readonly StoredUnlockMethod[],
    key?: KeyRecord<KeyTypeName>,
  ): Promise<KeyRecord<KeyTypeName> | undefined> {
    const { next, stored } = await this.transact('readwrite', async (tx, header) => {
      if (header?.kind !== PROTECTED_KIND) throw notProtected()
      const next = { ...header, methods: change(header) }
      putHeader(tx, next)
      return { next, stored: key && (await keepOrAddKeyRecord(tx, key, this.vaultName)) }
    })
    // Unless this object wiped the vault right after the commit.
    if (sameVault(this.#pinned, next)) this.#pinned = next
    return stored
  }

  /** Zeroes the private key, closes an open unlock prompt, and rejects unlocks in flight with `reason`. */
  lock(reason: unknown = new VaultError('cancelled', 'The vault was locked meanwhile')): void {
    if (this.#privateKey) wipeBytes(this.#privateKey.mlKemSecretKey)
    this.#privateKey = undefined
    this.#unlocking = undefined
    const session = this.#session
    this.#session = new AbortController()
    session.abort(reason)
  }

  /** Forgets the pinned header, once this object itself wiped the vault, and on close. */
  reset(reason?: unknown): void {
    this.lock(reason)
    this.#pinned = undefined
  }
}

function isReplacedBy(old: StoredUnlockMethod, added: StoredUnlockMethod): boolean {
  return old.type === 'passkey'
    ? added.type === 'passkey' && equalBytes(old.credentialId, added.credentialId)
    : added.type === 'password'
}

async function presentPassword({ methods }: ProtectedHeader, password: Bytes): Promise<Presented> {
  const method = methods.find(({ type }) => type === 'password')
  if (method?.type !== 'password') throw noSuchMethod('password')
  return {
    is: ({ salt }) => equalBytes(salt, method.salt),
    unlockOnly: false,
    secret: await stretchPassword(password, method),
  }
}

function notUnlockedBy(type: StoredUnlockMethod['type']): VaultError {
  return new VaultError('not-found', `The presented ${type} does not unlock the vault`)
}

function noSuchMethod(type: StoredUnlockMethod['type']): VaultError {
  return new VaultError('not-found', `The vault has no ${type} to unlock with`)
}

function notProtected(): VaultError {
  return new VaultError('unprotected', 'The vault is not protected')
}
