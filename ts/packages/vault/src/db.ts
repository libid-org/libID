import { VaultError } from './errors.js'
import { corrupted } from './readers.js'

export type Store = 'meta' | 'keys'

/** Storage format version and IndexedDB schema version; a format bump raises both. */
export const FORMAT_VERSION = 1

/**
 * Opens the vault database, creating its object stores on first use.
 * `onGone` fires when the connection must be discarded (another context's upgrade
 * or deletion, or an unexpected browser close).
 */
export function openDatabase(name: string, onGone: () => void): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new VaultError('unavailable', 'IndexedDB is unavailable'))
  }
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(name, FORMAT_VERSION)
    } catch (cause) {
      reject(unavailable(cause))
      return
    }
    let settled = false
    request.onupgradeneeded = () => {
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
      if (settled) {
        // A late success after onblocked would leak an untracked connection and block future upgrades.
        db.close()
        return
      }
      settled = true
      if (!db.objectStoreNames.contains('meta') || !db.objectStoreNames.contains('keys')) {
        db.close()
        reject(corrupted('database has no Vault stores'))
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

/**
 * Runs `body` inside a single IndexedDB transaction and resolves only after `oncomplete`.
 * If `body` throws, the transaction is aborted and nothing is persisted.
 * `body` MUST await only IndexedDB requests: awaiting WebCrypto, timers, or other macrotasks
 * causes Firefox and WebKit to auto-commit the transaction early.
 */
export async function transact<T>(
  db: IDBDatabase,
  stores: readonly Store[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  let tx: IDBTransaction
  try {
    tx = db.transaction(stores, mode)
  } catch (cause) {
    throw unavailable(cause)
  }
  const committed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(unavailable(tx.error))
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
    throw error instanceof VaultError ? error : unavailable(error)
  }
  await committed
  return result
}

export function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function unavailable(cause: unknown): VaultError {
  return new VaultError('unavailable', 'IndexedDB is unavailable', { cause })
}
