import { VaultError } from './errors.js'
import { corrupted } from './readers.js'

export type Store = 'meta' | 'keys'

/** Storage format version and IndexedDB schema version; a format bump raises both. */
export const FORMAT_VERSION = 1

/**
 * Opens the vault database, creating its object stores on first use.
 * `onGone` fires when the connection must be discarded (another context's upgrade
 * or deletion, or an unexpected browser close).
 * `isClosed` guards against creating/leaking a database if `close()` ran while open was blocked.
 */
export function openDatabase(
  name: string,
  onGone: () => void,
  isClosed: () => boolean = () => false,
): Promise<IDBDatabase> {
  let idb: IDBFactory | undefined
  try {
    idb = typeof indexedDB === 'undefined' ? undefined : indexedDB
  } catch (cause) {
    return Promise.reject(unavailable(cause))
  }
  if (idb === undefined) {
    return Promise.reject(new VaultError('unavailable', 'IndexedDB is unavailable'))
  }
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = idb.open(name, FORMAT_VERSION)
    } catch (cause) {
      reject(unavailable(cause))
      return
    }
    let settled = false
    request.onupgradeneeded = () => {
      if (isClosed()) {
        try {
          request.transaction?.abort()
        } catch {
          // Already aborting.
        }
        return
      }
      const db = request.result
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta')
      }
      if (!db.objectStoreNames.contains('keys')) {
        db.createObjectStore('keys', { keyPath: ['scope', 'id'] })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      if (settled || isClosed()) {
        // Close any late or post-close connection so it cannot leak or block future upgrades.
        db.close()
        return
      }
      settled = true
      try {
        validateDatabaseSchema(db)
      } catch (error) {
        db.close()
        reject(error)
        return
      }
      db.onversionchange = () => {
        db.close()
        onGone()
      }
      db.onclose = onGone
      resolve(db)
    }
    request.onerror = () => {
      if (settled) return
      settled = true
      const { error } = request
      reject(
        error?.name === 'VersionError'
          ? new VaultError('incompatible', 'Storage was written by a newer Vault format', {
              cause: error,
            })
          : unavailable(error),
      )
    }
    request.onblocked = () => {
      if (settled) return
      settled = true
      reject(new VaultError('unavailable', 'IndexedDB open was blocked by another connection'))
    }
  })
}

function validateDatabaseSchema(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains('meta') || !db.objectStoreNames.contains('keys')) {
    throw corrupted('database has no Vault stores')
  }
  let tx: IDBTransaction
  try {
    tx = db.transaction(['meta', 'keys'], 'readonly')
  } catch (cause) {
    throw unavailable(cause)
  }
  const meta = tx.objectStore('meta')
  const keys = tx.objectStore('keys')
  const validMeta = meta.keyPath === null && meta.autoIncrement === false
  const validKeys =
    Array.isArray(keys.keyPath) &&
    keys.keyPath.length === 2 &&
    keys.keyPath[0] === 'scope' &&
    keys.keyPath[1] === 'id' &&
    keys.autoIncrement === false
  if (!validMeta || !validKeys) {
    try {
      tx.abort()
    } catch {
      // Ignore abort on readonly inspection tx.
    }
    throw corrupted('database has incompatible Vault store schema')
  }
}

/**
 * Starts an IndexedDB transaction using `{ durability: 'strict' }` for `readwrite`
 * transactions to enforce strict ACID durability.
 */
export function beginTransaction(
  db: IDBDatabase,
  stores: readonly Store[],
  mode: IDBTransactionMode,
): IDBTransaction {
  try {
    return mode === 'readwrite'
      ? db.transaction(stores, mode, { durability: 'strict' })
      : db.transaction(stores, mode)
  } catch (cause) {
    throw unavailable(cause)
  }
}

/**
 * Runs `body` inside an already-opened IndexedDB transaction and resolves only after `oncomplete`.
 * If `body` throws, the transaction is aborted and nothing is persisted.
 * `body` MUST await only IndexedDB requests: awaiting WebCrypto, timers, or other macrotasks
 * causes Firefox and WebKit to auto-commit the transaction early.
 */
export async function runTransaction<T>(
  tx: IDBTransaction,
  body: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const committed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    // Listen to `onabort` (not `onerror`, which fires earlier while `tx.error` is still null)
    // so the real failing request's DOMException (e.g. ConstraintError / QuotaExceededError) is preserved.
    tx.onabort = () => reject(unavailable(tx.error))
  })
  // Prevent unhandled rejection if `body` throws before `committed` is awaited.
  committed.catch(() => {})

  let result: T
  try {
    result = await body(tx)
  } catch (error) {
    try {
      tx.abort()
    } catch {
      // Already aborting or finished.
    }
    if (error instanceof VaultError) throw error
    if (error instanceof DOMException) throw unavailable(error)
    throw error
  }
  await committed
  return result
}

/** Convenience wrapper opening and running a single IndexedDB transaction. */
export async function transact<T>(
  db: IDBDatabase,
  stores: readonly Store[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  return runTransaction(beginTransaction(db, stores, mode), body)
}

export function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(unavailable(req.error))
  })
}

function unavailable(cause: unknown): VaultError {
  return new VaultError('unavailable', 'IndexedDB is unavailable', { cause })
}
