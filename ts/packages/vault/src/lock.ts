import { type Bytes, copyBytes, equalBytes, toBase64Url, wipeBytes } from './bytes.js'
import { Changes } from './changes.js'
import { Connection } from './connection.js'
import { VaultError } from './errors.js'
import { newPasskeyKey, type PasskeyPart, presentPasskey } from './key-types/passkey.js'
import type { KeyTypeName } from './key-types.js'
import { protectedError, protectLock } from './protect.js'
import {
  createUnlockPasskey,
  createUnlockPassword,
  hasDevicePasskey,
  LOCK_ID_LENGTH,
  type NewUnlockMethod,
  PROTECTED_KIND,
  passkeySecret,
  prfExtension,
  rewrapPrivateKey,
  type UnlockSecret,
} from './protection.js'
import { createKeyRecord, isVaultName, MAX_VAULT_NAME_LENGTH, passkeyIds } from './records.js'
import { randomBytes } from './seal.js'
import { getKeyRecord } from './storage.js'
import type { KeyRecord, PasskeyIdentity, StoredUnlockMethod } from './types.js'
import { Unlock } from './unlock.js'
import { readUnlockMethod, type UnlockMethod, type UnlockRequest } from './unlock-method.js'
import { type KeyInfo, keyInfo, readPresented, Vault } from './vault.js'
import { forgetCredential, isRpId, prompt, secondPrompt } from './webauthn.js'

export interface OpenOptions {
  /**
   * Name of the IndexedDB database that holds the lock and its vaults. Another name is another lock,
   * with vaults of its own. Default: `'vault'`.
   */
  readonly name?: string
  /**
   * Refuse to store keys, with `unprotected`, until the lock is protected. Set it wherever
   * protection is part of the app's promise: storage may have been evicted, and what it says about
   * itself is not proof. Creating or adding a passkey then reads storage before its prompt until
   * this object has seen the lock protected. Default: `false`.
   */
  readonly requireProtection?: boolean
  /**
   * Relying party ID for new passkeys and for picking existing ones: a domain this page may use them
   * for. A passkey is bound to it for good, and works on every origin that may use it. It is
   * stored with each passkey, so those that are keys go on signing with another value here. But `unlock()`
   * asks for passkeys of this one if the lock has any, and only else for those of its first, and
   * existing passkeys are looked for under this one alone. Default: the host name of the page.
   */
  readonly rpId?: string
}

/** Public information about an unlock method; readable without unlocking. */
export type UnlockMethodInfo = {
  /** Identifies the method within its lock, for `removeUnlockMethod()`. */
  readonly id: string
} & (
  | {
      readonly type: 'passkey'
      /** The same as in the `KeyInfo` of the passkey if it is a key too. */
      readonly credentialId: Uint8Array<ArrayBuffer>
      /** Relying party ID it was created with. */
      readonly rpId: string
    }
  | { readonly type: 'password' }
)

/** What this browsing context can do with a lock: `empty` has no keys yet either. */
export type LockState = 'empty' | 'unprotected' | 'locked' | 'unlocked'

/**
 * Opens and closes the vaults behind it, all at once. One IndexedDB database holds the lock and the
 * keys of its vaults. They are encrypted under a non-extractable browser key until the lock is
 * protected, and cannot sign yet. From then on they are sealed post-quantum-resistantly to a hybrid
 * key pair (ECDH P-256 + ML-KEM-768 + AES-256-GCM) that only a passkey (WebAuthn PRF) or a password
 * opens.
 *
 * Once it has seen a protected lock, the object is bound to it: while storage holds anything
 * else, every call that reaches storage throws `replaced`, or `corrupted` or `incompatible` if that
 * cannot be read, and only a new `Lock` can use what is there. `wipe()` still erases a lock whose
 * header is missing or unreadable, and frees the object to start over; it fails like every other
 * call if the database itself does not open.
 */
export class Lock {
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock: Unlock

  private constructor(connection: Connection, changes: Changes, unlock: Unlock) {
    this.#connection = connection
    this.#changes = changes
    this.#unlock = unlock
  }

