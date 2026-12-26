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

export function getKeyRecord(tx: IDBTransaction, id: string): Promise<unknown> {
  return request(tx.objectStore(KEYS_STORE).get(id))
}

export interface StoredRecords {
  readonly keys: IDBValidKey[]
  readonly values: unknown[]
}

/** Reads every raw key record with its primary key. */
export async function listKeyRecords(tx: IDBTransaction): Promise<StoredRecords> {
  const store = tx.objectStore(KEYS_STORE)
  const [keys, values] = await Promise.all([
    request(store.getAllKeys()),
    request<unknown[]>(store.getAll()),
  ])
  return { keys, values }
}

export function putHeader(tx: IDBTransaction, header: HeaderRecord): void {
  tx.objectStore(META_STORE).put(header, HEADER_KEY)
}

export function addKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).add(record)
}

/** Adds the record of a passkey, or keeps the one already there, and returns what is stored. */
export async function keepOrAddKeyRecord(
  tx: IDBTransaction,
  record: KeyRecord<KeyTypeName>,
  vaultName: string,
): Promise<KeyRecord<KeyTypeName>> {
  const value = await getKeyRecord(tx, record.id)
  if (value === undefined) {
    addKeyRecord(tx, record)
    return record
  }
  return parseSameKey(value, record, vaultName)
}

/**
 * Parses the stored record of an external key, and throws `corrupted` unless it says of the key what
 * `record` does, which the user just presented.
 */
export function parseSameKey(
  value: unknown,
  record: KeyRecord<KeyTypeName>,
  vaultName: string,
): KeyRecord<KeyTypeName> {
  const stored = parseKeyRecord(value, vaultName)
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
