import { beginTransaction, openDatabase, runTransaction, type Store } from './db.js'
import { VaultError } from './errors.js'

const STORES: readonly Store[] = ['meta', 'keys']

/** Shared IndexedDB connection owned by one Vault instance and all of its Scopes. */
export class Connection {
  readonly #name: string
  readonly #closing = new AbortController()
  #db: Promise<IDBDatabase> | undefined

  constructor(name: string) {
    this.#name = name
  }

  /** Aborted by `close()`, with the `InvalidStateError` every later call rejects with. */
  get signal(): AbortSignal {
    return this.#closing.signal
  }

  get closed(): boolean {
    return this.signal.aborted
  }

  async open(): Promise<void> {
    await this.#acquire()
  }

  /** Rejects waiting callers, aborts transactions that have not committed, and closes the database. */
  close(): void {
    if (this.closed) return
    const pending = this.#db
    this.#db = undefined
    this.#closing.abort(new DOMException('The vault is closed', 'InvalidStateError'))
    pending?.then(
      (db) => db.close(),
      () => {},
    )
  }

  /**
   * Runs `body` in one transaction over both stores. Calls racing with `close()` either reject
   * with `InvalidStateError`, having written nothing, or resolve because they had written.
   * Calls after `versionchange` or a browser-forced close reopen without leaking handles.
   */
  async transact<T>(
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    let abort: (() => void) | undefined
    try {
      const first = await this.#acquire()
      this.signal.throwIfAborted()
      let tx: IDBTransaction
      try {
        tx = beginTransaction(first.db, STORES, mode)
      } catch (error) {
        if (!isClosingConnectionError(error)) throw error
        // Only clear `#db` if it is still the same dead slot so concurrent callers coalesce onto ONE replacement.
        if (this.#db === first.slot) this.#db = undefined
        first.db.close()
        const retry = await this.#acquire()
        this.signal.throwIfAborted()
        tx = beginTransaction(retry.db, STORES, mode)
      }
      const aborted = new Promise<never>((_, reject) => {
        abort = () => {
          try {
            tx.abort()
          } catch {
            return // Already committed or aborted.
          }
          // Not left to the `abort` event: for a transaction still queued behind another, Firefox
          // fires it only once that one ends, and WebKit never does after the database closes.
          reject(this.signal.reason)
        }
        this.signal.addEventListener('abort', abort)
      })
      const result = await Promise.race([runTransaction(tx, body), aborted])
      if (mode === 'readonly') this.signal.throwIfAborted()
      return result
    } catch (error) {
      this.signal.throwIfAborted()
      throw error
    } finally {
      if (abort) this.signal.removeEventListener('abort', abort)
    }
  }

  #acquire(): Promise<{ readonly slot: Promise<IDBDatabase>; readonly db: IDBDatabase }> {
    if (this.closed) return Promise.reject(this.signal.reason)
    if (!this.#db) {
      const pending = openDatabase(
        this.#name,
        () => {
          if (this.#db === pending) this.#db = undefined
        },
        () => this.closed,
      )
      this.#db = pending
      pending.catch(() => {
        if (this.#db === pending) this.#db = undefined
      })
    }
    const slot = this.#db
    // Reject callers immediately if `close()` runs while `indexedDB.open()` is blocked.
    return new Promise((resolve, reject) => {
      const onClose = () => reject(this.signal.reason)
      this.signal.addEventListener('abort', onClose)
      slot
        .then((db) => resolve({ slot, db }), reject)
        .finally(() => this.signal.removeEventListener('abort', onClose))
    })
  }
}

function isClosingConnectionError(error: unknown): boolean {
  return (
    error instanceof VaultError &&
    error.code === 'unavailable' &&
    error.cause instanceof DOMException &&
    error.cause.name === 'InvalidStateError'
  )
}