  /**
   * Opens the database of a lock, creating an empty one if there is none. Writes no header and no key.
   * Reads the header to pin a protected lock and cache its unlock credential for `unlock()`.
   * A lock with a corrupted header still opens so `wipe()` remains reachable.
   */
  static async open(options: OpenOptions = {}): Promise<Lock> {
    const { name, requireProtection, rpId } = readOpenOptions(options)
    if (!globalThis.crypto?.subtle) {
      throw new VaultError('unsupported', 'WebCrypto is only available on a secure origin')
    }
    const connection = new Connection(name)
    await connection.open()
    const lock = new Lock(
      connection,
      new Changes(name),
      new Unlock(connection, rpId, requireProtection),
    )
    try {
      await lock.#unlock.header()
    } catch (error) {
      if (!(error instanceof VaultError && error.code === 'corrupted')) {
        lock.close()
        throw error
      }
    }
    return lock
  }

  /**
   * Whether to propose a passkey kept by this device, without prompting. With `true` the user can
   * still decline, or turn out to have no passkey support after all, so offer a password too. With
   * `false` a passkey is unlikely to work but may: browsers on iOS 26.2 other than Safari always
   * said so. Leave a way to ask for one.
   */
  static hasDevicePasskey(): Promise<boolean> {
    return hasDevicePasskey()
  }

