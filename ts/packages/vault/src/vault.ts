import { type Bytes, equalBytes, toBase64Url, wipeBytes } from './bytes.js'
import { Changes } from './changes.js'
import { Connection } from './connection.js'
import { VaultError } from './errors.js'
import { protectedError, protectVault } from './protect.js'
import {
  createUnlockPasskey,
  createUnlockPassword,
  hasDevicePasskey,
  PROTECTED_KIND,
  rewrapPrivateKey,
  type UnlockSecret,
} from './protection.js'
import { isScopeName, MAX_SCOPE_NAME_LENGTH, passkeyIds } from './records.js'
import { Scope } from './scope.js'
import type { StoredUnlockMethod } from './types.js'
import { Unlock } from './unlock.js'
import { readUnlockMethod, type UnlockMethod, type UnlockRequest } from './unlock-method.js'
import { forgetCredential, prompt, secondPrompt } from './webauthn.js'

export interface OpenOptions {
  /** IndexedDB database name. Default: `'vault'`. */
  readonly name?: string
  /**
   * Refuse to store keys, with `unprotected`, until the vault is protected. Set it wherever
   * protection is part of the app's promise: storage may have been evicted, and what it says about
   * itself is not proof. Creating or adding a passkey then reads storage before its prompt until
   * this object has seen the vault protected. Default: `false`.
   */
  readonly requireProtection?: boolean
}

/** Public information about an unlock method; readable without unlocking. */
export interface UnlockMethodInfo {
  /** Identifies the method within its vault, for `removeUnlockMethod()`. */
  readonly id: string
  readonly type: UnlockMethod['type']
}

/** Observed protection and lock state of a vault in this browsing context. */
export type VaultState = 'empty' | 'unprotected' | 'locked' | 'unlocked'

/**
 * Browser-native private-key vault over IndexedDB. Keys are encrypted under a non-extractable
 * browser key until the vault is protected, and cannot sign yet. From then on they are sealed
 * post-quantum-resistantly to a hybrid key pair (ECDH P-256 + ML-KEM-768 + AES-256-GCM) that only a
 * passkey (WebAuthn PRF) or a password opens.
 *
 * Once it has seen a protected vault, the object is bound to it: while storage holds anything
 * else, every call that reaches storage throws `replaced`, or `corrupted` or `incompatible` if that
 * cannot be read, and only a new `Vault` can use what is there. `wipe()` still erases a vault whose
 * header is missing or unreadable, and frees the object to start over; it fails like every other
 * call if the database itself does not open.
 */
export class Vault {
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock: Unlock

  private constructor(connection: Connection, changes: Changes, unlock: Unlock) {
    this.#connection = connection
    this.#changes = changes
    this.#unlock = unlock
  }

