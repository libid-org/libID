import { Changes } from './changes.js'
import { Connection, closedError } from './connection.js'
import { VaultError } from './errors.js'
import { protectVault } from './protect.js'
import { createUnlockPasskey, type ProtectionSupport, protectionSupport } from './protection.js'
import { isScopeName, MAX_SCOPE_NAME_LENGTH } from './records.js'
import { Scope } from './scope.js'
import { clearAll, KEYS_STORE, META_STORE } from './storage.js'
import { readHeaderInto, Unlock, unlockVault } from './unlock.js'

export interface OpenOptions {
  /** IndexedDB database name. Default: `'vault'`. */
  readonly name?: string
}

/** Observed protection and lock state of a vault in this browsing context. */
export type VaultState = 'empty' | 'unprotected' | 'locked' | 'unlocked'

export type { ProtectionSupport }

/**
 * Browser-native private-key vault over IndexedDB with post-quantum-resistant hybrid sealing
 * (ECDH P-256 + ML-KEM-768 + AES-256-GCM) and optional WebAuthn PRF passkey protection.
 */
export class Vault {
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock = new Unlock()

  private constructor(connection: Connection, changes: Changes) {
    this.#connection = connection
    this.#changes = changes
  }

  /**
   * Opens the vault database without writing to storage.
   * Reads the header to cache the unlock credential id for gesture-safe `unlock()`.
   * A corrupted vault still opens so `wipe()` remains reachable.
   */
  static async open(options: OpenOptions = {}): Promise<Vault> {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('options must be an object')
    }
    const { name = 'vault' } = options
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Vault name must be a non-empty string')
    }
    const connection = new Connection(name)
    await connection.open()
    const vault = new Vault(connection, new Changes(name))
    try {
      await readHeaderInto(connection, vault.#unlock)
    } catch (error) {
      if (!(error instanceof VaultError)) {
        vault.close()
        throw error
      }
    }
    return vault
  }

  /**
   * Prompt-free capability check for passkey protection.
   * Returns `'unsupported'` when WebAuthn or PRF is known to be absent, otherwise `'unknown'`.
   */
  static protectionSupport(): Promise<ProtectionSupport> {
    return protectionSupport()
  }

  /** Returns a handle to the named key scope. Synchronous: performs no I/O. */
  scope(name: string): Scope {
    if (!isScopeName(name)) {
      throw new TypeError(
        `A scope name must be a well-formed string of 1 to ${MAX_SCOPE_NAME_LENGTH} UTF-16 code units`,
      )
    }
    if (this.#connection.closed) throw closedError()
    return new Scope(name, this.#connection, this.#changes, this.#unlock)
  }

  /** Returns the current protection and lock state of the vault without prompting. */
  async state(): Promise<VaultState> {
    const header = await readHeaderInto(this.#connection, this.#unlock)
    if (!header) return 'empty'
    if (header.protection.kind === 'none') return 'unprotected'
    return this.#unlock.isUnlocked(header) ? 'unlocked' : 'locked'
  }

  /**
   * Atomically upgrades an empty or unprotected vault to passkey protection.
   * Starts passkey creation synchronously before any await so it can run directly from a user gesture.
   * Rotates the hybrid wrapping key pair and re-seals every sealed key in one transaction.
   */
  async protect(): Promise<void> {
    if (this.#connection.closed) throw closedError()
    const pending = createUnlockPasskey()
    const secret = await pending
    await protectVault(this.#connection, this.#unlock, secret)
    this.#changes.notify()
  }

  /**
   * Unlocks this context with at most one passkey prompt started before any await.
   * Unlocked state lives only in memory for this context until `lock()` or `close()`.
   */
  async unlock(): Promise<void> {
    if (this.#connection.closed) throw closedError()
    await unlockVault(this.#connection, this.#unlock)
  }

  /** Locks this context and zeroes in-memory unlock secrets. Other contexts are unaffected. */
  lock(): void {
    if (this.#connection.closed) throw closedError()
    this.#unlock.lock()
  }

  /** Atomically removes every key of every scope and the vault header. Works in any state, including locked or corrupted. */
  async wipe(): Promise<void> {
    await this.#connection.transact([META_STORE, KEYS_STORE], 'readwrite', async (tx) => {
      clearAll(tx)
    })
    this.#unlock.see(undefined)
    this.#changes.notify()
  }

  /**
   * Subscribes to best-effort, data-free change notifications across tabs and frames.
   * Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    if (this.#connection.closed) throw closedError()
    return this.#changes.subscribe(listener)
  }

  /** Locks this context, zeroes in-memory secrets, and closes the underlying database connection. */
  close(): void {
    this.#unlock.lock()
    this.#connection.close()
    this.#changes.close()
  }
}
