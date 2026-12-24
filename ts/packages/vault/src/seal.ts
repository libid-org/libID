import { type KEMPrepared, ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { type Bytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { VaultError } from './errors.js'
import { importP256EcdhPublicKey, P256_ECDH } from './p256-spki.js'
import { corrupted } from './readers.js'

// Storage format v1 hybrid PQ sealing parameters (ECDH P-256 + FIPS 203 ML-KEM-768 + AES-256-GCM).
export const IV_LENGTH = 12
export const AES_GCM_TAG_LENGTH = 16
export const ML_KEM_SEED_LENGTH = ml_kem768.lengths.seed!
export const ML_KEM_PUBLIC_KEY_LENGTH = ml_kem768.lengths.publicKey!
export const ML_KEM_CIPHERTEXT_LENGTH = ml_kem768.lengths.cipherText!

// FIPS 203 ML-KEM-768 modulus and packed polynomial-vector byte length (384 * k, k = 3).
const ML_KEM_Q = 3329
const ML_KEM_PACKED_T_LENGTH = 1152

const SEAL_DOMAIN = 'vault/v1/seal-p256-mlkem768'
const UNPROTECTED_MLKEM_AAD_DOMAIN = 'vault/v1/header-unprotected-mlkem'

export const AES_GCM_256: AesKeyGenParams = { name: 'AES-GCM', length: 256 }

/** Per-vault hybrid wrapping public key. Sealing a new key requires only this public half. */
export interface WrappingPublicKey {
  /** SPKI-encoded P-256 ECDH public key (91 bytes). */
  readonly p256: Bytes
  /** FIPS 203 ML-KEM-768 encapsulation key (1,184 bytes). */
  readonly mlKem768: Bytes
}

/** Unwrapped wrapping private material held in memory for unsealing. */
export interface WrappingPrivateKey {
  readonly p256PrivateKey: CryptoKey
  readonly mlKemSeed: Bytes
}

/** Short-lived lease over wrapping private material; call `release()` in `finally`. */
export interface WrappingPrivateKeyLease extends WrappingPrivateKey {
  release(): void
}

/**
 * Optional pre-expanded sealing/unsealing state used by batch operations (`protect()`)
 * to avoid repeating `ml_kem768.keygen` and `ml_kem768.prepare` per key.
 */
export interface SealBatchContext {
  readonly recipientP256: CryptoKey
  readonly preparedMlKem: KEMPrepared
  release(): void
}

export interface UnsealBatchContext {
  readonly p256PrivateKey: CryptoKey
  readonly mlKemSecretKey: Bytes
  release(): void
}

/** Freshly generated hybrid wrapping key pair prior to storage or protection. */
export interface GeneratedWrappingKeyPair {
  readonly publicKey: WrappingPublicKey
  readonly p256PrivateKey: CryptoKey
  readonly mlKemSeed: Bytes
  /** Zeroes the raw ML-KEM seed buffer once stored or abandoned. */
  erase(): void
}

/** One-time AES-256-GCM cipher derived by the hybrid KEM to seal or unseal a single key record. */
export interface Cipher {
  readonly key: CryptoKey
  readonly params: AesGcmParams
}

/** Hybrid-sealed private key envelope persisted in a sealed key record. */
export interface Sealed {
  /** SPKI of the one-time P-256 ECDH public key (91 bytes). */
  readonly ephemeralPublicKey: Bytes
  /** FIPS 203 ML-KEM-768 encapsulation ciphertext (1,088 bytes). */
  readonly kemCiphertext: Bytes
  /** Fresh 96-bit AES-GCM IV. */
  readonly iv: Bytes
  /** AES-256-GCM ciphertext + 128-bit authentication tag. */
  readonly ciphertext: Bytes
}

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
    throw new VaultError('unavailable', 'WebCrypto failed while unsealing stored material', {
      cause,
    })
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

export function equalWrappingPublicKey(a: WrappingPublicKey, b: WrappingPublicKey): boolean {
  return equalBytes(a.p256, b.p256) && equalBytes(a.mlKem768, b.mlKem768)
}

/** Pre-imports P-256 and pre-expands ML-KEM-768 public key once for batch sealing (`protect()`). */
export async function createSealBatchContext(
  recipientPublicKey: WrappingPublicKey,
): Promise<SealBatchContext> {
  const recipientP256 = await importP256EcdhPublicKey(recipientPublicKey.p256)
  const preparedMlKem = ml_kem768.prepare(recipientPublicKey.mlKem768)
  return {
    recipientP256,
    preparedMlKem,
    release: () => preparedMlKem.clean(),
  }
}

/** Expands and verifies the ML-KEM-768 decapsulation key once for batch unsealing (`protect()`). */
export function createUnsealBatchContext(
  privateKey: WrappingPrivateKey,
  recipientPublicKey: WrappingPublicKey,
): UnsealBatchContext {
  const { publicKey: derivedEk, secretKey: mlKemSecretKey } = ml_kem768.keygen(privateKey.mlKemSeed)
  if (!equalBytes(derivedEk, recipientPublicKey.mlKem768)) {
    wipeBytes(mlKemSecretKey)
    throw new Error('ML-KEM-768 wrapping key mismatch')
  }
  return {
    p256PrivateKey: privateKey.p256PrivateKey,
    mlKemSecretKey,
    release: () => wipeBytes(mlKemSecretKey),
  }
}

/**
 * Generates a fresh hybrid wrapping key pair (ECDH P-256 + ML-KEM-768).
 * `extractableP256` is true only during `protect()` so WebCrypto `wrapKey` can wrap the P-256 half.
 */
export async function generateWrappingKeyPair(
  extractableP256 = false,
): Promise<GeneratedWrappingKeyPair> {
  const pair = await crypto.subtle.generateKey(P256_ECDH, extractableP256, ['deriveKey'])
  const p256Spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))

  const mlKemSeed = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(ML_KEM_SEED_LENGTH)))
  let mlKemPublicKey: Bytes
  try {
    const { publicKey, secretKey } = ml_kem768.keygen(mlKemSeed)
    wipeBytes(secretKey)
    mlKemPublicKey = publicKey
  } catch (error) {
    wipeBytes(mlKemSeed)
    throw error
  }

  return {
    publicKey: { p256: p256Spki, mlKem768: mlKemPublicKey },
    p256PrivateKey: pair.privateKey,
    mlKemSeed,
    erase: () => wipeBytes(mlKemSeed),
  }
}

