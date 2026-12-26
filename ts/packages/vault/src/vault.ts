import { type Bytes, copyBytes, isUint8Array } from './bytes.js'
import type { Changes } from './changes.js'
import { VaultError, webCryptoError } from './errors.js'
import { type AddableKeyTypeName, isKeyTypeName, type KeyTypeName, keyType } from './key-types.js'
import {
  type AddOptions,
  type GenerateOptions,
  type KeyInfo,
  type KeyList,
  keyInfo,
  readKeyOptions,
  readPresented,
  type SignArgs,
  type Signature,
  type UnreadableKey,
} from './keys.js'
import { internalsOf, Lock } from './lock.js'
import type { Fields } from './readers.js'
import {
  createKeyRecord,
  createUnprotectedHeader,
  isVaultName,
  keyId,
  MAX_VAULT_NAME_LENGTH,
  parseKeyRecord,
  sameLock,
} from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import {
  addKeyRecord,
  deleteKeyRecord,
  getKeyRecord,
  listKeyRecords,
  parseSameKey,
  putHeader,
} from './storage.js'
import type {
  HeaderRecord,
  KeyRecord,
  NewKey,
  SeenPasskey,
  SignContext,
  StoredKey,
} from './types.js'
import type { Unlock } from './unlock.js'

const ADD_FAILED = 'The browser failed to add the presented key'

/**
 * A named set of keys behind a lock. The vaults of a lock are protected, unlocked, and wiped
 * together. Gives no access to its `Lock`: code that is handed only a `Vault` cannot unlock or wipe
 * anything, change protection, or reach other vaults.
 */
export class Vault {
  readonly #name: string
  readonly #changes: Changes
  readonly #unlock: Unlock

  /**
   * The vault `name` behind `lock`, which need not hold any key yet. Does no I/O. A well-formed
   * string of 1 to 1024 UTF-16 code units, chosen for good and the same on every device: key ids and
   * passkeys carry a hash of it. Apps that share an `rpId` need different names, or `add()` takes a
   * passkey of one for a key of the other.
   */
  constructor(lock: Lock, name: string) {
    if (!(lock instanceof Lock)) throw new TypeError('lock must be a Lock')
    if (!isVaultName(name)) {
      throw new TypeError(
        `A vault name must be a well-formed string of 1 to ${MAX_VAULT_NAME_LENGTH} UTF-16 code units`,
      )
    }
    const { changes, unlock } = internalsOf(lock)
    unlock.signal.throwIfAborted()
    this.#name = name
    this.#changes = changes
    this.#unlock = unlock
  }

  get name(): string {
    return this.#name
  }