  /**
   * Opens the vault database, creating an empty one if there is none. Writes no header and no key.
   * Reads the header to pin a protected vault and cache its unlock credential for `unlock()`.
   * A vault with a corrupted header still opens so `wipe()` remains reachable.
   */
  static async open(options: OpenOptions = {}): Promise<Vault> {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('options must be an object')
    }
    for (const key of Object.keys(options)) {
      if (key !== 'name' && key !== 'requireProtection') {
        throw new TypeError(`Unknown open option: ${key}`)
      }
    }
    const { name = 'vault', requireProtection = false } = options
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Vault name must be a non-empty string')
    }
    if (typeof requireProtection !== 'boolean') {
      throw new TypeError('requireProtection must be a boolean')
    }
    if (!globalThis.crypto?.subtle) {
      throw new VaultError('unsupported', 'WebCrypto is only available on a secure origin')
    }
    const connection = new Connection(name)
    await connection.open()
    const vault = new Vault(
      connection,
      new Changes(name),
      new Unlock(connection, requireProtection),
    )
    try {
      await vault.#unlock.header()
    } catch (error) {
      if (!(error instanceof VaultError && error.code === 'corrupted')) {
        vault.close()
        throw error
      }
    }
    return vault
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

  /** Returns a handle to the named key scope. Synchronous: performs no I/O. */
  scope(name: string): Scope {
    if (!isScopeName(name)) {
      throw new TypeError(
        `A scope name must be a well-formed string of 1 to ${MAX_SCOPE_NAME_LENGTH} UTF-16 code units`,
      )
    }
    this.#connection.signal.throwIfAborted()
    return new Scope(name, this.#connection, this.#changes, this.#unlock)
  }

  /** Returns the current protection and lock state of the vault without prompting. */
  async state(): Promise<VaultState> {
    const header = await this.#unlock.header()
    if (!header) return 'empty'
    if (header.kind === 'none') return 'unprotected'
    return this.#unlock.unlocked ? 'unlocked' : 'locked'
  }

  /** How the vault can be unlocked, oldest first; empty while it is not protected. Never prompts. */
  async unlockMethods(): Promise<UnlockMethodInfo[]> {
    const header = await this.#unlock.header()
    if (header?.kind !== PROTECTED_KIND) return []
    return header.methods.map((method) => ({ id: methodId(method), type: method.type }))
  }

  /**
   * Protects an empty or unprotected vault with its first unlock method, and leaves this context
   * unlocked. Creates a hybrid wrapping key pair, re-seals all keys outside any transaction, and
   * commits the header and the re-sealed keys in one strict transaction. A passkey prompt starts
   * before any await, so that this can run directly from a user gesture. Whatever fails, the vault
   * stays as it was, and another method can be tried.
   */
  async protect(method: UnlockMethod = { type: 'passkey' }): Promise<void> {
    const request = readUnlockMethod(method)
    try {
      const { signal } = this.#connection
      signal.throwIfAborted()
      const { session } = this.#unlock
      if (this.#unlock.pinned) {
        await this.#unlock.header()
        throw protectedError()
      }
      await this.#setUp(request, prompt, (secret) => protectVault(this.#unlock, secret, session))
    } finally {
      wipeRequest(request)
    }
  }

  /**
   * Adds a way to unlock a protected vault, or replaces its password. Asks for `current`, one the
   * vault already has, even while unlocked: a script on the page must not be able to add its own.
   * Two passkeys take two prompts. Leaves this context locked or unlocked as it was.
   */
  async addUnlockMethod(current: UnlockMethod, added: UnlockMethod): Promise<void> {
    const from = readUnlockMethod(current)
    let to: UnlockRequest | undefined
    try {
      to = readUnlockMethod(added)
      const { signal } = this.#connection
      signal.throwIfAborted()
      const presented = await this.#unlock.present(from, signal)
      const { vault, method, secret } = presented
      // Before a passkey is created, or a password stretched, for nothing.
      wipeBytes((await this.#unlock.open(presented)).mlKemSecretKey)
      const ask = from.type === 'passkey' ? secondPrompt : prompt
      await this.#setUp(to, ask, async (created) => {
        const rewrapped = await rewrapPrivateKey(secret, vault, method, created)
        await this.#unlock.addMethod(vault, rewrapped)
      })
    } finally {
      wipeRequest(from)
      if (to) wipeRequest(to)
    }
  }

  /**
   * Removes an unlock method by its `id` from `unlockMethods()`. The vault must be unlocked. The last
   * method stays (`last-method`). Copies of the vault made earlier can still be opened with it.
   */
  async removeUnlockMethod(id: string): Promise<void> {
    if (typeof id !== 'string') throw new TypeError('id must be a string')
    const removed = await this.#unlock.removeMethod((method) => methodId(method) === id)
    this.#forgetOwn([removed])
    this.#changes.notify()
  }

  /** Creates an unlock method and has `store` commit it. */
  async #setUp(
    request: UnlockRequest,
    ask: typeof prompt,
    store: (secret: UnlockSecret) => Promise<void>,
  ): Promise<void> {
    const { signal } = this.#connection
    const secret =
      request.type === 'passkey'
        ? await createUnlockPasskey(request.external, signal, ask)
        : await createUnlockPassword(request.password)
    try {
      await store(secret)
    } catch (error) {
      const { identity } = secret
      if (identity.type === 'passkey') await this.#forgetUnused(identity.credentialId)
      signal.throwIfAborted()
      throw error
    }
    this.#unlock.own(secret.identity)
    this.#changes.notify()
  }

  /** Has the browser forget the passkeys among `methods` that are known to be Vault's own. */
  #forgetOwn(methods: readonly StoredUnlockMethod[]): void {
    for (const id of passkeyIds(methods)) if (this.#unlock.owns(id)) forgetCredential(id)
  }

  /**
   * Has the browser forget a new unlock passkey once storage is seen not to name it. A failed
   * commit is no proof of that: a browser that lost its storage process midway may have saved it.
   */
  async #forgetUnused(credentialId: Bytes): Promise<void> {
    try {
      const header = await this.#unlock.header()
      if (
        header?.kind === PROTECTED_KIND &&
        passkeyIds(header.methods).some((id) => equalBytes(id, credentialId))
      ) {
        return
      }
    } catch {
      return
    }
    forgetCredential(credentialId)
  }

  /**
   * Unlocks this context, by default with the passkey. Takes at most one prompt, and none when it is
   * already unlocked; then a password is not checked either. Starts the prompt before any await once
   * this object has seen the protected vault. Rejects with `cancelled` if `lock()` is called
   * meanwhile. Unlocked state lives only in memory for this context until `lock()` or `close()`.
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
   * A `protect()` in progress still completes, but leaves the vault locked. Other contexts are
   * unaffected.
   */
  lock(): void {
    this.#connection.signal.throwIfAborted()
    this.#unlock.lock()
  }

  /**
   * Atomically removes every key of every scope and the vault header. Works in any state, including
   * locked or corrupted. Once bound to a protected vault, throws `replaced` rather than wipe a
   * different one.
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

function methodId({ salt }: StoredUnlockMethod): string {
  return toBase64Url(salt)
}

function wipeRequest(request: UnlockRequest): void {
  if (request.type === 'password') wipeBytes(request.password)
}