/**
 * Encrypts the ML-KEM-768 seed under a fresh non-extractable WebCrypto AES-256-GCM key
 * for unprotected mode so no raw secret key bytes are stored in IndexedDB.
 */
export async function wrapUnprotectedMlKemSeed(
  v: number,
  wrappingPublicKey: WrappingPublicKey,
  mlKemSeed: Bytes,
): Promise<{ mlKemWrapKey: CryptoKey; mlKemIv: Bytes; wrappedMlKemSeed: Bytes }> {
  const mlKemWrapKey = await crypto.subtle.generateKey(AES_GCM_256, false, ['encrypt', 'decrypt'])
  const mlKemIv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)))
  const aad = unprotectedMlKemAad(v, wrappingPublicKey)
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: mlKemIv, additionalData: aad },
    mlKemWrapKey,
    mlKemSeed,
  )
  return { mlKemWrapKey, mlKemIv, wrappedMlKemSeed: new Uint8Array(ciphertext) }
}

/**
 * Decrypts the ML-KEM-768 seed from an unprotected header (binding public keys in AAD).
 * Keypair public-key agreement is checked once when `unseal` / `createUnsealBatchContext` expands the seed.
 * Caller must wipe the returned bytes.
 */
export async function unwrapUnprotectedMlKemSeed(
  v: number,
  wrappingPublicKey: WrappingPublicKey,
  mlKemWrapKey: CryptoKey,
  mlKemIv: Bytes,
  wrappedMlKemSeed: Bytes,
): Promise<Bytes> {
  const aad = unprotectedMlKemAad(v, wrappingPublicKey)
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: mlKemIv, additionalData: aad },
    mlKemWrapKey,
    wrappedMlKemSeed,
  )
  const seed = new Uint8Array(plain)
  if (seed.byteLength !== ML_KEM_SEED_LENGTH) {
    wipeBytes(seed)
    throw new Error('Unprotected ML-KEM-768 seed has unexpected length')
  }
  return seed
}

/** Verifies that a 64-byte FIPS 203 seed derives the expected ML-KEM-768 encapsulation key. */
export function mlKemSeedMatches(seed: Bytes, expectedPublicKey: Bytes): boolean {
  if (seed.byteLength !== ML_KEM_SEED_LENGTH) return false
  const { publicKey, secretKey } = ml_kem768.keygen(seed)
  wipeBytes(secretKey)
  return equalBytes(publicKey, expectedPublicKey)
}

/**
 * Hybrid PQ sealing (ECDH P-256 + ML-KEM-768 -> HKDF-SHA-256 -> AES-256-GCM).
 * Uses only the recipient's public keys, so generating a new key never requires unlocking.
 */
