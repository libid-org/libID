// Handoff records (ceremony-handoff.md, Records): JSON with tagged byte arrays. The Request is
// sealed under the Handoff Secret; the Result to the Requesting Document's reply key, so the link
// alone never reveals it. Both are bound to their handoff and kind.

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js'
import { b64urlDecode, b64urlEncode, hasExactKeys, isRecord } from '../../primitives.js'

/** What the Requesting Document asks for; the Handoff Document derives everything else. */
export interface HandoffRequest {
  platformId: string
  platformCeremonyVersion: number
  operationDomain: Uint8Array
  transactionData: Uint8Array
  /** The Requesting Document's P-256 public key, uncompressed: the Result is sealed to it. */
  replyKey: Uint8Array
}

/** The ceremony's outcome as the Handoff Document accepted it. */
export type HandoffResult =
  | { status: 'denied' }
  | { status: 'accepted'; authorizationNonce: Uint8Array; identityProof: unknown }

export type RecordKind = 'request' | 'result'

/** REQ-HANDOFF-04: half the 262144 characters every store accepts (REQ-HANDOFF-03). */
export const MAX_REQUEST_CHARS = 131_072
const SECRET_BYTES = 32
const IV_BYTES = 12
const PUBLIC_KEY_BYTES = 65
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const

/** A Handoff ID: a version 4 UUID. */
export type HandoffId = ReturnType<Crypto['randomUUID']>
/** A Handoff Store key: `<Handoff ID>.request` or `<Handoff ID>.result`. */
export type HandoffKey = `${HandoffId}.${RecordKind}`
export const storeKey = (id: HandoffId, kind: RecordKind): HandoffKey => `${id}.${kind}`

/** A fresh Handoff Secret: 32 random bytes. */
export const newSecret = (): Uint8Array => crypto.getRandomValues(new Uint8Array(SECRET_BYTES))

export const isSecret = (value: Uint8Array | null): value is Uint8Array =>
  value?.length === SECRET_BYTES

/** JSON with each byte array as `{"$bytes": unpadded base64url}`; anything else unencodable throws. */
export function encodeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: b64urlEncode(value) }
  if (Array.isArray(value)) return value.map(encodeValue)
  if (isRecord(value)) {
    if (Object.hasOwn(value, '$bytes')) throw new TypeError('Reserved handoff field')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeValue(v)]))
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value
  throw new TypeError('Unencodable handoff value')
}

export function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeValue)
  if (!isRecord(value)) return value
  if (Object.hasOwn(value, '$bytes')) {
    const bytes =
      hasExactKeys(value, ['$bytes']) && typeof value.$bytes === 'string'
        ? b64urlDecode(value.$bytes)
        : null
    if (!bytes) throw new TypeError('Invalid handoff bytes')
    return bytes
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeValue(v)]))
}

const additionalData = (id: string, kind: RecordKind) =>
  new TextEncoder().encode(`libid-handoff/1/${id}/${kind}`)

const aesKey = (secret: Uint8Array, usage: KeyUsage) =>
  crypto.subtle.importKey('raw', secret as BufferSource, 'AES-GCM', false, [usage])

async function encrypt(key: CryptoKey, id: string, kind: RecordKind, record: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const plaintext = new TextEncoder().encode(JSON.stringify(encodeValue(record)))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(id, kind) },
    key,
    plaintext,
  )
  return concatBytes(iv, new Uint8Array(ciphertext))
}

/** Authenticated decryption, then exact JSON; every failure is the same fixed message. */
async function decrypt(key: CryptoKey, id: string, kind: RecordKind, sealed: Uint8Array) {
  // A record too short for its IV and tag fails decryption too.
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.slice(0, IV_BYTES), additionalData: additionalData(id, kind) },
      key,
      sealed.slice(IV_BYTES),
    )
    return decodeValue(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)))
  } catch {
    // The cause would only say that authentication or parsing failed.
    throw invalid()
  }
}

const invalid = () => new TypeError('Invalid handoff record')

/** REQ-HANDOFF-01: the Request, as unpadded base64url of a random IV, ciphertext and tag. */
export async function seal(
  secret: Uint8Array,
  id: string,
  kind: RecordKind,
  record: unknown,
): Promise<string> {
  return b64urlEncode(await encrypt(await aesKey(secret, 'encrypt'), id, kind, record))
}

