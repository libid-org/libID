import { type Bytes, copyBytes, isUint8Array } from './bytes.js'
import type { Changes } from './changes.js'
import type { Connection } from './connection.js'
import { VaultError, webCryptoError } from './errors.js'
import { MAX_APP_DATA_LENGTH } from './key-types/passkey.js'
import {
  type AddableKeyTypeName,
  type AppDataKeyTypeName,
  type InfoOf,
  isKeyTypeName,
  type KeyTypeName,
  keyType,
  type SignatureOf,
  type SignOptionsOf,
} from './key-types.js'
import { corrupted, type Fields } from './readers.js'
import {
  createKeyRecord,
  createUnprotectedHeader,
  isLabel,
  keyId,
  MAX_LABEL_LENGTH,
  parseKeyRecord,
  sameLock,
} from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import { sealDirect, sealHybrid } from './seal.js'
import {
  addKeyRecord,
  deleteKeyRecord,
  getKeyRecord,
  listKeyRecords,
  parseSameKey,
  putHeader,
} from './storage.js'
import type { KeyRecord, NewKey, PresentedKey, StoredKey } from './types.js'
import type { Unlock } from './unlock.js'

const ADD_FAILED = 'The browser failed to add the presented key'

type Simplify<T> = { [K in keyof T]: T[K] }

type IsUnion<T, Copy = T> = T extends unknown ? ([Copy] extends [T] ? false : true) : never

/**
 * Key-type-specific options tuple for `Vault.sign`.
 * Disallows options on unnarrowed unions (`KeyInfo`) because options are contravariant inputs;
 * narrow to a single key type first to pass type-specific options.
 */
type SignArgs<T extends KeyTypeName> = [IsUnion<T>] extends [false]
  ? SignOptionsOf<T> extends undefined
    ? []
    : [options?: SignOptionsOf<T>]
  : []

/** Public information about a stored key; readable without unlocking. */
export type KeyInfo<T extends KeyTypeName = KeyTypeName> = {
  [U in KeyTypeName]: Simplify<
    {
      readonly id: string
      /** Name of the vault owning this key. */
      readonly vault: string
      readonly type: U
      /** Public key bytes in the canonical encoding of `type`. */
      readonly publicKey: Uint8Array<ArrayBuffer>
      readonly createdAt: Date
      /** Optional immutable label assigned at generation time. */
      readonly label?: string
    } & InfoOf<U>
  >
}[T]

/** A stored record this build cannot read. `Vault.delete()` accepts it. */
export interface UnreadableKey {
  /** As found in storage: a string, unless something other than Vault wrote the record. */
  readonly id: IDBValidKey
  readonly vault: string
  /** `incompatible` if a newer version of Vault may read it, else `corrupted`. */
  readonly error: VaultError
}

/** Everything stored in a vault. */
export interface KeyList {
  /** Readable keys, oldest first. */
  readonly keys: KeyInfo[]
  /** Records that failed to parse. While any exist in the lock, `protect()` refuses to run. */
  readonly unreadable: UnreadableKey[]
}

export interface AddOptions {
  /** Well-formed UTF-16 string of 1 to 256 code units; immutable after creation. */
  readonly label?: string
}

export type GenerateOptions<T extends KeyTypeName = KeyTypeName> = AddOptions &
  (T extends AppDataKeyTypeName
    ? {
        /**
         * 1 to 40 bytes the passkey carries for good, such as the address of the account it is for:
         * `add()` returns them on a device that knows nothing else. Whoever provides the passkey can
         * read them.
         */
        readonly appData?: Uint8Array
      }
    : unknown)

/** Signature produced by `Vault.sign`, discriminated by key type. */
export type Signature<T extends KeyTypeName = KeyTypeName> = {
  [U in KeyTypeName]: Simplify<{ readonly type: U } & SignatureOf<U>>
}[T]

/** Sign options accepted by key type `T` (or `undefined` when none are accepted). */
export type SignOptions<T extends KeyTypeName = KeyTypeName> = SignOptionsOf<T>

/**
 * A named set of keys behind a lock, obtained from `lock.vault(name)`. The vaults of a lock are
 * protected, unlocked, and wiped together. Gives no access to its `Lock`: code that is handed only a
 * `Vault` cannot unlock or wipe anything, change protection, or reach other vaults.
 */
export class Vault {
  readonly #name: string
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock: Unlock

  /** @internal Use `lock.vault(name)`. */
  constructor(name: string, connection: Connection, changes: Changes, unlock: Unlock) {
    this.#name = name
    this.#connection = connection
    this.#changes = changes
    this.#unlock = unlock
  }

  get name(): string {
    return this.#name
  }

