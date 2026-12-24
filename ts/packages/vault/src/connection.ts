import { openDatabase, type Store, transact } from './db.js'

/** Shared IndexedDB connection owned by one Vault instance and all of its Scopes. */
export class Connection {
  readonly #name: string
  #db: Promise<IDBDatabase> | undefined
  #closed = false

  constructor(name: string) {
    this.#name = name
  }

  get closed(): boolean {
    return this.#closed
  }

  async open(): Promise<void> {
    await this.#connect()
  }

  close(): void {
    this.#closed = true
    const pending = this.#db
    this.#db = undefined
    pending?.then(
      (db) => db.close(),
      () => {},
    )
  }

  /**
   * Acquires the live connection right before opening a transaction so calls racing with
   * `close()` fail with `InvalidStateError` and calls after `versionchange` transparently reopen.
   */
  async transact<T>(
    stores: readonly Store[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const db = await this.#connect()
    if (this.#closed) throw closedError()
    return transact(db, stores, mode, body)
  }

  #connect(): Promise<IDBDatabase> {
    if (this.#closed) return Promise.reject(closedError())
    if (!this.#db) {
      const pending = openDatabase(this.#name, () => {
        if (this.#db === pending) this.#db = undefined
      })
      this.#db = pending
      pending.catch(() => {
        if (this.#db === pending) this.#db = undefined
      })
    }
    return this.#db
  }
}

export function closedError(): DOMException {
  return new DOMException('The vault is closed', 'InvalidStateError')
}
