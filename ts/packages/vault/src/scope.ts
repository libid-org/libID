import { type Bytes, copyBytes, equalBytes, isUint8Array } from './bytes.js'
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
  sameVault,
} from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import { sealDirect, sealHybrid } from './seal.js'
import {
  addKeyRecord,
  deleteKeyRecord,
  getKeyRecord,
  listKeyRecords,
  putHeader,
} from './storage.js'
import type { KeyRecord, NewKey, PresentedKey, StoredKey } from './types.js'
import type { Unlock } from './unlock.js'

const ADD_FAILED = 'The browser failed to add the presented key'

type Simplify<T> = { [K in keyof T]: T[K] }

type IsUnion<T, Copy = T> = T extends unknown ? ([Copy] extends [T] ? false : true) : never

/**
 * Key-type-specific options tuple for `Scope.sign`.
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
      /** Name of the scope owning this key. */
      readonly scope: string
      readonly type: U
      /** Public key bytes in the canonical encoding of `type`. */
      readonly publicKey: Uint8Array<ArrayBuffer>
      readonly createdAt: Date
      /** Optional immutable label assigned at generation time. */
      readonly label?: string
    } & InfoOf<U>
  >
}[T]

/** A stored record this build cannot read. `Scope.delete()` accepts it. */
export interface UnreadableKey {
  /** As found in storage: a string, unless something other than Vault wrote the record. */
  readonly id: IDBValidKey
  readonly scope: string
  /** `incompatible` if a newer version of Vault may read it, else `corrupted`. */
  readonly error: VaultError
}

/** Everything stored in a scope. */
export interface KeyList {
  /** Readable keys, oldest first. */
  readonly keys: KeyInfo[]
  /** Records that failed to parse. While any exist in the vault, `protect()` refuses to run. */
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

/** Signature produced by `Scope.sign`, discriminated by key type. */
export type Signature<T extends KeyTypeName = KeyTypeName> = {
  [U in KeyTypeName]: Simplify<{ readonly type: U } & SignatureOf<U>>
}[T]

/** Sign options accepted by key type `T` (or `undefined` when none are accepted). */
export type SignOptions<T extends KeyTypeName = KeyTypeName> = SignOptionsOf<T>

/**
 * Named group of keys inside a vault, obtained from `vault.scope(name)`.
 * Holds no reference back to the owning `Vault`, so callers handed only a `Scope`
 * cannot wipe the vault, change protection, or access other scopes.
 */
export class Scope {
  readonly #name: string
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock: Unlock

  /** @internal Use `vault.scope(name)`. */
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
   * Generates a key inside this scope.
   * Sealed key types (`ed25519`, `secp256k1`, `ml-dsa-65`) never unlock or prompt;
   * prompting key types (`passkey`) start their prompt before any await, except that
   * `requireProtection` reads storage first until this vault object has seen a protected vault.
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
        scope: this.#name,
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
   * Adopts an existing external key (such as a passkey on a fresh device) into this scope.
   * Starts its prompt before any await, with the same exception as `generate()`. If the scope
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
   * Lists every key in this scope, oldest first (tie-broken by key id), apart from records this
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
        unreadable.push({ id, scope: this.#name, error })
      }
    }
    records.sort((a, b) => a.createdAt - b.createdAt)
    return { keys: records.map(keyInfo), unreadable }
  }

  /**
   * Signs `data` with `key`. Private key material never leaves the vault; the produced
   * signature is verified under the stored public key before being returned. A key stored in the
   * vault signs only once the vault is protected (`unprotected`) and unlocked (`locked`); a passkey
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
    let refIdentity: Bytes | undefined
    if (kind.identityFromRef) {
      refIdentity = kind.identityFromRef(fields)
      if (keyId(this.#name, type, refIdentity) !== id) {
        throw new TypeError(`Key ${id} does not match the supplied key reference`)
      }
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
    const signature = await kind.sign(message, load, parsedOptions, context, refIdentity)
    signal.throwIfAborted()
    return { ...signature, type } as Signature<K['type']>
  }

  /**
   * Deletes `key` from this scope, whether or not its record is readable. Deleting a missing key
   * is a no-op.
   */
  async delete(key: Pick<KeyInfo | UnreadableKey, 'id' | 'scope'>): Promise<void> {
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
    const { id, scope, type } = fields
    if (scope !== this.#name) throw new TypeError(`The key is not of scope ${this.#name}`)
    return { id, type, fields }
  }

  /** Reads a key with the header of the same transaction, or `undefined` if the scope has no such key. */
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
   * for the same key is returned if its public key matches.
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
            const existing = await getKeyRecord(tx, record.scope, record.id)
            if (existing !== undefined) return { existing }
          }
          if (!sameVault(current, before)) return undefined
          if (!current) putHeader(tx, header)
          addKeyRecord(tx, record)
          return { record }
        })
      })
      if (!outcome) {
        this.#connection.signal.throwIfAborted()
        throw new VaultError('unavailable', 'The vault kept changing while storing the key')
      }
      if (outcome.record) return { record: outcome.record, created: true }
      const existing = parseKeyRecord(outcome.existing)
      if (!equalBytes(existing.publicKey, key.publicKey)) {
        throw corrupted(`stored key ${existing.id} does not match the recovered public key`)
      }
      return { record: existing, created: false }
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

/** Reads the stored record of a key the user presented, or `undefined` if the scope has none. */
export async function readPresented(
  unlock: Unlock,
  scope: string,
  type: KeyTypeName,
  presented: PresentedKey,
): Promise<KeyRecord<KeyTypeName> | undefined> {
  const id = keyId(scope, type, presented.identity)
  const value = await unlock.transact('readonly', (tx) => getKeyRecord(tx, scope, id))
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
  const { id, scope, type, publicKey, label } = record
  const extra = keyType(type).info(record)
  const createdAt = new Date(record.createdAt)
  return {
    id,
    scope,
    type,
    publicKey,
    ...extra,
    createdAt,
    ...(label !== undefined && { label }),
  } as KeyInfo
}
