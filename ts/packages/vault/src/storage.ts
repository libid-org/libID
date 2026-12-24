import { toHex } from './bytes.js'
import { request, type Store } from './db.js'
import { corrupted } from './readers.js'
import { parseHeader } from './records.js'
import type { HeaderRecord, KeyRecord } from './types.js'

// Record-level IndexedDB helpers executed inside a transaction (no async crypto).

export const META_STORE = 'meta' satisfies Store
export const KEYS_STORE = 'keys' satisfies Store
export const HEADER_KEY = 'header'

/**
 * Reads and validates `meta/header`, or returns `undefined` for an empty vault.
 * Fails closed (`corrupted`) if any foreign record exists in `meta`, or if key records
 * exist without a header (a deleted header must never downgrade a vault to empty/unprotected).
 */
export async function readHeader(tx: IDBTransaction): Promise<HeaderRecord | undefined> {
  const meta = tx.objectStore(META_STORE)
  const [present, value, keys] = await Promise.all([
    request(meta.count(HEADER_KEY)),
    request(meta.get(HEADER_KEY)),
    request(meta.getAllKeys(null, 2)),
  ])
  const foreign = keys.find((key) => key !== HEADER_KEY)
  if (foreign !== undefined) {
    throw corrupted(`meta: unexpected record ${formatIdbKey(foreign)}`)
  }
  if (present) return parseHeader(value)
  if (await request(tx.objectStore(KEYS_STORE).count())) {
    throw corrupted('key records exist without a vault header')
  }
  return undefined
}

export function getKeyRecord(tx: IDBTransaction, scope: string, id: string): Promise<unknown> {
  return request(tx.objectStore(KEYS_STORE).get([scope, id]))
}

export function listKeyRecords(tx: IDBTransaction, scope: string): Promise<unknown[]> {
  return request(tx.objectStore(KEYS_STORE).getAll(scopeRange(scope)))
}

export async function listAllKeyRecords(
  tx: IDBTransaction,
): Promise<{ keys: IDBValidKey[]; values: unknown[] }> {
  const store = tx.objectStore(KEYS_STORE)
  const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())])
  return { keys, values }
}

export function addHeader(tx: IDBTransaction, header: HeaderRecord): void {
  tx.objectStore(META_STORE).add(header, HEADER_KEY)
}

export function putHeader(tx: IDBTransaction, header: HeaderRecord): void {
  tx.objectStore(META_STORE).put(header, HEADER_KEY)
}

export function addKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).add(record)
}

export function putKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).put(record)
}

export function deleteKeyRecord(tx: IDBTransaction, scope: string, id: string): void {
  tx.objectStore(KEYS_STORE).delete([scope, id])
}

export function clearAll(tx: IDBTransaction): void {
  tx.objectStore(META_STORE).clear()
  tx.objectStore(KEYS_STORE).clear()
}

function formatIdbKey(key: IDBValidKey): string {
  if (typeof key === 'string') return JSON.stringify(key)
  if (typeof key === 'number') return String(key)
  if (key instanceof Date) return `Date ${key.toISOString()}`
  if (Array.isArray(key)) return `[${key.map(formatIdbKey).join(', ')}]`
  const bytes = ArrayBuffer.isView(key)
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array(key)
  return `bytes ${toHex(bytes)}`
}

// `scope + '\0'` is the smallest UTF-16 string strictly greater than `scope`, so the half-open
// bound `[[scope], [scope + '\0'])` matches every compound key `[scope, id]` for ANY valid IDB
// key type (including malformed array-valued IDs) while excluding all other scopes.
function scopeRange(scope: string): IDBKeyRange {
  return IDBKeyRange.bound([scope], [`${scope}\0`], false, true)
}