  /**
   * Generates a key inside this vault.
   * Sealed key types (`ed25519`, `secp256k1`, `ml-dsa-65`) never unlock or prompt;
   * prompting key types (`passkey`) start their prompt before any await.
   */
  async generate<T extends KeyTypeName>(
    type: T,
    options?: GenerateOptions<T>,
  ): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    const { label, appData } = readKeyOptions(options, kind.takesAppData && 'appData')
    const { signal } = this.#unlock
    signal.throwIfAborted()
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
    const { record } = await this.#store(type, label, key, signal)
    this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Adopts an existing external key (such as a passkey on a fresh device) into this vault.
   * Starts its prompt before any await. A passkey takes a second prompt, unless it last unlocked or
   * was set up for the lock through the same `Lock`, or the vault already holds it: then the stored
   * public key is verified against the presented assertion. With `unlock`, the prompt that unlocks
   * the lock is enough. Should adding fail after that, the lock stays unlocked.
   */
  async add<T extends AddableKeyTypeName>(type: T, options?: AddOptions): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    if (!kind.canAdd) {
      throw new TypeError(`A key of type ${type} cannot be added, only generated`)
    }
    const { label, unlock } = readKeyOptions(options, 'unlock')
    if (unlock !== undefined) this.#checkLock(unlock)
    const { signal } = this.#unlock
    signal.throwIfAborted()
    const addSeen = unlock !== undefined
    // What is added is the passkey of this very lock, so `lock()` and `wipe()` cancel it.
    const session = addSeen ? this.#unlock.session : signal
    if (addSeen && !this.#unlock.unlocked) await this.#unlock.unlockByPasskey()
    session.throwIfAborted()
    const { rpId, seen } = this.#unlock
    const learn = (passkey: SeenPasskey) => {
      if (!session.aborted) this.#unlock.seen = passkey
    }
    const context = { rpId, signal: session, seen, addSeen, learn }
    const presented = await this.#fromKeyType(kind.add(this.#name, context), ADD_FAILED)
    const mayAdd = () => {
      session.throwIfAborted()
      // Another tab may have removed it from the lock, or the user picked another one.
      if (addSeen && !(this.#unlock.isUnlockedBy(presented.identity) ?? !seen)) {
        throw new VaultError('not-found', 'The presented passkey does not unlock the lock')
      }
    }
    const stored = await readPresented(this.#unlock, this.#name, type, presented, session)
    mayAdd()
    if (stored) return keyInfo(stored) as KeyInfo<T>
    const key = await this.#fromKeyType(presented.complete(), ADD_FAILED)
    const { record, created } = await this.#store(type, label, key, session, mayAdd)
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
   * asks the user itself, and with `unlock` that one prompt unlocks the lock too.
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
    const { signal } = this.#unlock
    signal.throwIfAborted()
    const load = async (): Promise<StoredKey> => {
      const stored = await this.#read(id, signal)
      if (!stored) throw new VaultError('not-found', `No key ${id}`)
      if (stored.record.type !== type) {
        throw new TypeError(`Key ${id} is of type ${stored.record.type}, not the type given`)
      }
      return stored
    }
    const context: SignContext = {
      rpId: this.#unlock.rpId,
      signal,
      unlockWith: (lock, credentialId, ask) => {
        this.#checkLock(lock)
        return this.#unlock.unlockWith(credentialId, ask)
      },
    }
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

  /** Whoever has only the vault must not be able to unlock it. */
  #checkLock(lock: unknown): void {
    if (!(lock instanceof Lock) || internalsOf(lock).unlock !== this.#unlock) {
      throw new TypeError('unlock must be the lock of this vault')
    }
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
  async #read(id: string, signal: AbortSignal) {
    const body = async (tx: IDBTransaction, header: HeaderRecord | undefined) => ({
      header,
      value: await getKeyRecord(tx, this.#name, id),
    })
    const { header, value } = await this.#unlock.transact('readonly', body, signal)
    if (!header || value === undefined) return undefined
    return { record: parseKeyRecord(value), open: this.#unlock.openFor(header) }
  }

  /**
   * Stores a generated or recovered key, sealed to the header read just before and re-sealed if
   * another context changed it meanwhile. With `mayAdd`, which throws if the key must not be stored
   * after all, a record another context stored for the same key is returned if it matches.
   */
  async #store(
    type: KeyTypeName,
    label: string | undefined,
    key: NewKey,
    signal: AbortSignal,
    mayAdd?: () => void,
  ): Promise<{ record: KeyRecord<KeyTypeName>; created: boolean }> {
    try {
      const outcome = await untilUnchanged(MAX_ATTEMPTS, async () => {
        const before = await this.#unlock.header(signal)
        const header = before ?? (await createUnprotectedHeader())
        const seal = this.#unlock.sealTo(header)
        const record = await createKeyRecord(type, this.#name, label, key, seal)
        return this.#unlock.transact(
          'readwrite',
          async (tx, current) => {
            if (mayAdd && current) {
              const existing = await getKeyRecord(tx, record.vault, record.id)
              mayAdd()
              if (existing !== undefined) {
                return { record: parseSameKey(existing, record), created: false }
              }
            }
            if (!sameLock(current, before)) return undefined
            if (!current) putHeader(tx, header)
            addKeyRecord(tx, record)
            return { record, created: true }
          },
          signal,
        )
      })
      if (!outcome) {
        signal.throwIfAborted()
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
      this.#unlock.signal.throwIfAborted()
      if (cause instanceof TypeError) throw cause
      throw webCryptoError(message, cause)
    }
  }
}
