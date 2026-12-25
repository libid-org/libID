import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { type Bytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { VaultError, webCryptoError } from './errors.js'
import { importP256EcdhPublicKey, P256_ECDH } from './p256-spki.js'
import { corrupted } from './readers.js'

// Storage format v1 sealing parameters: AES-256-GCM, keyed directly by the browser-held header key
// in an unprotected vault and by ECDH P-256 + FIPS 203 ML-KEM-768 in a protected one.
export const IV_LENGTH = 12
export const AES_GCM_TAG_LENGTH = 16
export const ML_KEM_SEED_LENGTH = ml_kem768.lengths.seed!
export const ML_KEM_PUBLIC_KEY_LENGTH = ml_kem768.lengths.publicKey!
export const ML_KEM_CIPHERTEXT_LENGTH = ml_kem768.lengths.cipherText!

// FIPS 203 ML-KEM-768 modulus and packed polynomial-vector byte length (384 * k, k = 3).
const ML_KEM_Q = 3329
const ML_KEM_PACKED_T_LENGTH = 1152

const SEAL_DOMAIN = 'vault/v1/seal-p256-mlkem768'

export const AES_GCM_256: AesKeyGenParams = { name: 'AES-GCM', length: 256 }
export const SEAL_KEY_USAGES: readonly KeyUsage[] = ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']

/** Hybrid wrapping public key of a protected vault. Sealing a new key requires only this public half. */
export interface WrappingPublicKey {
  /** SPKI-encoded P-256 ECDH public key (91 bytes). */
  readonly p256: Bytes
  /** FIPS 203 ML-KEM-768 encapsulation key (1,184 bytes). */
  readonly mlKem768: Bytes
}

/** Unwrapped wrapping private material, held in memory while a protected vault is unlocked. */
export interface WrappingPrivateKey {
  readonly p256PrivateKey: CryptoKey
  /** Expanded ML-KEM-768 decapsulation key, checked against the header's public key. */
  readonly mlKemSecretKey: Bytes
}

/** Freshly generated hybrid wrapping key pair prior to wrapping. The P-256 half is extractable. */
export interface GeneratedWrappingKeyPair {
  readonly publicKey: WrappingPublicKey
  readonly p256PrivateKey: CryptoKey
  readonly mlKemSeed: Bytes
}

/** AES-256-GCM key, IV, and associated data sealing or opening a single key record. */
export interface Cipher {
  readonly key: CryptoKey
  readonly params: AesGcmParams
}

/** Key-encapsulation half of an envelope sealed to a protected vault's public key. */
export interface Encapsulation {
  /** SPKI of the one-time P-256 ECDH public key (91 bytes). */
  readonly ephemeralPublicKey: Bytes
  /** FIPS 203 ML-KEM-768 encapsulation ciphertext (1,088 bytes). */
  readonly kemCiphertext: Bytes
}

/** Sealed private key envelope persisted in a sealed key record. */
export interface Sealed {
  /** Present exactly when the record belongs to a protected vault. */
  readonly kem?: Encapsulation
  /** Fresh 96-bit AES-GCM IV. */
  readonly iv: Bytes
  /** AES-256-GCM ciphertext + 128-bit authentication tag. */
  readonly ciphertext: Bytes
}

/** Seals one private key: `encrypt` receives a cipher bound to `aad` and a fresh IV. */
export type Seal = (
  aad: Bytes,
  encrypt: (cipher: Cipher) => Promise<ArrayBuffer>,
) => Promise<Sealed>

/** Derives the cipher opening `sealed`; throws `corrupted` if the envelope is of the other kind. */
export type Open = (sealed: Sealed, aad: Bytes) => Promise<Cipher>

/**
 * Runs a WebCrypto decrypt/unwrap operation on stored ciphertext.
 * Maps AES-GCM authentication and PKCS#8 decode failures (`OperationError` / `DataError`) to
 * `corrupted`, while classifying transient WebCrypto errors (e.g. `UnknownError`) as retryable
 * `unavailable`.
 */
export async function openSealed<T>(
  decrypt: () => Promise<T>,
  what = 'sealed key material does not decrypt',
): Promise<T> {
  try {
    return await decrypt()
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    if (
      cause instanceof DOMException &&
      (cause.name === 'OperationError' || cause.name === 'DataError')
    ) {
      throw corrupted(what, cause)
    }
    throw webCryptoError('WebCrypto failed while unsealing stored material', cause)
  }
}

/**
 * Validates FIPS 203 §7.2 encapsulation key encoding directly (exact 1,184 bytes and every
 * unpacked 12-bit coefficient < q = 3329) without paying for full matrix Â XOF expansion on reads.
 */
export function isMlKemPublicKey(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== ML_KEM_PUBLIC_KEY_LENGTH) return false
  for (let i = 0; i < ML_KEM_PACKED_T_LENGTH; i += 3) {
    const b0 = bytes[i]!
    const b1 = bytes[i + 1]!
    const b2 = bytes[i + 2]!
    const d1 = b0 | ((b1 & 0x0f) << 8)
    const d2 = (b1 >> 4) | (b2 << 4)
    if (d1 >= ML_KEM_Q || d2 >= ML_KEM_Q) return false
  }
  return true
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(length)))
}

/** Generates the extractable hybrid wrapping key pair `protect()` wraps. Caller wipes `mlKemSeed`. */
export async function generateWrappingKeyPair(): Promise<GeneratedWrappingKeyPair> {
  const pair = await crypto.subtle.generateKey(P256_ECDH, true, ['deriveKey'])
  const p256 = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  const mlKemSeed = randomBytes(ML_KEM_SEED_LENGTH)
  const { publicKey: mlKem768, secretKey } = ml_kem768.keygen(mlKemSeed)
  wipeBytes(secretKey)
  return { publicKey: { p256, mlKem768 }, p256PrivateKey: pair.privateKey, mlKemSeed }
}