  /**
   * Returns the vault `name` behind this lock, which need not hold any key yet. Synchronous, without
   * I/O. A well-formed string of 1 to 1024 UTF-16 code units, chosen for good and the same on every
   * device: key ids and passkeys carry a hash of it. Apps that share an `rpId` need different names,
   * or `add()` takes a passkey of one for a key of the other.
   */
  vault(name: string): Vault {
    if (!isVaultName(name)) {
      throw new TypeError(
        `A vault name must be a well-formed string of 1 to ${MAX_VAULT_NAME_LENGTH} UTF-16 code units`,
      )
    }
    this.#connection.signal.throwIfAborted()
    return new Vault(name, this.#connection, this.#changes, this.#unlock)
  }

  /** Returns whether the lock is protected, and unlocked in this context. Never prompts. */
  async state(): Promise<LockState> {
    const header = await this.#unlock.header()
    if (!header) return 'empty'
    if (header.kind === 'none') return 'unprotected'
    return this.#unlock.unlocked ? 'unlocked' : 'locked'
  }

  /** How the lock can be unlocked, oldest first; empty while it is not protected. Never prompts. */
  async unlockMethods(): Promise<UnlockMethodInfo[]> {
    const header = await this.#unlock.header()
    if (header?.kind !== PROTECTED_KIND) return []
    return header.methods.map((method) => {
      const id = methodId(method)
      if (method.type === 'password') return { id, type: method.type }
      const { type, credentialId, rpId } = method
      return { id, type, credentialId: copyBytes(credentialId), rpId }
    })
  }

  /**
   * Protects an empty or unprotected lock with its first unlock method, and leaves this context
   * unlocked. Creates a hybrid wrapping key pair, re-seals the keys of all vaults outside any transaction, and
   * commits the header and the re-sealed keys in one strict transaction. A passkey prompt starts
   * before any await, so that this can run directly from a user gesture. Whatever fails, the lock
   * stays as it was, and another method can be tried. Returns the key if the passkey is one too.
   */
  async protect(
    method: UnlockMethod = { type: 'passkey' },
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const request = readUnlockMethod(method)
    try {
      const { signal } = this.#connection
      signal.throwIfAborted()
      const { session } = this.#unlock
      if (this.#unlock.pinned) {
        await this.#unlock.header()
        throw protectedError()
      }
      const id = randomBytes(LOCK_ID_LENGTH)
      return await this.#setUp(request, id, prompt, (secret, key) =>
        protectLock(this.#unlock, id, secret, session, key),
      )
    } finally {
      wipeRequest(request)
    }
  }

  /**
   * Adds a way to unlock a protected lock, or replaces its password. Asks for `current`, one the
   * lock already has, even while unlocked: a script on the page must not be able to add its own.
   * Two passkeys take two prompts. Leaves this context locked or unlocked as it was. Returns the
   * key if the added passkey is one too.
   */
  async addUnlockMethod(
    current: UnlockMethod,
    added: UnlockMethod,
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const from = readUnlockMethod(current)
    let to: UnlockRequest | undefined
    try {
      to = readUnlockMethod(added)
      const { signal } = this.#connection
      signal.throwIfAborted()
      const presented = await this.#unlock.present(from, signal)
      const { lock, method, secret } = presented
      // Before a passkey is created, or a password stretched, for nothing.
      wipeBytes((await this.#unlock.open(presented)).mlKemSecretKey)
      const ask = from.type === 'passkey' ? secondPrompt : prompt
      return await this.#setUp(to, lock.id, ask, async (created, key) => {
        const rewrapped = await rewrapPrivateKey(secret, lock, method, created)
        return this.#unlock.addMethod(lock, rewrapped, key)
      })
    } finally {
      wipeRequest(from)
      if (to) wipeRequest(to)
    }
  }

  /**
   * Removes an unlock method by its `id` from `unlockMethods()`. The lock must be unlocked. The last
   * method stays (`last-method`). Copies of the lock made earlier can still be opened with it.
   */
  async removeUnlockMethod(id: string): Promise<void> {
    if (typeof id !== 'string') throw new TypeError('id must be a string')
    const removed = await this.#unlock.removeMethod((method) => methodId(method) === id)
    this.#forgetOwn([removed])
    this.#changes.notify()
  }

  /**
   * Creates an unlock method of the lock `lockId` and has `store` commit it with its key, which
   * returns that as stored.
   */
  async #setUp(
    request: UnlockRequest,
    lockId: Bytes,
    ask: typeof prompt,
    store: (
      created: UnlockSecret,
      key: KeyRecord<KeyTypeName> | undefined,
    ) => Promise<KeyRecord<KeyTypeName> | undefined>,
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const { signal } = this.#connection
    const context = { rpId: this.#unlock.rpId, signal }
    const key = request.type === 'passkey' ? request.key : undefined
    const created: NewUnlockMethod =
      request.type === 'password'
        ? await createUnlockPassword(request.password)
        : key?.existing
          ? await this.#useExisting(key.vault, lockId, ask)
          : await createUnlockPasskey(request, lockId, context, ask)
    const { identity } = created
    let stored: KeyRecord<KeyTypeName> | undefined
    let record: KeyRecord<KeyTypeName> | undefined
    try {
      record =
        key &&
        created.key &&
        (await createKeyRecord('passkey', key.vault, key.label, created.key, sealNothing))
      stored = await store(created, record)
    } catch (error) {
      if (identity.type === 'passkey' && !key?.existing) {
        await this.#forgetUnused(identity, record)
      }
      signal.throwIfAborted()
      throw error
    }
    if (!key) this.#unlock.own(identity)
    this.#changes.notify()
    return stored && (keyInfo(stored) as KeyInfo<'passkey'>)
  }

  /** Has the user pick a passkey of `vault`, to unlock with and to store as a key. */
  async #useExisting(vault: string, lockId: Bytes, ask: typeof prompt): Promise<NewUnlockMethod> {
    const { rpId } = this.#unlock
    const context = { rpId, signal: this.#connection.signal }
    const presented = await presentPasskey(vault, context, prfExtension(lockId), ask)
    const secret = await passkeySecret(presented.identity, rpId, presented.prf)
    const stored = await readPresented(this.#unlock, vault, 'passkey', presented)
    const key = stored
      ? newPasskeyKey(stored.publicKey, stored as KeyRecord<'passkey'> & PasskeyPart)
      : await presented.complete()
    return { ...secret, key }
  }

  /** Has the browser forget the passkeys among `methods` that are known to be of no use now. */
  #forgetOwn(methods: readonly StoredUnlockMethod[]): void {
    for (const method of methods) {
      if (method.type !== 'passkey' || !this.#unlock.owns(method.credentialId)) continue
      forgetCredential(method.rpId, method.credentialId)
    }
  }

  /**
   * Has the browser forget a new unlock passkey once storage is seen not to name it. A failed
   * commit is no proof of that: a browser that lost its storage process midway may have saved it.
   */
  async #forgetUnused(
    { rpId, credentialId }: PasskeyIdentity,
    key?: KeyRecord<KeyTypeName>,
  ): Promise<void> {
    try {
      const named = await this.#unlock.transact('readonly', async (tx, header) => {
        const methods = header?.kind === PROTECTED_KIND ? header.methods : []
        return (
          passkeyIds(methods).some((id) => equalBytes(id, credentialId)) ||
          (key !== undefined && (await getKeyRecord(tx, key.vault, key.id)) !== undefined)
        )
      })
      if (named) return
    } catch {
      return
    }
    forgetCredential(rpId, credentialId)
  }

  /**
   * Unlocks this context, by default with the passkey. Takes at most one prompt, and none when it is
   * already unlocked; then a password is not checked either. Starts the prompt before any await once
   * this object has seen a passkey of the lock: after another tab adds the first one, only `state()`
   * or any other read shows it. Rejects with `cancelled` if `lock()` is called meanwhile. Unlocked
   * state lives only in memory for this context until `lock()` or `close()`.
   */
  async unlock(method: UnlockMethod = { type: 'passkey' }): Promise<void> {
    const request = readUnlockMethod(method)
    try {
      this.#connection.signal.throwIfAborted()
      await this.#unlock.unlock(request)
    } finally {
      wipeRequest(request)
    }
  }

  /**
   * Locks this context, zeroes in-memory unlock secrets, and cancels an open `unlock()` prompt.
   * A `protect()` in progress still completes, but leaves the lock locked. Other contexts are
   * unaffected.
   */
  lock(): void {
    this.#connection.signal.throwIfAborted()
    this.#unlock.lock()
  }

  /**
   * Atomically removes every key of every vault and the lock itself. Works in any state, including
   * locked or corrupted. Once bound to a protected lock, throws `replaced` rather than wipe a
   * different one, and `incompatible` for one that only a newer build can open. Keys that only a
   * newer build can read (`unreadable` in `list()`) go with the rest.
   */
  async wipe(): Promise<void> {
    const erased = await this.#unlock.wipe()
    this.#forgetOwn(erased?.methods ?? [])
    this.#changes.notify()
  }

  /**
   * Subscribes to best-effort, data-free change notifications across tabs and frames.
   * Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.#connection.signal.throwIfAborted()
    return this.#changes.subscribe(listener)
  }

  /**
   * Locks this context, zeroes in-memory secrets, cancels an open passkey prompt, aborts whatever
   * has not been committed, and closes the underlying database connection.
   */
  close(): void {
    this.#connection.close()
    this.#unlock.reset(this.#connection.signal.reason)
    this.#changes.close()
  }
}

function readOpenOptions(options: OpenOptions): Required<OpenOptions> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  for (const key of Object.keys(options)) {
    if (!['name', 'requireProtection', 'rpId'].includes(key)) {
      throw new TypeError(`Unknown open option: ${key}`)
    }
  }
  const {
    name = 'vault',
    requireProtection = false,
    rpId = globalThis.location?.hostname ?? '',
  } = options
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('A lock name must be a non-empty string')
  }
  if (typeof requireProtection !== 'boolean') {
    throw new TypeError('requireProtection must be a boolean')
  }
  if (options.rpId !== undefined && !isRpId(rpId)) {
    throw new TypeError('rpId must be a domain name')
  }
  return { name, requireProtection, rpId }
}

/** A passkey keeps its private key to itself. */
async function sealNothing(): Promise<never> {
  throw new Error('A passkey has nothing to seal')
}

function methodId({ salt }: StoredUnlockMethod): string {
  return toBase64Url(salt)
}

function wipeRequest(request: UnlockRequest): void {
  if (request.type === 'password') wipeBytes(request.password)
}
