import { beginTransaction, openDatabase, runTransaction, type Store } from './db.js'
import { VaultError } from './errors.js'

/** Shared IndexedDB connection owned by one Vault instance and all of its Scopes. */
export class Connection {
  readonly #name: string
  readonly #onCorrupted: (() => void) | undefined
  #db: Promise<IDBDatabase> | undefined
  #closed = false
  #closeWaiters = new Set<() => void>()

  constructor(name: string, onCorrupted?: () => void) {
    this.#name = name
    this.#onCorrupted = onCorrupted
  }

  get closed(): boolean {
    return this.#closed
  }

  async open(): Promise<void> {
    await this.#acquire()
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    const pending = this.#db
    this.#db = undefined
    for (const notify of this.#closeWaiters) notify()
    this.#closeWaiters.clear()
    pending?.then(
      (db) => db.close(),
      () => {},
    )
  }

  /**
   * Acquires the live connection right before opening a transaction so calls racing with
   * `close()` fail immediately with `InvalidStateError` and calls after `versionchange` or
   * a browser-forced connection close reopen cleanly without leaking handles.
   */
  async transact<T>(
    stores: readonly Store[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      const first = await this.#acquire()
      if (this.#closed) throw closedError()
      let tx: IDBTransaction
      try {
        tx = beginTransaction(first.db, stores, mode)
      } catch (error) {
        if (!this.#closed && isClosingConnectionError(error)) {
          // Only clear `#db` if it is still the same dead slot so concurrent callers coalesce onto ONE replacement.
          if (this.#db === first.slot) {
            this.#db = undefined
          }
          try {
            first.db.close()
          } catch {
            // Already closing/closed.
          }
          const retry = await this.#acquire()
          if (this.#closed) throw closedError()
          tx = beginTransaction(retry.db, stores, mode)
        } else {
          throw error
        }
      }
      const result = await runTransaction(tx, body)
      if (mode === 'readonly' && this.#closed) throw closedError()
      return result
    } catch (error) {
      if (this.#closed && isClosingConnectionError(error)) {
        throw closedError()
      }
      if (error instanceof VaultError && error.code === 'corrupted') {
        this.#onCorrupted?.()
      }
      throw error
    }
  }

  #acquire(): Promise<{ readonly slot: Promise<IDBDatabase>; readonly db: IDBDatabase }> {
    if (this.#closed) return Promise.reject(closedError())
    if (!this.#db) {
      const pending = openDatabase(
        this.#name,
        () => {
          if (this.#db === pending) this.#db = undefined
        },
        () => this.#closed,
      )
      this.#db = pending
      pending.catch(() => {
        if (this.#db === pending) this.#db = undefined
      })
    }
    const slot = this.#db
    // Reject callers immediately if `close()` runs while `indexedDB.open()` is blocked.
    return new Promise((resolve, reject) => {
      const onClose = () => reject(closedError())
      this.#closeWaiters.add(onClose)
      slot.then(
        (db) => {
          this.#closeWaiters.delete(onClose)
          if (this.#closed) {
            reject(closedError())
          } else {
            resolve({ slot, db })
          }
        },
        (error) => {
          this.#closeWaiters.delete(onClose)
          reject(error)
        },
      )
    })
  }
}

export function closedError(): DOMException {
  return new DOMException('The vault is closed', 'InvalidStateError')
}

function isClosingConnectionError(error: unknown): boolean {
  return (
    error instanceof VaultError &&
    error.code === 'unavailable' &&
    error.cause instanceof DOMException &&
    error.cause.name === 'InvalidStateError'
  )
}
