import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, encode, equalBytes, isString, toBase64Url } from './bytes.js'
import { FORMAT_VERSION } from './db.js'
import { VaultError, webCryptoError } from './errors.js'
import { isKeyTypeName, isWellFormedKeyTypeName, type KeyTypeName, keyType } from './key-types.js'
import { isP256Spki } from './p256-spki.js'
import { SALT_LENGTH, UNLOCK_KIND } from './protection.js'
import {
  assertOnlyFields,
  corrupted,
  type Fields,
  readBytes,
  readMinBytes,
  readObject,
  readString,
  readUint,
} from './readers.js'
import {
  AES_GCM_256,
  AES_GCM_TAG_LENGTH,
  IV_LENGTH,
  isMlKemPublicKey,
  ML_KEM_PUBLIC_KEY_LENGTH,
  ML_KEM_SEED_LENGTH,
  randomBytes,
  SEAL_KEY_USAGES,
  type WrappingPublicKey,
} from './seal.js'
import type { HeaderRecord, KeyRecord, ProtectedHeader, UnprotectedHeader } from './types.js'
import { MAX_CREDENTIAL_ID_LENGTH } from './webauthn.js'

// Storage format v1 key-id domain separator and metadata bounds.
const DOMAIN_KEY_ID = 'vault/v1/key-id'
/** Long enough for any origin so cross-origin host wrappers can name scopes by origin. */
export const MAX_SCOPE_NAME_LENGTH = 1024
/** Maximum label length in UTF-16 code units. */
export const MAX_LABEL_LENGTH = 256
/** Maximum timestamp representable as a valid JS Date (ECMA-262 §21.4.1.1). */
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000

const KEY_FIELDS = ['v', 'scope', 'id', 'type', 'publicKey', 'createdAt', 'label'] as const

const PROTECTED_BYTES = [
  'credentialId',
  'salt',
  'p256Iv',
  'wrappedP256PrivateKey',
  'mlKemIv',
  'wrappedMlKemSeed',
] as const satisfies readonly (keyof ProtectedHeader)[]
const UNPROTECTED_ID_LENGTH = 16

/** Well-formed UTF-16 string of 1..MAX_SCOPE_NAME_LENGTH code units (compared literally, no normalization). */
export function isScopeName(value: unknown): value is string {
  return isWellFormedBoundedString(value, MAX_SCOPE_NAME_LENGTH)
}

/** Well-formed UTF-16 string of 1..MAX_LABEL_LENGTH code units. */
export function isLabel(value: unknown): value is string {
  return isWellFormedBoundedString(value, MAX_LABEL_LENGTH)
}

function isWellFormedBoundedString(value: unknown, maxLength: number): value is string {
  return (
    isString(value) && value.length >= 1 && value.length <= maxLength && isWellFormedUtf16(value)
  )
}

/** Checks that a JS string contains no unpaired UTF-16 surrogates (ES2022-compatible). */
function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return false
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function readVersion(value: unknown, name: string): typeof FORMAT_VERSION {
  if (value !== FORMAT_VERSION) throw corrupted(name)
  return FORMAT_VERSION
}

function readScopeName(value: unknown, name: string): string {
  if (!isScopeName(value)) throw corrupted(name)
  return value
}

function readLabel(value: unknown, name: string): string {
  if (!isLabel(value)) throw corrupted(name)
  return value
}

function readTimestamp(value: unknown, name: string): number {
  const n = readUint(value, name)
  if (n > MAX_TIMESTAMP_MS) throw corrupted(name)
  return n
}

function readKeyType(value: unknown, name: string): KeyTypeName {
  if (isKeyTypeName(value)) return value
  if (isWellFormedKeyTypeName(value)) {
    throw new VaultError('incompatible', `Unknown key type: ${name} is ${value}`)
  }
  throw corrupted(name)
}

function readPublicKey(value: unknown, name: string, type: KeyTypeName): Bytes {
  const bytes = readBytes(value, name)
  if (!keyType(type).isPublicKey(bytes)) throw corrupted(name)
  return bytes
}

function parseWrappingPublicKey(value: unknown): WrappingPublicKey {
  const obj = readObject(value, 'header.wrappingPublicKey')
  assertOnlyFields(obj, 'header.wrappingPublicKey', ['p256', 'mlKem768'])
  const p256 = readBytes(obj.p256, 'header.wrappingPublicKey.p256')
  if (!isP256Spki(p256)) throw corrupted('header.wrappingPublicKey.p256')
  const mlKem768 = readBytes(
    obj.mlKem768,
    'header.wrappingPublicKey.mlKem768',
    ML_KEM_PUBLIC_KEY_LENGTH,
  )
  if (!isMlKemPublicKey(mlKem768)) throw corrupted('header.wrappingPublicKey.mlKem768')
  return { p256, mlKem768 }
}

