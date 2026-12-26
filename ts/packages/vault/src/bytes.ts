/** Byte array backed by a plain ArrayBuffer, matching WebCrypto and IndexedDB structured clone. */
export type Bytes = Uint8Array<ArrayBuffer>

// Storage format v1 canonical binary framing. Tags and fixed integer widths are
// bound into every key id and AES-GCM AAD; changing them requires a format bump.
const TAG_STRING = 1
const TAG_BYTES = 2
const TAG_INTEGER = 3
const MAX_UINT32 = 0xffffffff

const utf8 = new TextEncoder()

// Intrinsic %TypedArray%.prototype[Symbol.toStringTag] getter for unspoofable cross-realm Uint8Array checks.
const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get

export function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/** Cross-realm check for a Uint8Array (including views over SharedArrayBuffer or other realms). */
export function isUint8Array(value: unknown): value is Uint8Array {
  return (
    ArrayBuffer.isView(value) &&
    (value instanceof Uint8Array || typedArrayTag?.call(value) === 'Uint8Array')
  )
}

/** Strict check for a byte array read from IndexedDB: on a plain ArrayBuffer, and not a resizable one, which WebCrypto refuses. */
export function isBytes(value: unknown): value is Bytes {
  return (
    value instanceof Uint8Array &&
    value.buffer instanceof ArrayBuffer &&
    !(value.buffer as { resizable?: boolean }).resizable
  )
}

export function isUint(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Returns a fresh ArrayBuffer-backed copy of `bytes` (respecting byteOffset and byteLength). */
export function copyBytes(bytes: Uint8Array): Bytes {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  out.set(bytes)
  return out
}

function uint32ToBytes(n: number): Bytes {
  if (!Number.isInteger(n) || n < 0 || n > MAX_UINT32) {
    throw new RangeError(`Length out of uint32 range: ${n}`)
  }
  const bytes = new Uint8Array(new ArrayBuffer(4))
  new DataView(bytes.buffer).setUint32(0, n, false)
  return bytes
}

function uint64ToBytes(n: number): Bytes {
  const bytes = new Uint8Array(new ArrayBuffer(8))
  new DataView(bytes.buffer).setBigUint64(0, BigInt(n), false)
  return bytes
}

function encodePart(part: string | Bytes | number): Bytes {
  let tag: number
  let data: Uint8Array
  if (isString(part)) {
    tag = TAG_STRING
    data = utf8.encode(part)
  } else if (isBytes(part)) {
    tag = TAG_BYTES
    data = part
  } else if (isUint(part)) {
    tag = TAG_INTEGER
    data = uint64ToBytes(part)
  } else {
    throw new TypeError(`Cannot canonically encode ${typeof part}`)
  }
  const length = uint32ToBytes(data.byteLength)
  const out = new Uint8Array(new ArrayBuffer(1 + 4 + data.byteLength))
  out[0] = tag
  out.set(length, 1)
  out.set(data, 5)
  return out
}

export function encodeUtf8(value: string): Bytes {
  return copyBytes(utf8.encode(value))
}

export function concatBytes(...arrays: ReadonlyArray<Uint8Array>): Bytes {
  let total = 0
  for (const array of arrays) total += array.byteLength
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const array of arrays) {
    out.set(array, offset)
    offset += array.byteLength
  }
  return out
}

/**
 * Unambiguous type-length-value concatenation for hashing and AES-GCM AAD.
 * Field boundaries cannot shift and distinct types (e.g. `123` vs `'123'`) never collide.
 */
export function encode(...parts: ReadonlyArray<string | Bytes | number>): Bytes {
  return concatBytes(...parts.map(encodePart))
}

/** Encodes bytes as unpadded RFC 4648 base64url without relying on ES2025 Uint8Array helpers. */
export function toBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromHex(hex: string): Bytes {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new TypeError('Invalid hex string')
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

/** Not constant-time: use only for public values. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Best-effort zeroing of a secret buffer in JS memory. */
export function wipeBytes(bytes: Uint8Array): void {
  bytes.fill(0)
}
