import { type DSA, ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { type Bytes, copyBytes, isUint8Array, wipeBytes } from '../bytes.js'
import { corrupted } from '../readers.js'
import { AES_GCM_TAG_LENGTH } from '../seal.js'
import { openSealed, type SealedKeyType, type SealedSignature, sealedKeyType } from './sealed.js'

const MAX_CONTEXT_LENGTH = 255

/** Signing options for FIPS 204 ML-DSA keys. */
export interface MlDsaSignOptions {
  /** Optional FIPS 204 domain-separation context string (0 to 255 bytes). */
  readonly context?: Uint8Array
}

/**
 * Parameterized FIPS 204 ML-DSA key type factory.
 * Persists only the 32-byte FIPS 204 seed `ξ` inside the hybrid-sealed ciphertext and
 * deterministically expands the signing key on demand, wiping both seed and expanded key on exit.
 */
export function createMlDsaKeyType(
  scheme: DSA,
): SealedKeyType<SealedSignature, MlDsaSignOptions | undefined> {
  const seedLength = scheme.lengths.seed!
  const publicKeyLength = scheme.lengths.publicKey!

  return sealedKeyType<SealedSignature, MlDsaSignOptions | undefined>({
    ciphertextLength: seedLength + AES_GCM_TAG_LENGTH,
    isPublicKey: (bytes) => bytes.byteLength === publicKeyLength,

    parseSignOptions(options) {
      if (options === undefined) return undefined
      if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        throw new TypeError('ML-DSA sign options must be an object')
      }
      const obj = options as Record<string, unknown>
      for (const key of Object.keys(obj)) {
        if (key !== 'context') {
          throw new TypeError(`Unknown ML-DSA sign option: ${key}`)
        }
      }
      const { context } = obj
      if (context === undefined) return undefined
      if (!isUint8Array(context)) {
        throw new TypeError('ML-DSA sign option context must be a Uint8Array')
      }
      if (context.byteLength > MAX_CONTEXT_LENGTH) {
        throw new TypeError(
          `ML-DSA context must be at most ${MAX_CONTEXT_LENGTH} bytes, got ${context.byteLength}`,
        )
      }
      return { context: copyBytes(context) }
    },

    async generate() {
      const seed = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(seedLength)))
      try {
        const { publicKey, secretKey } = scheme.keygen(seed)
        wipeBytes(secretKey)
        return {
          publicKey,
          seal: ({ key, params }) => crypto.subtle.encrypt(params, key, seed),
          erase: () => wipeBytes(seed),
        }
      } catch (error) {
        wipeBytes(seed)
        throw error
      }
    },

    async sign(sealed, { key, params }, data, options) {
      const plaintext = await openSealed(() => crypto.subtle.decrypt(params, key, sealed))
      const seed = new Uint8Array(plaintext)
      let secretKey: Bytes | undefined
      try {
        if (seed.byteLength !== seedLength) {
          throw corrupted('sealed ML-DSA seed has an unexpected length')
        }
        const pair = scheme.keygen(seed)
        secretKey = pair.secretKey
        const bytes = scheme.sign(
          data,
          secretKey,
          options?.context !== undefined ? { context: options.context } : undefined,
        )
        return { bytes }
      } finally {
        wipeBytes(seed)
        if (secretKey !== undefined) wipeBytes(secretKey)
      }
    },

    async verify(publicKey, { bytes }, data, options) {
      return scheme.verify(
        bytes,
        data,
        publicKey,
        options?.context !== undefined ? { context: options.context } : undefined,
      )
    },

    async reseal(sealed, from, to) {
      const plaintext = await openSealed(() => crypto.subtle.decrypt(from.params, from.key, sealed))
      const seed = new Uint8Array(plaintext)
      try {
        if (seed.byteLength !== seedLength) {
          throw corrupted('sealed ML-DSA seed has an unexpected length')
        }
        return await crypto.subtle.encrypt(to.params, to.key, seed)
      } finally {
        wipeBytes(seed)
      }
    },
  })
}

/** FIPS 204 ML-DSA-65 (NIST Category 3 post-quantum signature key type). */
export const mlDsa65 = createMlDsaKeyType(ml_dsa65)
