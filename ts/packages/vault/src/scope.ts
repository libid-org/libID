import { type Bytes, copyBytes, equalBytes, isUint8Array } from './bytes.js'
import type { Changes } from './changes.js'
import { type Connection, closedError } from './connection.js'
import { FORMAT_VERSION } from './db.js'
import { VaultError } from './errors.js'
import {
  type AddableKeyTypeName,
  type InfoOf,
  isKeyTypeName,
  type KeyTypeName,
  keyType,
  type SignatureOf,
  type SignOptionsOf,
} from './key-types.js'
import { corrupted, type Fields } from './readers.js'
import { isLabel, keyId, MAX_LABEL_LENGTH, parseKeyRecord } from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import {
  equalWrappingPublicKey,
  generateWrappingKeyPair,
  wrapUnprotectedMlKemSeed,
} from './seal.js'
import {
  addHeader,
  addKeyRecord,
  deleteKeyRecord,
  getKeyRecord,
  KEYS_STORE,
  listKeyRecords,
  META_STORE,
  readHeader,
} from './storage.js'
import type {
  HeaderRecord,
  KeyFields,
  KeyRecord,
  KeyType,
  NewKey,
  NewKeyRequest,
  StoredKey,
} from './types.js'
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

export interface GenerateOptions {
  /** Well-formed UTF-16 string of 1 to 256 code units; immutable after creation. */
  readonly label?: string
}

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
   * prompting key types (`passkey`) start their prompt before any await.
   */
  async generate<T extends KeyTypeName>(
    type: T,
    options: GenerateOptions = {},
  ): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const label = readLabelOption(options)
    if (this.#connection.closed) throw closedError()
    const request: NewKeyRequest = { scope: this.#name, ...(label !== undefined && { label }) }
    const kind = keyType(type)
    const record = kind.prompts
      ? (await this.#storePrompted(type, label, generateKey(kind, request), false)).record
      : await this.#storeUntilUnchanged(type, label, () => generateKey(kind, request))
    if (!record) {
      throw new VaultError('unavailable', 'The vault kept changing during key generation')
    }
    this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Adopts an existing external key (such as a passkey on a fresh device) into this scope.
   * Starts its prompt before any await. If the scope already holds this key, verifies the
   * stored public key against the presented assertion and returns it without a second prompt.
   */
  async add<T extends AddableKeyTypeName>(
    type: T,
    options: GenerateOptions = {},
  ): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    if (!kind.canAdd) {
      throw new TypeError(`A key of type ${type} cannot be added, only generated`)
    }
    const label = readLabelOption(options)
    if (this.#connection.closed) throw closedError()
    const pending = fromKeyType(kind.add(this.#name), ADD_FAILED)
    const presented = await pending
    const id = keyId(this.#name, type, presented.identity)
    let record = await this.#findKey(id)
    if (record) {
      if (presented.verifyStored && !presented.verifyStored(record)) {
        throw corrupted(`stored key ${record.id} does not match the presented credential`)
      }
      return keyInfo(record) as KeyInfo<T>
    }
    const completed = fromKeyType(presented.complete(), ADD_FAILED)
    const outcome = await this.#storePrompted(type, label, completed, true)
    record = outcome.record
    if (outcome.created) this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /** Lists every key in this scope, oldest first (tie-broken by key id). Never prompts or unlocks. */
  async list(): Promise<KeyInfo[]> {
    if (this.#connection.closed) throw closedError()
    const { header, values } = await this.#connection.transact(
      [META_STORE, KEYS_STORE],
      'readonly',
      async (tx) => {
        const header = await readHeader(tx)
        const values = await listKeyRecords(tx, this.#name)
        return { header, values }
      },
    )
    this.#unlock.see(header)
    const records = values.map(parseKeyRecord)
    return records
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(keyInfo)
  }

  /**
   * Signs `data` with `key`. Private key material never leaves the vault; the produced
   * signature is verified under the stored public key before being returned.
   */
  async sign<K extends KeyInfo>(
    key: K,
    data: Uint8Array,
    ...args: SignArgs<K['type']>
  ): Promise<Signature<K['type']>> {
    const { id, type, fields } = this.#readKeyRef(key)
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    if (!isUint8Array(data)) throw new TypeError('data must be a Uint8Array')
    const message: Bytes = copyBytes(data)
    const kind = keyType(type)
    const parsedOptions = kind.parseSignOptions
      ? kind.parseSignOptions(args[0], message)
      : undefined
    if (kind.identityFromRef) {
      const refIdentity = kind.identityFromRef(fields)
      if (keyId(this.#name, type, refIdentity) !== id) {
        throw new TypeError(`Key ${id} does not match the supplied key reference`)
      }
    }
    if (this.#connection.closed) throw closedError()
    const load = async (): Promise<StoredKey> => {
      const stored = await this.#loadKey(id)
      if (stored.record.type !== type) throw typeMismatch(id, stored.record.type)
      return stored
    }
    const signature = await kind.sign(fields, message, load, parsedOptions)
    return { ...signature, type } as Signature<K['type']>
  }

  /** Deletes `key` from this scope. Deleting a missing key is a no-op; fails closed on corrupt or incompatible storage. */
  async delete(key: KeyInfo): Promise<void> {
    const { id, type } = this.#readKeyRef(key)
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    if (this.#connection.closed) throw closedError()
    const { header, otherType, deleted } = await this.#connection.transact(
      [META_STORE, KEYS_STORE],
      'readwrite',
      async (tx) => {
        const header = await readHeader(tx)
        // Check protected-header consistency BEFORE mutating storage so a tampered header aborts the tx.
        this.#unlock.assertHeaderConsistent(header)
        const raw = await getKeyRecord(tx, this.#name, id)
        if (raw === undefined) {
          return { header, otherType: undefined, deleted: false }
        }
        // Full synchronous parse + deterministic keyId verification fails closed before deletion.
        const stored = parseKeyRecord(raw)
        if (stored.type !== type) {
          return { header, otherType: stored.type, deleted: false }
        }
        deleteKeyRecord(tx, this.#name, id)
        return { header, otherType: undefined, deleted: true }
      },
    )
    this.#unlock.see(header)
    if (otherType !== undefined) throw typeMismatch(id, otherType)
    if (deleted) this.#changes.notify()
  }

  #readKeyRef(key: unknown): { id: string; type: unknown; fields: Fields } {
    if (typeof key !== 'object' || key === null || Array.isArray(key)) {
      throw new TypeError('key must be an object')
    }
    const fields = key as Fields
    const { id, scope, type } = fields
    if (typeof id !== 'string') throw new TypeError('key.id must be a string')
    if (scope !== this.#name) throw new TypeError(`Key ${id} is not of scope ${this.#name}`)
    return { id, type, fields }
  }

  async #findKey(id: string): Promise<KeyRecord<KeyTypeName> | undefined> {
    const { header, value } = await this.#connection.transact(
      [META_STORE, KEYS_STORE],
      'readonly',
      async (tx) => {
        const header = await readHeader(tx)
        const value = header ? await getKeyRecord(tx, this.#name, id) : undefined
        return { header, value }
      },
    )
    this.#unlock.see(header)
    return value === undefined ? undefined : parseKeyRecord(value)
  }

  async #loadKey(id: string): Promise<StoredKey & { readonly record: KeyRecord<KeyTypeName> }> {
    const { header, value } = await this.#connection.transact(
      [META_STORE, KEYS_STORE],
      'readonly',
      async (tx) => {
        const header = await readHeader(tx)
        const value = await getKeyRecord(tx, this.#name, id)
        return { header, value }
      },
    )
    this.#unlock.see(header)
    if (value === undefined || !header) throw new VaultError('not-found', `No key ${id}`)
    const record = parseKeyRecord(value)
    return { header, record, wrappingPrivateKey: () => this.#unlock.wrappingPrivateKey(header) }
  }

  async #headerForWrite(): Promise<{ header: HeaderRecord; isNew: boolean }> {
    const stored = await this.#connection.transact([META_STORE, KEYS_STORE], 'readonly', readHeader)
    this.#unlock.see(stored)
    if (stored) return { header: stored, isNew: false }
    const created = await createUnprotectedHeader()
    return { header: created, isNew: true }
  }

  async #storeUntilUnchanged(
    type: KeyTypeName,
    label: string | undefined,
    generate: () => Promise<NewKey>,
  ): Promise<KeyRecord<KeyTypeName> | undefined> {
    return untilUnchanged(MAX_ATTEMPTS, async () => {
      const { header, isNew } = await this.#headerForWrite()
      const generated = await generate()
      try {
        const record = await this.#prepareKeyRecord(type, label, header, generated)
        const written = await this.#commitKeyRecord(record, header, isNew)
        return written ? record : undefined
      } finally {
        generated.erase()
      }
    })
  }

  /**
   * Commits an already-prompted key without re-prompting on concurrent header races.
   * Reads the real header first (avoiding throwaway hybrid wrapping key generation when populated),
   * and on concurrent `add()` convergence verifies that the existing record's publicKey matches.
   */
  async #storePrompted(
    type: KeyTypeName,
    label: string | undefined,
    pending: Promise<NewKey>,
    reuseExisting: boolean,
  ): Promise<{ record: KeyRecord<KeyTypeName>; created: boolean }> {
    const generated = await pending
    try {
      const outcome = await untilUnchanged(MAX_ATTEMPTS, async () => {
        const { header, isNew } = await this.#headerForWrite()
        const record = await this.#prepareKeyRecord(type, label, header, generated)
        const committed = await this.#connection.transact(
          [META_STORE, KEYS_STORE],
          'readwrite',
          async (tx) => {
            const current = await readHeader(tx)
            this.#unlock.assertHeaderConsistent(current)
            if (reuseExisting && current !== undefined) {
              const existing = await getKeyRecord(tx, record.scope, record.id)
              if (existing !== undefined) {
                return { status: 'existing' as const, header: current, existing }
              }
            }
            if (!current) {
              if (!isNew) return { status: 'retry' as const, header: undefined }
              addHeader(tx, header)
              addKeyRecord(tx, record)
              return { status: 'written' as const, header }
            }
            if (!equalWrappingPublicKey(current.wrappingPublicKey, header.wrappingPublicKey)) {
              return { status: 'retry' as const, header: current }
            }
            addKeyRecord(tx, record)
            return { status: 'written' as const, header: current }
          },
        )
        this.#unlock.see(committed.header)
        if (committed.status === 'retry') return undefined
        if (committed.status === 'existing') {
          const parsed = parseKeyRecord(committed.existing)
          if (!equalBytes(parsed.publicKey, record.publicKey)) {
            throw corrupted(`stored key ${parsed.id} does not match the recovered public key`)
          }
          return { record: parsed, created: false }
        }
        return { record, created: true }
      })
      if (!outcome) {
        throw new VaultError('unavailable', 'The vault kept changing while storing the key')
      }
      return outcome
    } finally {
      generated.erase()
    }
  }

  async #prepareKeyRecord(
    type: KeyTypeName,
    label: string | undefined,
    header: HeaderRecord,
    generated: NewKey,
  ): Promise<KeyRecord<KeyTypeName>> {
    const scope = this.#name
    const id = keyId(scope, type, generated.identity)
    const fields: KeyFields<KeyTypeName> = {
      v: FORMAT_VERSION,
      scope,
      id,
      type,
      publicKey: generated.publicKey,
      createdAt: Date.now(),
      ...(label !== undefined && { label }),
    }
    const part = await generated.part(fields, header)
    return { ...fields, ...part }
  }

  async #commitKeyRecord(
    record: KeyRecord<KeyTypeName>,
    header: HeaderRecord,
    isNew: boolean,
  ): Promise<boolean> {
    const committed = await this.#connection.transact(
      [META_STORE, KEYS_STORE],
      'readwrite',
      async (tx) => {
        const current = await readHeader(tx)
        this.#unlock.assertHeaderConsistent(current)
        if (!current) {
          if (!isNew) return { written: false, header: undefined }
          addHeader(tx, header)
          addKeyRecord(tx, record)
          return { written: true, header }
        }
        if (!equalWrappingPublicKey(current.wrappingPublicKey, header.wrappingPublicKey)) {
          return { written: false, header: current }
        }
        addKeyRecord(tx, record)
        return { written: true, header: current }
      },
    )
    this.#unlock.see(committed.header)
    return committed.written
  }
}

function generateKey(
  kind: KeyType<object, object, object, unknown>,
  request: NewKeyRequest,
): Promise<NewKey> {
  return fromKeyType(kind.generate(request), 'The browser failed to generate a key')
}

async function fromKeyType<T>(pending: Promise<T>, message: string): Promise<T> {
  try {
    return await pending
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    throw new VaultError('unavailable', message, { cause })
  }
}

function readLabelOption(options: unknown): string | undefined {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  const obj = options as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== 'label') throw new TypeError(`Unknown option: ${key}`)
  }
  const { label } = obj
  if (label !== undefined && !isLabel(label)) {
    throw new TypeError(
      `A label must be a well-formed string of 1 to ${MAX_LABEL_LENGTH} UTF-16 code units`,
    )
  }
  return label
}

async function createUnprotectedHeader(): Promise<HeaderRecord> {
  try {
    const wrapping = await generateWrappingKeyPair(false)
    try {
      const wrappedMlKem = await wrapUnprotectedMlKemSeed(
        FORMAT_VERSION,
        wrapping.publicKey,
        wrapping.mlKemSeed,
      )
      return {
        v: FORMAT_VERSION,
        wrappingPublicKey: wrapping.publicKey,
        protection: {
          kind: 'none',
          p256PrivateKey: wrapping.p256PrivateKey,
          ...wrappedMlKem,
        },
      }
    } finally {
      wrapping.erase()
    }
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    throw new VaultError('unavailable', 'WebCrypto failed to initialize vault wrapping keys', {
      cause,
    })
  }
}

function keyInfo(record: KeyRecord<KeyTypeName>): KeyInfo {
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

function typeMismatch(id: string, stored: KeyTypeName): TypeError {
  return new TypeError(`Key ${id} is of type ${stored}, not the type given`)
}