/** The record sealed under this secret, handoff and kind; anything else throws a fixed message. */
export async function open(
  secret: Uint8Array,
  id: string,
  kind: RecordKind,
  value: string,
): Promise<unknown> {
  const sealed = typeof value === 'string' ? b64urlDecode(value) : null
  if (!sealed) throw invalid()
  return decrypt(await aesKey(secret, 'decrypt'), id, kind, sealed)
}

/** A fresh reply key pair; the private key never leaves the Requesting Document. */
export const newReplyKeys = () =>
  crypto.subtle.generateKey(ECDH, true, ['deriveBits']) as Promise<CryptoKeyPair>

export const exportPublicKey = async (key: CryptoKey) =>
  new Uint8Array(await crypto.subtle.exportKey('raw', key))

/**
 * REQ-HANDOFF-01: the Handoff ID commits to the Reply Key, so no one else's Request fits the
 * link: the first 16 bytes of the key's SHA-256, with a random UUID's version and variant bits.
 */
export function handoffId(replyKey: Uint8Array): HandoffId {
  const bytes = sha256(replyKey).slice(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytesToHex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-') as HandoffId
}

/** A raw P-256 public key; rejects bytes that are not a point on the curve. */
export const importPublicKey = (bytes: Uint8Array) =>
  crypto.subtle.importKey('raw', bytes as BufferSource, ECDH, false, [])

/**
 * AES-256-GCM key from ECDH, through HKDF-SHA-256 bound to the handoff and salted with the
 * ephemeral public key: ECDH yields only an x-coordinate, which the negated point shares.
 */
async function sharedKey(
  own: CryptoKey,
  peer: CryptoKey,
  ephemeral: Uint8Array,
  id: string,
  usage: KeyUsage,
) {
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, own, 256)
  const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: ephemeral as BufferSource,
      info: additionalData(id, 'result'),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  )
}

/** REQ-HANDOFF-01: the Result, as an ephemeral public key, then IV, ciphertext and tag. */
export async function sealTo(replyKey: CryptoKey, id: string, record: unknown): Promise<string> {
  const ephemeral = await newReplyKeys()
  const ephemeralKey = await exportPublicKey(ephemeral.publicKey)
  const key = await sharedKey(ephemeral.privateKey, replyKey, ephemeralKey, id, 'encrypt')
  return b64urlEncode(concatBytes(ephemeralKey, await encrypt(key, id, 'result', record)))
}

/** The Result sealed to this document's reply key for this handoff. */
export async function openWith(privateKey: CryptoKey, id: string, value: string) {
  const sealed = typeof value === 'string' ? b64urlDecode(value) : null
  if (!sealed) throw invalid()
  let key: CryptoKey
  try {
    const ephemeralKey = sealed.slice(0, PUBLIC_KEY_BYTES)
    const peer = await importPublicKey(ephemeralKey)
    key = await sharedKey(privateKey, peer, ephemeralKey, id, 'decrypt')
  } catch {
    // Not a point on the curve.
    throw invalid()
  }
  return decrypt(key, id, 'result', sealed.slice(PUBLIC_KEY_BYTES))
}

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array

/** The Request's exact fields; platform and version admission is the client's. */
export function requestRecord(value: unknown): HandoffRequest {
  if (
    !hasExactKeys(value, [
      'version',
      'platformId',
      'platformCeremonyVersion',
      'operationDomain',
      'transactionData',
      'replyKey',
    ]) ||
    value.version !== 1 ||
    typeof value.platformId !== 'string' ||
    !Number.isInteger(value.platformCeremonyVersion) ||
    !isBytes(value.operationDomain) ||
    !isBytes(value.transactionData) ||
    !isBytes(value.replyKey) ||
    value.replyKey.length !== PUBLIC_KEY_BYTES
  )
    throw new TypeError('Invalid handoff request')
  const { version: _, ...request } = value
  return request as unknown as HandoffRequest
}

/** The Result's exact fields; the proof's own shape is the platform's to check. */
export function resultRecord(value: unknown): HandoffResult {
  if (hasExactKeys(value, ['version', 'status']) && value.version === 1)
    if (value.status === 'denied') return { status: 'denied' }
  if (
    hasExactKeys(value, ['version', 'status', 'authorizationNonce', 'identityProof']) &&
    value.version === 1 &&
    value.status === 'accepted' &&
    isBytes(value.authorizationNonce)
  )
    return {
      status: 'accepted',
      authorizationNonce: value.authorizationNonce,
      identityProof: value.identityProof,
    }
  throw new TypeError('Invalid handoff result')
}
