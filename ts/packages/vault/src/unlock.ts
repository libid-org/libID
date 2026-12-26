import { type Bytes, equalBytes, toBase64Url, wipeBytes } from './bytes.js'
import type { Connection } from './connection.js'
import { VaultError, type VaultErrorCode } from './errors.js'
import {
  importPrfSecret,
  PROTECTED_KIND,
  presentUnlockPasskey,
  prfExtension,
  stretchPassword,
  unwrapWrappingKey,
} from './protection.js'
import { passkeyIds, sameLock } from './records.js'
import {
  type Open,
  openDirect,
  openHybrid,
  type Seal,
  sealDirect,
  sealHybrid,
  type WrappingPrivateKey,
} from './seal.js'
import { clearAll, putHeader, readHeader } from './storage.js'
import type {
  AlsoUnlock,
  HeaderRecord,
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
  readonly lock: ProtectedHeader
  readonly method: StoredUnlockMethod
  /** Whether it is a passkey that is of no use without the lock. */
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
 * What one `Lock` object knows about the header, shared by all of its `Vault`s.
 *
 * The first protected lock seen is pinned by its wrapping public key: from then on every read and
 * write checks, inside its own transaction, that storage still holds that lock, and throws
 * `replaced` otherwise. Its unlock methods may change and are kept as last seen. An unlocked private
 * key belongs to the pinned lock and lives only in memory.
 */
export class Unlock {
  /** Relying party ID for passkeys that are created or picked. The others name their own. */
  readonly rpId: string
  readonly #connection: Connection
  readonly #requireProtection: boolean
  #pinned: ProtectedHeader | undefined
  #privateKey: WrappingPrivateKey | undefined
  /** Aborted by `lock()`: work started before it must not leave the lock unlocked. */
  #session = new AbortController()
  #unlocking: Promise<void> | undefined
  /** Passkeys that only unlock, and that this object created or that opened the lock. */
  readonly #ownPasskeys = new Set<string>()

  constructor(connection: Connection, rpId: string, requireProtection = false) {
    this.rpId = rpId
    this.#connection = connection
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
   * that would bind this object to a lock it has not opened.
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
   * Erases everything, whatever state it is in, but throws `replaced` for a valid lock other than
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
   * Locks when storage, down to the database itself, turns out not to hold the lock the private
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

  /** Pins the first protected lock; from then on throws `replaced` for any other. */
  #pin(header: HeaderRecord | undefined): void {
    if (this.#pinned && !sameLock(this.#pinned, header)) {
      throw new VaultError(
        'replaced',
        'The protected lock opened here is no longer in storage; open the lock again to continue',
      )
    }
    if (header?.kind === PROTECTED_KIND) this.#pinned = header
  }

  /**
   * Seals a new key to `header`. Throws `unprotected` if `requireProtection` forbids that, which
   * leaves alone a key type with nothing to seal.
   */
  sealTo(header: HeaderRecord): Seal {
    if (header.kind !== 'none') return sealHybrid(header.wrappingPublicKey)
    if (!this.#requireProtection) return sealDirect(header.key)
    return async () => {
      throw new VaultError('unprotected', 'The lock must be protected before it stores keys')
    }
  }

  /**
   * Opens records read together with `header`, to sign with them. Throws `unprotected` until the
   * lock is protected, and `locked` while it is not unlocked.
   */
  openFor(header: HeaderRecord): Open {
    return async (sealed, aad) => {
      this.#connection.signal.throwIfAborted()
      if (header.kind === 'none') {
        throw new VaultError('unprotected', 'The lock must be protected before its keys sign')
      }
      if (!this.#privateKey) throw new VaultError('locked', 'The lock has to be unlocked first')
      return openHybrid(this.#privateKey, header.wrappingPublicKey)(sealed, aad)
    }
  }

  /** Opens records of an unprotected lock, for `protect()` to re-seal them. */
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

  /** Every change of the pinned lock ends the session, so a live session's key belongs to it. */
  #hold(privateKey: WrappingPrivateKey, session: AbortSignal): void {
    if (session.aborted || this.#privateKey) wipeBytes(privateKey.mlKemSecretKey)
    else this.#privateKey = privateKey
  }

  /**
   * Unlocks with at most one passkey prompt, started before any await when a lock is pinned.
   * Already unlocked, it only checks the header; concurrent calls share one prompt.
   */
  unlock(request: UnlockRequest): Promise<void> {
    const prompts = request.type === 'passkey'
    // A prompt may still be open although a password unlocked the lock meanwhile.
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

  /**
   * Runs `ask`, which prompts for the passkey `credentialId` to sign with, and has it unlock the
   * lock too: both, or this throws. Unlocked already, it only runs `ask`. Starts that before any
   * await when the pinned header has the passkey.
   */
  async unlockWith<T>(
    credentialId: Bytes,
    ask: (signal: AbortSignal, also?: AlsoUnlock) => Promise<T>,
  ): Promise<T> {
    const { session } = this
    const is = (method: StoredUnlockMethod) =>
      method.type === 'passkey' && equalBytes(method.credentialId, credentialId)
    if (!this.#privateKey && !this.#pinned?.methods.some(is)) await this.header(session)
    session.throwIfAborted()
    if (this.#privateKey) return ask(this.#connection.signal)
    if (!this.#pinned) throw notProtected()
    if (!this.#pinned.methods.some(is)) throw notUnlockedBy('passkey')
    const answer = await ask(session, {
      extension: prfExtension(this.#pinned.id),
      unlock: async (result) => {
        const secret = result === undefined ? undefined : await importPrfSecret(result)
        const presented = { is, unlockOnly: false, secret }
        this.#hold(await this.open(await this.#find(presented, 'passkey', session)), session)
      },
    })
    session.throwIfAborted()
    return answer
  }

  /** Unwraps the private key with a method the user presented. */
  async open({ lock, method, unlockOnly, secret }: PresentedMethod): Promise<WrappingPrivateKey> {
    const privateKey = await unwrapWrappingKey(secret, lock, method)
    if (unlockOnly) this.own(method)
    return privateKey
  }

  /** Records that a passkey is there to unlock the lock, and for nothing else. */
  own(identity: UnlockIdentity): void {
    if (identity.type === 'passkey') this.#ownPasskeys.add(toBase64Url(identity.credentialId))
  }

  /**
   * Whether a passkey is known to be there to unlock the lock, and for nothing else. Storage does
   * not tell: an edited header can name any passkey of the user's, and whoever else accepts a
   * signing key still does once the lock is gone.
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
    return this.#find(presented, request.type, signal)
  }

  /** Finds what the user presented among the unlock methods there are by now. */
  async #find(
    presented: Presented,
    type: StoredUnlockMethod['type'],
    signal: AbortSignal,
  ): Promise<PresentedMethod> {
    await this.header(signal)
    signal.throwIfAborted()
    // Another context may have changed the methods meanwhile.
    const lock = this.#pinned
    if (!lock) throw notProtected()
    const method = lock.methods.find(presented.is)
    if (!method) throw notUnlockedBy(type)
    if (!presented.secret) {
      throw new VaultError('unsupported', 'The authenticator returned no PRF result')
    }
    return { lock, method, unlockOnly: presented.unlockOnly, secret: presented.secret }
  }

  async #presentPasskey(pinned: ProtectedHeader, signal: AbortSignal): Promise<Presented> {
    const passkeys = pinned.methods.filter((method) => method.type === 'passkey')
    // One prompt asks for passkeys of one relying party.
    const { rpId } = passkeys.find((method) => method.rpId === this.rpId) ?? passkeys[0] ?? {}
    if (rpId === undefined) throw noSuchMethod('passkey')
    const ids = passkeyIds(passkeys.filter((method) => method.rpId === rpId))
    try {
      const { credentialId, unlockOnly, secret } = await presentUnlockPasskey(ids, pinned.id, {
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
      // A passkey of a lock wiped elsewhere may be gone: say `replaced` rather than `cancelled`.
      // Otherwise this makes the next prompt offer passkeys added elsewhere.
      if (error instanceof VaultError && error.code === 'cancelled') await this.header(signal)
      throw error
    }
  }

  /**
   * Commits `method`, which opens `lock`. A new password replaces the one before, and a passkey
   * itself.
   */
  addMethod(lock: ProtectedHeader, method: StoredUnlockMethod): Promise<void> {
    return this.#changeMethods((current) => {
      // This object may have wiped the lock and protected another one meanwhile.
      if (!sameLock(lock, current)) throw notUnlockedBy(method.type)
      return [...current.methods.filter((other) => !isReplacedBy(other, method)), method]
    })
  }

  /** Removes the unlock method `is` picks, and returns it. */
  async removeMethod(is: (method: StoredUnlockMethod) => boolean): Promise<StoredUnlockMethod> {
    let removed: StoredUnlockMethod | undefined
    await this.#changeMethods(({ methods }) => {
      if (!this.#privateKey) throw new VaultError('locked', 'The lock has to be unlocked first')
      removed = methods.find(is)
      if (!removed) throw new VaultError('not-found', 'The lock has no such unlock method')
      if (methods.length === 1) {
        throw new VaultError('last-method', 'The only unlock method cannot be removed')
      }
      return methods.filter((method) => method !== removed)
    })
    return removed!
  }

  async #changeMethods(
    change: (current: ProtectedHeader) => readonly StoredUnlockMethod[],
  ): Promise<void> {
    const next = await this.transact('readwrite', async (tx, header) => {
      if (header?.kind !== PROTECTED_KIND) throw notProtected()
      const next = { ...header, methods: change(header) }
      putHeader(tx, next)
      return next
    })
    // Unless this object wiped the lock right after the commit.
    if (sameLock(this.#pinned, next)) this.#pinned = next
  }

  /** Zeroes the private key, closes an open unlock prompt, and rejects unlocks in flight with `reason`. */
  lock(reason: unknown = new VaultError('cancelled', 'lock() was called meanwhile')): void {
    if (this.#privateKey) wipeBytes(this.#privateKey.mlKemSecretKey)
    this.#privateKey = undefined
    this.#unlocking = undefined
    const session = this.#session
    this.#session = new AbortController()
    session.abort(reason)
  }

  /** Forgets the pinned header, once this object itself wiped the lock, and on close. */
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
  return new VaultError('not-found', `The presented ${type} does not open the lock`)
}

function noSuchMethod(type: StoredUnlockMethod['type']): VaultError {
  return new VaultError('not-found', `The lock has no ${type} to unlock with`)
}

function notProtected(): VaultError {
  return new VaultError('unprotected', 'The lock is not protected')
}
