import { type Bytes, equalBytes } from './bytes.js'
import { Changes } from './changes.js'
import { Connection } from './connection.js'
import { VaultError } from './errors.js'
import { protectedError, protectVault } from './protect.js'
import { canProtect, createUnlockPasskey, UNLOCK_KIND } from './protection.js'
import { isScopeName, MAX_SCOPE_NAME_LENGTH } from './records.js'
import { Scope } from './scope.js'
import { Unlock } from './unlock.js'
import { forgetCredential } from './webauthn.js'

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

/** Observed protection and lock state of a vault in this browsing context. */
export type VaultState = 'empty' | 'unprotected' | 'locked' | 'unlocked'

/**
 * Browser-native private-key vault over IndexedDB. Keys are encrypted under a non-extractable
 * browser key or, with passkey protection (WebAuthn PRF), sealed post-quantum-resistantly to a
 * hybrid key pair (ECDH P-256 + ML-KEM-768 + AES-256-GCM).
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
   * Prompt-free capability check for passkey protection. `false` means the browser is known not to
   * support it; `true` still leaves `protect()` to find out about the user's authenticator.
   */
  static canProtect(): Promise<boolean> {
    return canProtect()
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

  /**
   * Atomically upgrades an empty or unprotected vault to passkey protection.
   * Starts passkey creation synchronously before any await on an unprotected vault so it can run
   * directly from a user gesture. Creates a hybrid wrapping key pair, re-seals all keys outside
   * any transaction, and commits the new header and re-sealed keys in one strict transaction.
   */
  async protect(): Promise<void> {
    const { signal } = this.#connection
    signal.throwIfAborted()
    const { session } = this.#unlock
    if (this.#unlock.pinned) {
      await this.#unlock.header()
      throw protectedError()
    }
    const secret = await createUnlockPasskey(signal)
    try {
      await protectVault(this.#unlock, secret, session)
    } catch (error) {
      await this.#forgetUnused(secret.credentialId)
      signal.throwIfAborted()
      throw error
    }
    this.#changes.notify()
  }

  /**
   * Has the browser forget a new unlock passkey once storage is seen not to name it. A failed
   * commit is no proof of that: a browser that lost its storage process midway may have saved it.
   */
  async #forgetUnused(credentialId: Bytes): Promise<void> {
    try {
      const header = await this.#unlock.header()
      if (header?.kind === UNLOCK_KIND && equalBytes(header.credentialId, credentialId)) return
    } catch {
      return
    }
    forgetCredential(credentialId)
  }

  /**
   * Unlocks this context with at most one passkey prompt, and with none when it is already
   * unlocked. Starts the prompt before any await once this object has seen the protected vault.
   * Rejects with `cancelled` if `lock()` is called meanwhile.
   * Unlocked state lives only in memory for this context until `lock()` or `close()`.
   */
  async unlock(): Promise<void> {
    this.#connection.signal.throwIfAborted()
    await this.#unlock.unlock()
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
    // Only a header that was unlocked is known to name Vault's own passkey.
    if (erased) forgetCredential(erased.credentialId)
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