export async function seal(
  recipientPublicKey: WrappingPublicKey,
  aad: Bytes,
  encrypt: (cipher: Cipher) => Promise<ArrayBuffer>,
  batch?: SealBatchContext,
): Promise<Sealed> {
  const recipientP256 = batch
    ? batch.recipientP256
    : await importP256EcdhPublicKey(recipientPublicKey.p256)
  const ephemeral = await crypto.subtle.generateKey(P256_ECDH, false, ['deriveKey'])
  const ephemeralPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('spki', ephemeral.publicKey),
  )

  const { cipherText: kemCiphertext, sharedSecret: pqSecret } = batch
    ? batch.preparedMlKem.encapsulate()
    : ml_kem768.encapsulate(recipientPublicKey.mlKem768)
  try {
    const sharedKey = await combineSecrets(
      ephemeral.privateKey,
      recipientP256,
      pqSecret,
      recipientPublicKey,
      ephemeralPublicKey,
      kemCiphertext,
    )
    const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)))
    const ciphertext = await encrypt({ key: sharedKey, params: aesGcmParams(iv, aad) })
    return {
      ephemeralPublicKey,
      kemCiphertext,
      iv,
      ciphertext: new Uint8Array(ciphertext),
    }
  } finally {
    wipeBytes(pqSecret)
  }
}

/** Re-derives the AES-256-GCM cipher that opens `sealed` using the hybrid wrapping private key. */
export async function unseal(
  privateKey: WrappingPrivateKey,
  recipientPublicKey: WrappingPublicKey,
  sealed: Sealed,
  aad: Bytes,
  batch?: UnsealBatchContext,
): Promise<Cipher> {
  if (sealed.kemCiphertext.byteLength !== ML_KEM_CIPHERTEXT_LENGTH) {
    throw corrupted('key.sealed.kemCiphertext has unexpected length')
  }
  let ephemeralP256: CryptoKey
  try {
    ephemeralP256 = await importP256EcdhPublicKey(sealed.ephemeralPublicKey)
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'DataError') {
      throw corrupted('key.sealed.ephemeralPublicKey', cause)
    }
    throw cause
  }
  if (batch) {
    const pqSecret = ml_kem768.decapsulate(sealed.kemCiphertext, batch.mlKemSecretKey)
    try {
      const sharedKey = await combineSecrets(
        batch.p256PrivateKey,
        ephemeralP256,
        pqSecret,
        recipientPublicKey,
        sealed.ephemeralPublicKey,
        sealed.kemCiphertext,
      )
      return { key: sharedKey, params: aesGcmParams(sealed.iv, aad) }
    } finally {
      wipeBytes(pqSecret)
    }
  }

  const { publicKey: derivedEk, secretKey: dk } = ml_kem768.keygen(privateKey.mlKemSeed)
  let pqSecret: Bytes | undefined
  try {
    if (!equalBytes(derivedEk, recipientPublicKey.mlKem768)) {
      throw corrupted('ML-KEM-768 wrapping key mismatch')
    }
    pqSecret = ml_kem768.decapsulate(sealed.kemCiphertext, dk)
    const sharedKey = await combineSecrets(
      privateKey.p256PrivateKey,
      ephemeralP256,
      pqSecret,
      recipientPublicKey,
      sealed.ephemeralPublicKey,
      sealed.kemCiphertext,
    )
    return { key: sharedKey, params: aesGcmParams(sealed.iv, aad) }
  } finally {
    wipeBytes(dk)
    if (pqSecret !== undefined) wipeBytes(pqSecret)
  }
}

/**
 * Dual-PRF hybrid KEM combiner via WebCrypto HKDF-SHA-256:
 *   PRK = HMAC-SHA-256(key = pqSecret, msg = ecdhSecret)
 *   AES-256-GCM key = HKDF-Expand(PRK, info = SHA-512(transcript), 32)
 * The classical ECDH shared secret never leaves WebCrypto as JS bytes, and `info` binds
 * the full transcript of both public keys and ciphertexts within WebCrypto's 1024-byte info cap.
 */
async function combineSecrets(
  ecdhPrivateKey: CryptoKey,
  ecdhPublicKey: CryptoKey,
  pqSecret: Bytes,
  recipientPublicKey: WrappingPublicKey,
  ephemeralP256Spki: Bytes,
  kemCiphertext: Bytes,
): Promise<CryptoKey> {
  const ecdhBaseKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: ecdhPublicKey },
    ecdhPrivateKey,
    'HKDF',
    false,
    ['deriveKey'],
  )
  const transcript = encode(
    SEAL_DOMAIN,
    recipientPublicKey.p256,
    ephemeralP256Spki,
    recipientPublicKey.mlKem768,
    kemCiphertext,
  )
  const info = new Uint8Array(await crypto.subtle.digest('SHA-512', transcript))
  const salt = copyBytes(pqSecret)
  try {
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info },
      ecdhBaseKey,
      AES_GCM_256,
      false,
      ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt'],
    )
  } finally {
    wipeBytes(salt)
  }
}

function unprotectedMlKemAad(v: number, wrappingPublicKey: WrappingPublicKey): Bytes {
  return encode(UNPROTECTED_MLKEM_AAD_DOMAIN, v, wrappingPublicKey.p256, wrappingPublicKey.mlKem768)
}

function aesGcmParams(iv: Bytes, aad: Bytes): AesGcmParams {
  return { name: 'AES-GCM', iv, additionalData: aad }
}
