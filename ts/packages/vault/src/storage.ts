import { request, type Store } from './db.js'
import { insteadOfCorrupted } from './errors.js'
import { type KeyTypeName, keyType } from './key-types.js'
import { corrupted } from './readers.js'
import { parseHeader, parseKeyRecord, readPasswordKey } from './records.js'
import type { HeaderRecord, KeyRecord } from './types.js'

// Record-level IndexedDB helpers executed inside a transaction (no async crypto).

export const META_STORE = 'meta' satisfies Store
export const KEYS_STORE = 'keys' satisfies Store
export const HEADER_KEY = 'header'
export const PASSWORD_KEY = 'password'

/**
 * Reads and validates `meta/header`, or returns `undefined` for an empty lock.
 * Fails closed (`corrupted`) if key records exist without a header, since a deleted header must
 * never make a lock look empty.
 */
export async function readHeader(tx: IDBTransaction): Promise<HeaderRecord | undefined> {
  const value = await request<unknown>(tx.objectStore(META_STORE).get(HEADER_KEY))
  if (value !== undefined) return parseHeader(value)
  if (await request(tx.objectStore(KEYS_STORE).count())) {
    throw corrupted('key records exist without a lock header')
  }
  return undefined
}

export function getKeyRecord(tx: IDBTransaction, vault: string, id: string): Promise<unknown> {
  return request(tx.objectStore(KEYS_STORE).get([vault, id]))
}

export interface StoredRecords {
  readonly keys: IDBValidKey[]
  readonly values: unknown[]
}

/** Reads the raw records of `vault`, or of every vault, with their primary keys. */
export async function listKeyRecords(tx: IDBTransaction, vault?: string): Promise<StoredRecords> {
  const store = tx.objectStore(KEYS_STORE)
  const range = vault === undefined ? undefined : vaultRange(vault)
  const [keys, values] = await Promise.all([
    request(store.getAllKeys(range)),
    request<unknown[]>(store.getAll(range)),
  ])
  return { keys, values }
}

/** Stores `header`, and `passwordKey` if the header comes with a new password. */
export function putHeader(tx: IDBTransaction, header: HeaderRecord, passwordKey?: CryptoKey): void {
  const meta = tx.objectStore(META_STORE)
  meta.put(header, HEADER_KEY)
  if (passwordKey) meta.put(passwordKey, PASSWORD_KEY)
  else if (header.kind === 'none' || !header.methods.some(({ type }) => type === 'password')) {
    meta.delete(PASSWORD_KEY)
  }
}

/**
 * Reads the browser-held key next to the password. It is not in the header, because a browser that
 * cannot restore a `CryptoKey` returns nothing of the record it is in: WebKit encrypts each under a
 * key in the Keychain. The passkeys in the header still have to work then.
 */
export function getPasswordKey(tx: IDBTransaction): Promise<CryptoKey> {
  return insteadOfCorrupted(
    'method-failed',
    'The browser no longer has the key that it kept next to the password',
    async () => readPasswordKey(await request(tx.objectStore(META_STORE).get(PASSWORD_KEY))),
  )
}

export function addKeyRecord(tx: IDBTransaction, record: KeyRecord): void {
  tx.objectStore(KEYS_STORE).add(record)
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

// `vault + '\0'` is the smallest UTF-16 string strictly greater than `vault`, so the half-open
// bound `[[vault], [vault + '\0'])` matches every compound key `[vault, id]` for ANY valid IDB
// key type (including malformed array-valued IDs) while excluding all other vaults.
function vaultRange(vault: string): IDBKeyRange {
  return IDBKeyRange.bound([vault], [`${vault}\0`], false, true)
}
