import { type Bytes, copyBytes, isUint8Array } from './bytes.js'
import type { VaultError } from './errors.js'
import { MAX_APP_DATA_LENGTH } from './key-types/passkey.js'
import {
  type AppDataKeyTypeName,
  type InfoOf,
  type KeyTypeName,
  keyType,
  type SignatureOf,
  type SignOptionsOf,
} from './key-types.js'
import type { Lock } from './lock.js'
import { corrupted } from './readers.js'
import { isLabel, keyId, MAX_LABEL_LENGTH, parseKeyRecord } from './records.js'
import { getKeyRecord } from './storage.js'
import type { KeyRecord, PresentedKey } from './types.js'
import type { Unlock } from './unlock.js'

type Simplify<T> = { [K in keyof T]: T[K] }

type IsUnion<T, Copy = T> = T extends unknown ? ([Copy] extends [T] ? false : true) : never

/**
 * Key-type-specific options tuple for `Vault.sign`.
 * Disallows options on unnarrowed unions (`KeyInfo`) because options are contravariant inputs;
 * narrow to a single key type first to pass type-specific options.
 */
export type SignArgs<T extends KeyTypeName> = [IsUnion<T>] extends [false]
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
  /**
   * Add the passkey that unlocks this, the lock of the vault, by the same prompt. One that
   * unlocked it before, or was just created for it, is added without a prompt. Another passkey
   * needs a call without this. If a password unlocked it, the user picks one of its passkeys, or
   * any if it has none.
   */
  readonly unlock?: Lock
}

export type GenerateOptions<T extends KeyTypeName = KeyTypeName> = Pick<AddOptions, 'label'> &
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

/** Reads the stored record of a key the user presented, or `undefined` if the vault has none. */
export async function readPresented(
  unlock: Unlock,
  vault: string,
  type: KeyTypeName,
  presented: PresentedKey,
  signal: AbortSignal,
): Promise<KeyRecord<KeyTypeName> | undefined> {
  const id = keyId(vault, type, presented.identity)
  const value = await unlock.transact('readonly', (tx) => getKeyRecord(tx, vault, id), signal)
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
  takes?: 'appData' | 'unlock' | false,
): { readonly label?: string; readonly appData?: Bytes; readonly unlock?: unknown } {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  const { label, appData, unlock, ...others } = options as Record<string, unknown>
  const [unknown] = Object.keys(others)
  if (unknown !== undefined) throw new TypeError(`Unknown option: ${unknown}`)
  if (unlock !== undefined && takes !== 'unlock') throw new TypeError('unlock is only for add()')
  const read = {
    ...(label !== undefined && { label: readLabel(label) }),
    ...(unlock !== undefined && { unlock }),
  }
  if (appData === undefined) return read
  if (takes !== 'appData') throw new TypeError('appData is only for a new passkey')
  return { ...read, appData: readAppData(appData) }
}

export function readLabel(label: unknown): string | undefined {
  if (label === undefined || isLabel(label)) return label
  throw new TypeError(
    `A label must be a well-formed string of 1 to ${MAX_LABEL_LENGTH} UTF-16 code units`,
  )
}

/** Copies the bytes an app gives a new passkey to carry. */
export function readAppData(appData: unknown): Bytes | undefined {
  if (appData === undefined) return undefined
  if (
    !isUint8Array(appData) ||
    appData.byteLength < 1 ||
    appData.byteLength > MAX_APP_DATA_LENGTH
  ) {
    throw new TypeError(`appData must be a Uint8Array of 1 to ${MAX_APP_DATA_LENGTH} bytes`)
  }
  return copyBytes(appData)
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
