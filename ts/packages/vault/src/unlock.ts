import { equalBytes, wipeBytes } from './bytes.js'
import type { Connection } from './connection.js'
import { VaultError, type VaultErrorCode } from './errors.js'
import { presentUnlockPasskey, UNLOCK_KIND, unwrapWrappingKey } from './protection.js'
import { sameHeader } from './records.js'
import { type Open, openDirect, openHybrid, type WrappingPrivateKey } from './seal.js'
import { clearAll, readHeader } from './storage.js'
import type { HeaderRecord, ProtectedHeader } from './types.js'

const LOCKING_CODES: ReadonlySet<VaultErrorCode> = new Set([
  'corrupted',
  'incompatible',
  'replaced',
])

/**
 * What one `Vault` object knows about the header, shared by all of its `Scope`s.
 *
 * The first protected header seen is pinned: from then on every read and write checks, inside its
 * own transaction, that storage still holds exactly that header, and throws `replaced` otherwise.
 * An unlocked private key belongs to the pinned header and lives only in memory.
 */
export class Unlock {
  readonly #connection: Connection
  readonly #requireProtection: boolean
  #pinned: ProtectedHeader | undefined
  #privateKey: WrappingPrivateKey | undefined
  /** Aborted by `lock()`: work started before it must not leave the vault unlocked. */
  #session = new AbortController()
  #unlocking: Promise<void> | undefined

  constructor(connection: Connection, requireProtection = false) {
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
   * that would bind this object to a vault it has not opened.
   */
  transact<T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction, header: HeaderRecord | undefined) => Promise<T>,
    session?: AbortSignal,
  ): Promise<T> {
    return this.#lockOnFailure(mode, async (tx) => {
      const header = await readHeader(tx)
      this.#connection.signal.throwIfAborted()
      if (!session?.aborted) this.#pin(header)
      return body(tx, header)
    })
  }

  /** Reads and checks the header in a transaction of its own. */
  header(session?: AbortSignal): Promise<HeaderRecord | undefined> {
    return this.transact('readonly', async (_tx, header) => header, session)
  }

  /**
   * Erases everything, whatever state it is in, but throws `replaced` for a valid vault other than
   * the pinned one. Returns the erased header if it was unlocked.
   */
  async wipe(): Promise<ProtectedHeader | undefined> {
    const erased = this.#privateKey && this.#pinned
    await this.#lockOnFailure('readwrite', async (tx) => {
      const header = await readHeader(tx).catch((error: unknown) => {
        if (error instanceof VaultError && !error.retryable) return undefined
        throw error
      })
      if (header) this.#pin(header)
      else this.lock()
      clearAll(tx)
    })
    this.reset()
    return erased
  }

  /**
   * Locks when storage, down to the database itself, turns out not to hold the vault the private
   * key opens. A transient `unavailable` says nothing about that.
   */
  async #lockOnFailure<T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#connection.transact(mode, body)
    } catch (error) {
      if (error instanceof VaultError && LOCKING_CODES.has(error.code)) this.lock(error)
      throw error
    }
  }

  /** Pins the first protected header; from then on throws `replaced` for any other. */
  #pin(header: HeaderRecord | undefined): void {
    if (this.#pinned && !sameHeader(this.#pinned, header)) {
      throw new VaultError(
        'replaced',
        'The protected vault opened here is no longer in storage; reopen the vault to continue',
      )
    }
    if (header?.kind === UNLOCK_KIND) this.#pinned ??= header
  }

  /** Throws `unprotected` if `requireProtection` forbids storing a key under `header`. */
  assertMayStore(header: HeaderRecord | undefined): void {
    if (this.#requireProtection && header?.kind !== UNLOCK_KIND) {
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

  /** Opens records read together with `header`; throws `locked` while the vault is locked. */
  openFor(header: HeaderRecord): Open {
    return async (sealed, aad) => {
      this.#connection.signal.throwIfAborted()
      if (header.kind === 'none') return openDirect(header.key)(sealed, aad)
      if (!this.#privateKey) throw new VaultError('locked', 'The vault is locked')
      return openHybrid(this.#privateKey, header.wrappingPublicKey)(sealed, aad)
    }
  }

  /** Pins the header `protect()` just committed, and unlocks it unless `session` was locked meanwhile. */
  adopt(header: ProtectedHeader, privateKey: WrappingPrivateKey, session: AbortSignal): void {
    this.#pinned ??= header
    this.#hold(privateKey, session)
  }

  /** Every change of the pinned header ends the session, so a live session's key belongs to it. */
  #hold(privateKey: WrappingPrivateKey, session: AbortSignal): void {
    if (session.aborted) wipeBytes(privateKey.mlKemSecretKey)
    else this.#privateKey = privateKey
  }

  /**
   * Unlocks with at most one passkey prompt, started before any await when a header is pinned.
   * Already unlocked, it only checks the header; concurrent calls share one prompt.
   */
  unlock(): Promise<void> {
    if (this.#unlocking) return this.#unlocking
    const { session } = this
    const unlocking = this.#unlock(session)
      .catch((error: unknown) => {
        session.throwIfAborted()
        throw error
      })
      .finally(() => {
        if (this.#unlocking === unlocking) this.#unlocking = undefined
      })
    this.#unlocking = unlocking
    return unlocking
  }

  async #unlock(session: AbortSignal): Promise<void> {
    if (this.#privateKey || !this.#pinned) await this.header(session)
    session.throwIfAborted()
    // Also when a `protect()` finished during that read.
    if (this.#privateKey) return
    const pinned = this.#pinned
    if (!pinned) {
      throw new VaultError('not-found', 'The vault has no unlock passkey to unlock')
    }
    const presented = await presentUnlockPasskey(pinned.credentialId, session).catch(
      async (error: unknown) => {
        session.throwIfAborted()
        // A passkey of a vault wiped elsewhere may be gone: say `replaced` rather than `cancelled`.
        if (error instanceof VaultError && error.code === 'cancelled') {
          await this.header(session)
        }
        throw error
      },
    )
    await this.header(session)
    session.throwIfAborted()
    if (!equalBytes(pinned.credentialId, presented.credentialId)) {
      throw new VaultError('not-found', 'The presented passkey is not the vault unlock passkey')
    }
    if (presented.secret === undefined) {
      throw new VaultError('unsupported', 'The authenticator returned no PRF result')
    }
    const privateKey = await unwrapWrappingKey(presented.secret, pinned)
    this.#hold(privateKey, session)
    session.throwIfAborted()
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
