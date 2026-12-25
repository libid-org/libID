import { request, type Store } from './db.js'
import { type KeyTypeName, keyType } from './key-types.js'
import { corrupted } from './readers.js'
import { parseHeader, parseKeyRecord } from './records.js'
import type { HeaderRecord, KeyRecord } from './types.js'

// Record-level IndexedDB helpers executed inside a transaction (no async crypto).

export const META_STORE = 'meta' satisfies Store
export const KEYS_STORE = 'keys' satisfies Store
export const HEADER_KEY = 'header'

/**
 * Reads and validates `meta/header`, or returns `undefined` for an empty vault.
 * Fails closed (`corrupted`) if key records exist without a header, since a deleted header must
 * never make a vault look empty.
 */
export async function readHeader(tx: IDBTransaction): Promise<HeaderRecord | undefined> {
  const value = await request<unknown>(tx.objectStore(META_STORE).get(HEADER_KEY))
  if (value !== undefined) return parseHeader(value)
  if (await request(tx.objectStore(KEYS_STORE).count())) {
    throw corrupted('key records exist without a vault header')
  }
  return undefined
}

export function getKeyRecord(tx: IDBTransaction, scope: string, id: string): Promise<unknown> {
  return request(tx.objectStore(KEYS_STORE).get([scope, id]))
}

export interface StoredRecords {
  readonly keys: IDBValidKey[]
  readonly values: unknown[]
}

/** Reads the raw records of `scope`, or of every scope, with their primary keys. */
export async function listKeyRecords(tx: IDBTransaction, scope?: string): Promise<StoredRecords> {
  const store = tx.objectStore(KEYS_STORE)
  const range = scope === undefined ? undefined : scopeRange(scope)
  const [keys, values] = await Promise.all([
    request(store.getAllKeys(range)),
    request<unknown[]>(store.getAll(range)),
  ])
  return { keys, values }
}

export function putHeader(tx: IDBTransaction, header: HeaderRecord): void {
  tx.objectStore(META_STORE).put(header, HEADER_KEY)
}

export function addKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).add(record)
}

/** Adds the record of a passkey, or keeps the one its scope already has, and returns what is stored. */
export async function keepOrAddKeyRecord(
  tx: IDBTransaction,
  record: KeyRecord<KeyTypeName>,
): Promise<KeyRecord<KeyTypeName>> {
  const value = await getKeyRecord(tx, record.scope, record.id)
  if (value === undefined) {
    addKeyRecord(tx, record)
    return record
  }
  return parseSameKey(value, record)
}

/**
 * Parses the stored record of an external key, and throws `corrupted` unless it says of the key what
 * `record` does, which the user just presented.
 */
export function parseSameKey(
  value: unknown,
  record: KeyRecord<KeyTypeName>,
): KeyRecord<KeyTypeName> {
  const stored = parseKeyRecord(value)
  for (const field of ['publicKey', ...keyType(record.type).fields]) {
    if (indexedDB.cmp(stored[field] ?? '', record[field] ?? '') !== 0) {
      throw corrupted(`${field} of stored key ${record.id} does not match the passkey`)
    }
  }
  return stored
}

export function putKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).put(record)
}

/** Deletes `record`, and returns whether there was one. */
export async function deleteKeyRecord(tx: IDBTransaction, record: IDBKeyRange): Promise<boolean> {
  const store = tx.objectStore(KEYS_STORE)
  if (!(await request(store.count(record)))) return false
  store.delete(record)
  return true
}

export function clearAll(tx: IDBTransaction): void {
  tx.objectStore(META_STORE).clear()
  tx.objectStore(KEYS_STORE).clear()
}

// `scope + '\0'` is the smallest UTF-16 string strictly greater than `scope`, so the half-open
// bound `[[scope], [scope + '\0'])` matches every compound key `[scope, id]` for ANY valid IDB
// key type (including malformed array-valued IDs) while excluding all other scopes.
function scopeRange(scope: string): IDBKeyRange {
  return IDBKeyRange.bound([scope], [`${scope}\0`], false, true)
}