  /**
   * Generates a key inside this vault.
   * Sealed key types (`ed25519`, `secp256k1`, `ml-dsa-65`) never unlock or prompt;
   * prompting key types (`passkey`) start their prompt before any await, except that
   * `requireProtection` reads storage first until this lock object has seen a protected lock.
   */
  async generate<T extends KeyTypeName>(
    type: T,
    options?: GenerateOptions<T>,
  ): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    const { label, appData } = readKeyOptions(options, kind.takesAppData)
    const { signal } = this.#connection
    signal.throwIfAborted()
    const check = this.#unlock.checkMayStore()
    if (check) await check
    const key = await this.#fromKeyType(
      kind.generate({
        vault: this.#name,
        rpId: this.#unlock.rpId,
        signal,
        ...(label !== undefined && { label }),
        ...(appData && { appData }),
      }),
      'The browser failed to generate a key',
    )
    const { record } = await this.#store(type, label, key, false)
    this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Adopts an existing external key (such as a passkey on a fresh device) into this vault.
   * Starts its prompt before any await, with the same exception as `generate()`. If the vault
   * already holds this key, verifies the stored public key against the presented assertion and
   * returns it without a second prompt.
   */
  async add<T extends AddableKeyTypeName>(type: T, options?: AddOptions): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    if (!kind.canAdd) {
      throw new TypeError(`A key of type ${type} cannot be added, only generated`)
    }
    const { label } = readKeyOptions(options, false)
    const { signal } = this.#connection
    signal.throwIfAborted()
    const check = this.#unlock.checkMayStore()
    if (check) await check
    const context = { rpId: this.#unlock.rpId, signal }
    const presented = await this.#fromKeyType(kind.add(this.#name, context), ADD_FAILED)
    const stored = await readPresented(this.#unlock, this.#name, type, presented)
    if (stored) return keyInfo(stored) as KeyInfo<T>
    const key = await this.#fromKeyType(presented.complete(), ADD_FAILED)
    const { record, created } = await this.#store(type, label, key, true)
    if (created) this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Lists every key in this vault, oldest first (tie-broken by key id), apart from records this
   * build cannot read. Never prompts or unlocks.
   */
  async list(): Promise<KeyList> {
    const stored = await this.#unlock.transact('readonly', (tx) => listKeyRecords(tx, this.#name))
    const records: KeyRecord<KeyTypeName>[] = []
    const unreadable: UnreadableKey[] = []
    for (const [i, value] of stored.values.entries()) {
      try {
        records.push(parseKeyRecord(value))
      } catch (error) {
        if (!(error instanceof VaultError)) throw error
        const [, id] = stored.keys[i] as [string, IDBValidKey]
        unreadable.push({ id, vault: this.#name, error })
      }
    }
    records.sort((a, b) => a.createdAt - b.createdAt)
    return { keys: records.map(keyInfo), unreadable }
  }

  /**
   * Signs `data` with `key`. Private key material never leaves the lock; the produced
   * signature is verified under the stored public key before being returned. A key stored in the
   * lock signs only once the lock is protected (`unprotected`) and unlocked (`locked`); a passkey
   * asks the user itself.
   */
  async sign<K extends KeyInfo>(
    key: K,
    data: Uint8Array,
    ...args: SignArgs<K['type']>
  ): Promise<Signature<K['type']>> {
    const { id, type, fields } = this.#readKeyRef(key)
    if (typeof id !== 'string') throw new TypeError('key.id must be a string')
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    if (!isUint8Array(data)) throw new TypeError('data must be a Uint8Array')
    const message: Bytes = copyBytes(data)
    const kind = keyType(type)
    const parsedOptions = kind.parseSignOptions(args[0], message)
    const ref = kind.readRef?.(fields)
    if (ref && keyId(this.#name, type, ref.identity) !== id) {
      throw new TypeError(`Key ${id} does not match the supplied key reference`)
    }
    const { signal } = this.#connection
    signal.throwIfAborted()
    const load = async (): Promise<StoredKey> => {
      const stored = await this.#read(id)
      if (!stored) throw new VaultError('not-found', `No key ${id}`)
      if (stored.record.type !== type) {
        throw new TypeError(`Key ${id} is of type ${stored.record.type}, not the type given`)
      }
      return stored
    }
    const context = { rpId: this.#unlock.rpId, signal }
    const signature = await kind.sign(message, load, parsedOptions, context, ref)
    signal.throwIfAborted()
    return { ...signature, type } as Signature<K['type']>
  }

  /**
   * Deletes `key` from this vault, whether or not its record is readable. Deleting a missing key
   * is a no-op.
   */
  async delete(key: Pick<KeyInfo | UnreadableKey, 'id' | 'vault'>): Promise<void> {
    const { id } = this.#readKeyRef(key)
    let record: IDBKeyRange
    try {
      // Also copies the id, which may be an array or a date that the caller changes meanwhile.
      record = IDBKeyRange.only([this.#name, id])
    } catch {
      throw new TypeError('key.id must be a valid IndexedDB key')
    }
    const deleted = await this.#unlock.transact('readwrite', (tx) => deleteKeyRecord(tx, record))
    if (deleted) this.#changes.notify()
  }

  #readKeyRef(key: unknown): { id: unknown; type: unknown; fields: Fields } {
    if (typeof key !== 'object' || key === null || Array.isArray(key)) {
      throw new TypeError('key must be an object')
    }
    const fields = key as Fields
    const { id, vault, type } = fields
    if (vault !== this.#name) throw new TypeError(`The key is not of vault ${this.#name}`)
    return { id, type, fields }
  }

  /** Reads a key with the header of the same transaction, or `undefined` if the vault has no such key. */
  async #read(id: string) {
    const { header, value } = await this.#unlock.transact('readonly', async (tx, header) => ({
      header,
      value: await getKeyRecord(tx, this.#name, id),
    }))
    if (!header || value === undefined) return undefined
    return { record: parseKeyRecord(value), open: this.#unlock.openFor(header) }
  }

  /**
   * Stores a generated or recovered key, sealed to the header read just before and re-sealed if
   * another context changed it meanwhile. With `reuseExisting`, a record another context stored
   * for the same key is returned if it matches.
   */
  async #store(
    type: KeyTypeName,
    label: string | undefined,
    key: NewKey,
    reuseExisting: boolean,
  ): Promise<{ record: KeyRecord<KeyTypeName>; created: boolean }> {
    try {
      const outcome = await untilUnchanged(MAX_ATTEMPTS, async () => {
        const before = await this.#unlock.header()
        this.#unlock.assertMayStore(before)
        const header = before ?? (await createUnprotectedHeader())
        const seal =
          header.kind === 'none' ? sealDirect(header.key) : sealHybrid(header.wrappingPublicKey)
        const record = await createKeyRecord(type, this.#name, label, key, seal)
        return this.#unlock.transact('readwrite', async (tx, current) => {
          if (reuseExisting && current) {
            const existing = await getKeyRecord(tx, record.vault, record.id)
            if (existing !== undefined) {
              return { record: parseSameKey(existing, record), created: false }
            }
          }
          if (!sameLock(current, before)) return undefined
          if (!current) putHeader(tx, header)
          addKeyRecord(tx, record)
          return { record, created: true }
        })
      })
      if (!outcome) {
        this.#connection.signal.throwIfAborted()
        throw new VaultError('unavailable', 'The lock kept changing while storing the key')
      }
      return outcome
    } finally {
      key.erase()
    }
  }

  /** Awaits a key type's work, passing on `TypeError`s and `close()`, and classifying the rest. */
  async #fromKeyType<T>(pending: Promise<T>, message: string): Promise<T> {
    try {
      return await pending
    } catch (cause) {
      this.#connection.signal.throwIfAborted()
      if (cause instanceof TypeError) throw cause
      throw webCryptoError(message, cause)
    }
  }
}

/** Reads the stored record of a key the user presented, or `undefined` if the vault has none. */
export async function readPresented(
  unlock: Unlock,
  vault: string,
  type: KeyTypeName,
  presented: PresentedKey,
): Promise<KeyRecord<KeyTypeName> | undefined> {
  const id = keyId(vault, type, presented.identity)
  const value = await unlock.transact('readonly', (tx) => getKeyRecord(tx, vault, id))
  if (value === undefined) return undefined
  const record = parseKeyRecord(value)
  if (!presented.verifyStored(record)) {
    throw corrupted(`stored key ${id} does not match the presented credential`)
  }
  return record
}

/** Validates what an app may set on a new key; `appData` is a copy. */
export function readKeyOptions(
  options: unknown = {},
  takesAppData: boolean,
): { readonly label?: string; readonly appData?: Bytes } {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  const { label, appData, ...others } = options as Record<string, unknown>
  const [unknown] = Object.keys(others)
  if (unknown !== undefined) throw new TypeError(`Unknown option: ${unknown}`)
  if (label !== undefined && !isLabel(label)) {
    throw new TypeError(
      `A label must be a well-formed string of 1 to ${MAX_LABEL_LENGTH} UTF-16 code units`,
    )
  }
  if (appData === undefined) return label === undefined ? {} : { label }
  if (!takesAppData) throw new TypeError('appData is only for a new passkey')
  if (
    !isUint8Array(appData) ||
    appData.byteLength < 1 ||
    appData.byteLength > MAX_APP_DATA_LENGTH
  ) {
    throw new TypeError(`appData must be a Uint8Array of 1 to ${MAX_APP_DATA_LENGTH} bytes`)
  }
  return { ...(label !== undefined && { label }), appData: copyBytes(appData) }
}

export function keyInfo(record: KeyRecord<KeyTypeName>): KeyInfo {
  const { id, vault, type, publicKey, label } = record
  const extra = keyType(type).info(record)
  const createdAt = new Date(record.createdAt)
  return {
    id,
    vault,
    type,
    publicKey,
    ...extra,
    createdAt,
    ...(label !== undefined && { label }),
  } as KeyInfo
}
