import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { type Bytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { importP256EcdhPublicKey, isP256Spki, P256_ECDH } from './p256-spki.js'

// Storage format v1 hybrid PQ sealing parameters (ECDH P-256 + FIPS 203 ML-KEM-768 + AES-256-GCM).
export const IV_LENGTH = 12
export const ML_KEM_SEED_LENGTH = ml_kem768.lengths.seed!
export const ML_KEM_PUBLIC_KEY_LENGTH = ml_kem768.lengths.publicKey!
export const ML_KEM_CIPHERTEXT_LENGTH = ml_kem768.lengths.cipherText!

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

/** Checks that `bytes` is a structurally valid FIPS 203 ML-KEM-768 encapsulation key. */
export function isMlKemPublicKey(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== ML_KEM_PUBLIC_KEY_LENGTH) return false
  try {
    const prepared = ml_kem768.prepare(bytes)
    prepared.clean()
    return true
  } catch {
    return false
  }
}

export function isWrappingPublicKey(key: WrappingPublicKey): boolean {
  return isP256Spki(key.p256) && isMlKemPublicKey(key.mlKem768)
}

export function equalWrappingPublicKey(a: WrappingPublicKey, b: WrappingPublicKey): boolean {
  return equalBytes(a.p256, b.p256) && equalBytes(a.mlKem768, b.mlKem768)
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

/** Decrypts and validates the ML-KEM-768 seed from an unprotected header. Caller must wipe the returned bytes. */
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
  if (
    seed.byteLength !== ML_KEM_SEED_LENGTH ||
    !mlKemSeedMatches(seed, wrappingPublicKey.mlKem768)
  ) {
    wipeBytes(seed)
    throw new Error('Unprotected ML-KEM-768 seed does not match header public key')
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
): Promise<Sealed> {
  const recipientP256 = await importP256EcdhPublicKey(recipientPublicKey.p256)
  const ephemeral = await crypto.subtle.generateKey(P256_ECDH, false, ['deriveKey'])
  const ephemeralPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('spki', ephemeral.publicKey),
  )

  const { cipherText: kemCiphertext, sharedSecret: pqSecret } = ml_kem768.encapsulate(
    recipientPublicKey.mlKem768,
  )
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
): Promise<Cipher> {
  if (sealed.kemCiphertext.byteLength !== ML_KEM_CIPHERTEXT_LENGTH) {
    throw new Error('Invalid ML-KEM-768 ciphertext length')
  }
  const ephemeralP256 = await importP256EcdhPublicKey(sealed.ephemeralPublicKey)
  const { publicKey: derivedEk, secretKey: dk } = ml_kem768.keygen(privateKey.mlKemSeed)
  let pqSecret: Bytes | undefined
  try {
    if (!equalBytes(derivedEk, recipientPublicKey.mlKem768)) {
      throw new Error('ML-KEM-768 wrapping key mismatch')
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
 *   AES-256-GCM key = HKDF-Expand(PRK, info = transcript, 32)
 * The classical ECDH shared secret never leaves WebCrypto as JS bytes, and `info` binds
 * the full transcript of both public keys and ciphertexts.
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
  // Hash the transcript with SHA-512 (64 bytes): preserves full post-quantum collision resistance
  // while staying well below WebCrypto/OpenSSL's 1024-byte HKDF `info` limit.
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