/** Parses and strictly validates the untrusted `meta/header` record into a fresh object. */
export function parseHeader(value: unknown): HeaderRecord {
  const header = readObject(value, 'header')
  const v = readVersion(header.v, 'header.v')
  if (header.kind === UNLOCK_KIND) return parseProtectedHeader(header, v)
  if (header.kind !== 'none') throw corrupted('header.kind')
  assertOnlyFields(header, 'header', ['v', 'kind', 'id', 'key'])
  return {
    v,
    kind: 'none',
    id: readBytes(header.id, 'header.id', UNPROTECTED_ID_LENGTH),
    key: readHeaderKey(header.key),
  }
}

/** The key of an unprotected header: AES-256-GCM, never extractable, and with no other use. */
function readHeaderKey(value: unknown): CryptoKey {
  if (typeof CryptoKey === 'undefined' || !(value instanceof CryptoKey)) {
    throw corrupted('header.key')
  }
  const { name, length } = value.algorithm as AesKeyAlgorithm
  if (
    value.extractable ||
    name !== AES_GCM_256.name ||
    length !== AES_GCM_256.length ||
    !SEAL_KEY_USAGES.every((usage) => value.usages.includes(usage))
  ) {
    throw corrupted('header.key')
  }
  return value
}

function parseProtectedHeader(header: Fields, v: typeof FORMAT_VERSION): ProtectedHeader {
  assertOnlyFields(header, 'header', ['v', 'kind', 'wrappingPublicKey', ...PROTECTED_BYTES])
  const credentialId = readMinBytes(header.credentialId, 'header.credentialId', 1)
  if (credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) throw corrupted('header.credentialId')
  return {
    v,
    kind: UNLOCK_KIND,
    wrappingPublicKey: parseWrappingPublicKey(header.wrappingPublicKey),
    credentialId,
    salt: readBytes(header.salt, 'header.salt', SALT_LENGTH),
    p256Iv: readBytes(header.p256Iv, 'header.p256Iv', IV_LENGTH),
    wrappedP256PrivateKey: readMinBytes(
      header.wrappedP256PrivateKey,
      'header.wrappedP256PrivateKey',
      AES_GCM_TAG_LENGTH + 1,
    ),
    mlKemIv: readBytes(header.mlKemIv, 'header.mlKemIv', IV_LENGTH),
    wrappedMlKemSeed: readBytes(
      header.wrappedMlKemSeed,
      'header.wrappedMlKemSeed',
      ML_KEM_SEED_LENGTH + AES_GCM_TAG_LENGTH,
    ),
  }
}

/** Creates the header of a new unprotected vault. */
export async function createUnprotectedHeader(): Promise<UnprotectedHeader> {
  try {
    const key = await crypto.subtle.generateKey(AES_GCM_256, false, SEAL_KEY_USAGES)
    return { v: FORMAT_VERSION, kind: 'none', id: randomBytes(UNPROTECTED_ID_LENGTH), key }
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to initialize the vault key', cause)
  }
}

/** Whether two headers are the same vault, byte for byte in a protected one. */
export function sameHeader(a: HeaderRecord | undefined, b: HeaderRecord | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.kind === 'none') return b.kind === 'none' && equalBytes(a.id, b.id)
  return (
    b.kind !== 'none' &&
    equalBytes(a.wrappingPublicKey.p256, b.wrappingPublicKey.p256) &&
    equalBytes(a.wrappingPublicKey.mlKem768, b.wrappingPublicKey.mlKem768) &&
    PROTECTED_BYTES.every((field) => equalBytes(a[field], b[field]))
  )
}

/**
 * Synchronously parses an untrusted key record and verifies its deterministic `id` matches its
 * identity (safe inside an open IndexedDB transaction with zero async crypto).
 */
export function parseKeyRecord(value: unknown): KeyRecord<KeyTypeName> {
  const key = readObject(value, 'key')
  const v = readVersion(key.v, 'key.v')
  // Check type before checking remaining fields so a newer key type surfaces as `incompatible`.
  const type = readKeyType(key.type, 'key.type')
  const kind = keyType(type)
  assertOnlyFields(key, 'key', [...KEY_FIELDS, ...kind.fields])
  const record: KeyRecord<KeyTypeName> = {
    v,
    scope: readScopeName(key.scope, 'key.scope'),
    id: readString(key.id, 'key.id'),
    type,
    publicKey: readPublicKey(key.publicKey, 'key.publicKey', type),
    createdAt: readTimestamp(key.createdAt, 'key.createdAt'),
    ...(Object.hasOwn(key, 'label') && { label: readLabel(key.label, 'key.label') }),
    ...kind.parse(key),
  }
  const expected = keyId(record.scope, record.type, kind.identity(record))
  if (record.id !== expected) throw corrupted('key.id does not match its identity')
  return record
}

/** Deterministic key identifier: base64url(SHA-256(encode(DOMAIN_KEY_ID, scope, type, identity))). */
export function keyId(scope: string, type: KeyTypeName, identity: Bytes): string {
  return toBase64Url(sha256(encode(DOMAIN_KEY_ID, scope, type, identity)))
}