/** Expands `mlKemSeed`, checks it against `publicKey`, and wipes it; throws `corrupted` on a mismatch. */
export function expandPrivateKey(
  p256PrivateKey: CryptoKey,
  mlKemSeed: Bytes,
  publicKey: WrappingPublicKey,
): WrappingPrivateKey {
  try {
    const pair = ml_kem768.keygen(mlKemSeed)
    if (!equalBytes(pair.publicKey, publicKey.mlKem768)) {
      wipeBytes(pair.secretKey)
      throw corrupted('header.wrappedMlKemSeed does not match header.wrappingPublicKey')
    }
    return { p256PrivateKey, mlKemSecretKey: pair.secretKey }
  } finally {
    wipeBytes(mlKemSeed)
  }
}

/** Seals under the browser-held key of an unprotected vault. */
export function sealDirect(key: CryptoKey): Seal {
  return async (aad, encrypt) => {
    const iv = randomBytes(IV_LENGTH)
    const ciphertext = await encrypt({ key, params: aesGcmParams(iv, aad) })
    return { iv, ciphertext: new Uint8Array(ciphertext) }
  }
}

/** Opens records of an unprotected vault. */
export function openDirect(key: CryptoKey): Open {
  return async ({ kem, iv }, aad) => {
    if (kem) throw corrupted('key.sealed belongs to a protected vault')
    return { key, params: aesGcmParams(iv, aad) }
  }
}

/**
 * Seals to a protected vault's public key (ECDH P-256 + ML-KEM-768 -> HKDF-SHA-256 -> AES-256-GCM),
 * so generating a key never requires unlocking. The recipient key is imported and expanded once,
 * by the first record that needs it.
 */
export function sealHybrid(recipient: WrappingPublicKey): Seal {
  let importing: Promise<CryptoKey> | undefined
  let mlKem: ReturnType<typeof ml_kem768.prepare> | undefined
  return async (aad, encrypt) => {
    importing ??= importP256EcdhPublicKey(recipient.p256)
    mlKem ??= ml_kem768.prepare(recipient.mlKem768)
    const recipientP256 = await importing
    const ephemeral = await crypto.subtle.generateKey(P256_ECDH, false, ['deriveKey'])
    const ephemeralPublicKey = new Uint8Array(
      await crypto.subtle.exportKey('spki', ephemeral.publicKey),
    )
    const { cipherText: kemCiphertext, sharedSecret: pqSecret } = mlKem.encapsulate()
    const kem: Encapsulation = { ephemeralPublicKey, kemCiphertext }
    const key = await combineSecrets(ephemeral.privateKey, recipientP256, pqSecret, recipient, kem)
    const iv = randomBytes(IV_LENGTH)
    const ciphertext = await encrypt({ key, params: aesGcmParams(iv, aad) })
    return { kem, iv, ciphertext: new Uint8Array(ciphertext) }
  }
}

/**
 * Opens records of a protected vault. `privateKey` is read before the first await, so a `lock()`
 * racing the call cannot wipe it halfway through.
 */
export function openHybrid(privateKey: WrappingPrivateKey, recipient: WrappingPublicKey): Open {
  return async ({ kem, iv }, aad) => {
    if (!kem) throw corrupted('key.sealed belongs to an unprotected vault')
    const pqSecret = ml_kem768.decapsulate(kem.kemCiphertext, privateKey.mlKemSecretKey)
    try {
      const ephemeral = await importP256EcdhPublicKey(kem.ephemeralPublicKey)
      const key = await combineSecrets(
        privateKey.p256PrivateKey,
        ephemeral,
        pqSecret,
        recipient,
        kem,
      )
      return { key, params: aesGcmParams(iv, aad) }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'DataError') {
        throw corrupted('key.sealed.kem.ephemeralPublicKey', cause)
      }
      throw webCryptoError('WebCrypto failed to derive the cipher of a sealed key', cause)
    } finally {
      wipeBytes(pqSecret)
    }
  }
}

/**
 * Dual-PRF hybrid KEM combiner via WebCrypto HKDF-SHA-256:
 *   PRK = HMAC-SHA-256(key = pqSecret, msg = ecdhSecret)
 *   AES-256-GCM key = HKDF-Expand(PRK, info = SHA-512(transcript), 32)
 * The classical ECDH shared secret never leaves WebCrypto as JS bytes, and `info` binds
 * the full transcript of both public keys and ciphertexts within WebCrypto's 1024-byte info cap.
 * Wipes `pqSecret`.
 */
async function combineSecrets(
  ecdhPrivateKey: CryptoKey,
  ecdhPublicKey: CryptoKey,
  pqSecret: Bytes,
  recipient: WrappingPublicKey,
  { ephemeralPublicKey, kemCiphertext }: Encapsulation,
): Promise<CryptoKey> {
  try {
    const ecdhBaseKey = await crypto.subtle.deriveKey(
      { name: 'ECDH', public: ecdhPublicKey },
      ecdhPrivateKey,
      'HKDF',
      false,
      ['deriveKey'],
    )
    const transcript = encode(
      SEAL_DOMAIN,
      recipient.p256,
      ephemeralPublicKey,
      recipient.mlKem768,
      kemCiphertext,
    )
    const info = new Uint8Array(await crypto.subtle.digest('SHA-512', transcript))
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: pqSecret, info },
      ecdhBaseKey,
      AES_GCM_256,
      false,
      SEAL_KEY_USAGES,
    )
  } finally {
    wipeBytes(pqSecret)
  }
}

function aesGcmParams(iv: Bytes, aad: Bytes): AesGcmParams {
  return { name: 'AES-GCM', iv, additionalData: aad }
}
