import { type Bytes, encode, isString, toBase64Url } from './bytes.js'
import { FORMAT_VERSION } from './db.js'
import { VaultError } from './errors.js'
import { isKeyTypeName, isWellFormedKeyTypeName, type KeyTypeName, keyType } from './key-types.js'
import { isP256Spki, P256_ECDH } from './p256-spki.js'
import { parseUnlockProtection, UNLOCK_KIND } from './protection.js'
import {
  assertOnlyFields,
  corrupted,
  type ExpectedCryptoKey,
  readBytes,
  readCryptoKey,
  readObject,
  readString,
  readUint,
} from './readers.js'
import {
  AES_GCM_256,
  IV_LENGTH,
  isMlKemPublicKey,
  ML_KEM_PUBLIC_KEY_LENGTH,
  type WrappingPublicKey,
} from './seal.js'
import type { HeaderRecord, KeyRecord, UnprotectedHeaderProtection } from './types.js'

// Storage format v1 key-id domain separator and metadata bounds.
const DOMAIN_KEY_ID = 'vault/v1/key-id'
/** Long enough for any origin so cross-origin host wrappers can name scopes by origin. */
export const MAX_SCOPE_NAME_LENGTH = 1024
/** Maximum label length in UTF-16 code units. */
export const MAX_LABEL_LENGTH = 256
/** Maximum timestamp representable as a valid JS Date (ECMA-262 §21.4.1.1). */
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000

const KEY_FIELDS = ['v', 'scope', 'id', 'type', 'publicKey', 'createdAt', 'label'] as const

const EXPECTED_P256_PRIVATE_KEY: ExpectedCryptoKey = {
  type: 'private',
  extractable: false,
  algorithm: { name: P256_ECDH.name, namedCurve: P256_ECDH.namedCurve },
  usages: ['deriveKey'],
}

const EXPECTED_MLKEM_WRAP_KEY: ExpectedCryptoKey = {
  type: 'secret',
  extractable: false,
  algorithm: { name: AES_GCM_256.name, length: AES_GCM_256.length },
  usages: ['encrypt', 'decrypt'],
}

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
  assertOnlyFields(header, 'header', ['v', 'wrappingPublicKey', 'protection'])
  return {
    v,
    wrappingPublicKey: parseWrappingPublicKey(header.wrappingPublicKey),
    protection: parseProtection(header.protection),
  }
}

function parseProtection(value: unknown): HeaderRecord['protection'] {
  const protection = readObject(value, 'header.protection')
  if (protection.kind === UNLOCK_KIND) return parseUnlockProtection(protection)
  if (protection.kind !== 'none') throw corrupted('header.protection.kind')
  assertOnlyFields(protection, 'header.protection', [
    'kind',
    'p256PrivateKey',
    'mlKemWrapKey',
    'mlKemIv',
    'wrappedMlKemSeed',
  ])
  const unprotected: UnprotectedHeaderProtection = {
    kind: 'none',
    p256PrivateKey: readCryptoKey(
      protection.p256PrivateKey,
      'header.protection.p256PrivateKey',
      EXPECTED_P256_PRIVATE_KEY,
    ),
    mlKemWrapKey: readCryptoKey(
      protection.mlKemWrapKey,
      'header.protection.mlKemWrapKey',
      EXPECTED_MLKEM_WRAP_KEY,
    ),
    mlKemIv: readBytes(protection.mlKemIv, 'header.protection.mlKemIv', IV_LENGTH),
    wrappedMlKemSeed: readBytes(protection.wrappedMlKemSeed, 'header.protection.wrappedMlKemSeed'),
  }
  return unprotected
}

/** Synchronous shape validation of a stored key record (safe inside an open IDB transaction). */
export function parseKeyShape(value: unknown): KeyRecord<KeyTypeName> {
  const key = readObject(value, 'key')
  const v = readVersion(key.v, 'key.v')
  // Check type before checking remaining fields so a newer key type surfaces as `incompatible`.
  const type = readKeyType(key.type, 'key.type')
  const kind = keyType(type)
  assertOnlyFields(key, 'key', [...KEY_FIELDS, ...kind.fields])
  return {
    v,
    scope: readScopeName(key.scope, 'key.scope'),
    id: readString(key.id, 'key.id'),
    type,
    publicKey: readPublicKey(key.publicKey, 'key.publicKey', type),
    createdAt: readTimestamp(key.createdAt, 'key.createdAt'),
    ...(Object.hasOwn(key, 'label') && { label: readLabel(key.label, 'key.label') }),
    ...kind.parse(key),
  }
}

/** Parses an untrusted key record and verifies that its deterministic `id` matches its identity. */
export async function parseKeyRecord(value: unknown): Promise<KeyRecord<KeyTypeName>> {
  const record = parseKeyShape(value)
  const expected = await keyId(record.scope, record.type, keyType(record.type).identity(record))
  if (record.id !== expected) throw corrupted('key.id does not match its identity')
  return record
}

/** Deterministic key identifier: base64url(SHA-256(encode(DOMAIN_KEY_ID, scope, type, identity))). */
export async function keyId(scope: string, type: KeyTypeName, identity: Bytes): Promise<string> {
  const input = encode(DOMAIN_KEY_ID, scope, type, identity)
  try {
    const digest = await crypto.subtle.digest('SHA-256', input)
    return toBase64Url(new Uint8Array(digest))
  } catch (cause) {
    throw new VaultError('unavailable', 'WebCrypto SHA-256 is unavailable', { cause })
  }
}
