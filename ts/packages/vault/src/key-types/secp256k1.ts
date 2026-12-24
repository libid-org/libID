import { secp256k1 as curve } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, equalBytes, fromHex, wipeBytes } from '../bytes.js'
import { corrupted } from '../readers.js'
import { AES_GCM_TAG_LENGTH } from '../seal.js'
import { openSealed, sealedKeyType } from './sealed.js'

const SCALAR_LENGTH = 32
const DIGEST_LENGTH = 32
// 48 random bytes reduced mod n keeps scalar bias negligible (FIPS 186-5 A.2.1).
const SEED_LENGTH = 48
const ORDER = fromHex('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')

/** Signing options for `secp256k1` keys. */
export interface Secp256k1SignOptions {
  /**
   * When `true`, `data` MUST be a caller-computed 32-byte digest (e.g. Ethereum keccak256,
   * EIP-712, or Bitcoin double-SHA-256) and is signed directly without further hashing.
   * Default `false`: signs `SHA-256(data)`.
   */
  readonly prehashed?: boolean
}

/** Low-S RFC 6979 secp256k1 ECDSA signature with recovery id (`yParity`) for `ecrecover`. */
export interface Secp256k1Signature {
  /** 64-byte compact `r || s` signature (canonical low-S). */
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Recovery bit (`0 | 1`; Ethereum `v = 27 + recovery`, EIP-1559 `yParity = recovery`). */
  readonly recovery: 0 | 1
}

/**
 * ECDSA over secp256k1 using @noble/curves (RFC 6979 deterministic nonces, low-S).
 * Public key is a 33-byte compressed SEC1 point; sealed payload is the raw 32-byte scalar.
 */
export const secp256k1 = sealedKeyType<Secp256k1Signature, Secp256k1SignOptions | undefined>({
  ciphertextLength: SCALAR_LENGTH + AES_GCM_TAG_LENGTH,
  isPublicKey: (bytes) => curve.utils.isValidPublicKey(bytes, true),

  parseSignOptions(options, data) {
    if (options === undefined) return undefined
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('secp256k1 sign options must be an object')
    }
    const obj = options as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (key !== 'prehashed') {
        throw new TypeError(`Unknown secp256k1 sign option: ${key}`)
      }
    }
    const { prehashed } = obj
    if (prehashed !== undefined && typeof prehashed !== 'boolean') {
      throw new TypeError('secp256k1 sign option prehashed must be a boolean')
    }
    if (prehashed === true && data.byteLength !== DIGEST_LENGTH) {
      throw new TypeError(
        `Prehashed secp256k1 digest must be ${DIGEST_LENGTH} bytes, got ${data.byteLength}`,
      )
    }
    return prehashed === undefined ? undefined : { prehashed }
  },

  async generate() {
    const secretKey = randomScalar()
    try {
      const publicKey = new Uint8Array(curve.getPublicKey(secretKey, true))
      return {
        publicKey,
        seal: ({ key, params }) => crypto.subtle.encrypt(params, key, secretKey),
        erase: () => wipeBytes(secretKey),
      }
    } catch (error) {
      wipeBytes(secretKey)
      throw error
    }
  },

  async sign(sealed, { key, params }, data, options) {
    const prehash = options?.prehashed !== true
    const plaintext = await openSealed(() => crypto.subtle.decrypt(params, key, sealed))
    const secretKey = new Uint8Array(plaintext)
    try {
      if (!isScalar(secretKey)) {
        throw corrupted('sealed secp256k1 key is not a valid scalar')
      }
      const recovered = curve.sign(data, secretKey, {
        prehash,
        lowS: true,
        format: 'recovered',
        extraEntropy: false,
      })
      const parsed = curve.Signature.fromBytes(recovered, 'recovered')
      if (parsed.recovery !== 0 && parsed.recovery !== 1) {
        throw new Error(`Unexpected secp256k1 recovery bit: ${String(parsed.recovery)}`)
      }
      return {
        bytes: parsed.toBytes('compact'),
        recovery: parsed.recovery,
      }
    } finally {
      wipeBytes(secretKey)
    }
  },

  async verify(publicKey, signature, data, options) {
    const prehash = options?.prehashed !== true
    if (
      !curve.verify(signature.bytes, data, publicKey, {
        prehash,
        lowS: true,
        format: 'compact',
      })
    ) {
      return false
    }
    const digest = prehash ? sha256(data) : data
    try {
      const recovered = curve.Signature.fromBytes(signature.bytes, 'compact')
        .addRecoveryBit(signature.recovery)
        .recoverPublicKey(digest)
        .toBytes(true)
      return equalBytes(recovered, publicKey)
    } catch {
      return false
    }
  },

  async reseal(sealed, from, to) {
    const plaintext = await openSealed(() => crypto.subtle.decrypt(from.params, from.key, sealed))
    const secretKey = new Uint8Array(plaintext)
    try {
      if (!isScalar(secretKey)) {
        throw corrupted('sealed secp256k1 key is not a valid scalar')
      }
      return await crypto.subtle.encrypt(to.params, to.key, secretKey)
    } finally {
      wipeBytes(secretKey)
    }
  },
})

function randomScalar(): Bytes {
  const seed = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SEED_LENGTH)))
  try {
    return curve.utils.randomSecretKey(seed)
  } finally {
    wipeBytes(seed)
  }
}

/** Validates `1 <= d < n` byte-by-byte without creating an immutable bigint from the scalar. */
function isScalar(bytes: Bytes): boolean {
  if (bytes.byteLength !== SCALAR_LENGTH) return false
  let nonZero = 0
  let below = 0
  let equal = 1
  for (let i = 0; i < SCALAR_LENGTH; i++) {
    const byte = bytes[i] ?? 0
    const limit = ORDER[i] ?? 0
    nonZero |= byte
    below |= equal & Number(byte < limit)
    equal &= Number(byte === limit)
  }
  return nonZero !== 0 && below === 1
}
