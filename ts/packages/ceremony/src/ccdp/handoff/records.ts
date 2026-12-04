// Handoff records (ceremony-handoff.md, Records): JSON with tagged byte arrays, sealed with
// AES-256-GCM under the Handoff Secret and bound to their handoff and kind.

import { b64urlDecode, b64urlEncode, hasExactKeys, isRecord } from '../../primitives.js'

/** What the Requesting Document asks for; the Handoff Document derives everything else. */
export interface HandoffRequest {
  platformId: string
  platformCeremonyVersion: number
  operationDomain: Uint8Array
  transactionData: Uint8Array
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

export const storeKey = (id: string, kind: RecordKind) => `${id}.${kind}`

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

const importKey = (secret: Uint8Array, usage: KeyUsage) =>
  crypto.subtle.importKey('raw', secret as BufferSource, 'AES-GCM', false, [usage])

/** REQ-HANDOFF-01: a random IV, then the ciphertext and tag, as unpadded base64url. */
export async function seal(
  secret: Uint8Array,
  id: string,
  kind: RecordKind,
  record: unknown,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const plaintext = new TextEncoder().encode(JSON.stringify(encodeValue(record)))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(id, kind) },
    await importKey(secret, 'encrypt'),
    plaintext,
  )
  const sealed = new Uint8Array(IV_BYTES + ciphertext.byteLength)
  sealed.set(iv)
  sealed.set(new Uint8Array(ciphertext), IV_BYTES)
  return b64urlEncode(sealed)
}

/** The record sealed under this handoff and kind; anything else throws a fixed message. */
export async function open(
  secret: Uint8Array,
  id: string,
  kind: RecordKind,
  value: string,
): Promise<unknown> {
  // The store bounds what it holds; a record is only as large as its writer made it.
  const sealed = typeof value === 'string' ? b64urlDecode(value) : null
  if (!sealed || sealed.length <= IV_BYTES) throw new TypeError('Invalid handoff record')
  let plaintext: ArrayBuffer
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: sealed.slice(0, IV_BYTES),
        additionalData: additionalData(id, kind),
      },
      await importKey(secret, 'decrypt'),
      sealed.slice(IV_BYTES),
    )
  } catch {
    // The cause would only say that authentication failed.
    throw new TypeError('Invalid handoff record')
  }
  try {
    return decodeValue(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)))
  } catch {
    throw new TypeError('Invalid handoff record')
  }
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
    ]) ||
    value.version !== 1 ||
    typeof value.platformId !== 'string' ||
    !Number.isInteger(value.platformCeremonyVersion) ||
    !isBytes(value.operationDomain) ||
    !isBytes(value.transactionData)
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
