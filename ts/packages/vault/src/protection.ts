import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { closedError } from './connection.js'
import { VaultError, webCryptoError } from './errors.js'
import { P256_ECDH } from './p256-spki.js'
import { assertOnlyFields, corrupted, type Fields, readBytes, readMinBytes } from './readers.js'
import {
  AES_GCM_256,
  AES_GCM_TAG_LENGTH,
  IV_LENGTH,
  ML_KEM_SEED_LENGTH,
  mlKemSeedMatches,
  openSealed,
  type WrappingPrivateKey,
  type WrappingPublicKey,
} from './seal.js'
import {
  creationOptions,
  extractCreatedCredential,
  isUserVerified,
  MAX_CREDENTIAL_ID_LENGTH,
  matchesRpIdHash,
  noUserVerification,
  prompt,
  readPrfExtension,
  type StartPrompt,
  secondPrompt,
} from './webauthn.js'

// Storage format v1 passkey protection constants.
const DOMAIN_UNLOCK = 'vault/v1/unlock'
const DOMAIN_KEK_P256 = 'vault/v1/unlock/p256'
const DOMAIN_KEK_MLKEM = 'vault/v1/unlock/mlkem'
const DOMAIN_HEADER_AAD = 'vault/v1/header'

export const UNLOCK_KIND = 'passkey'
const SALT_LENGTH = 32
const PRF_OUTPUT_LENGTH = 32
const USER_MARK_LENGTH = 16
const USER_ID_RANDOM_LENGTH = 16
const UNLOCK_CHALLENGE_LENGTH = 32

const PRF_INPUT = encode(DOMAIN_UNLOCK)
const KEK_P256_INFO = encode(DOMAIN_KEK_P256)
const KEK_MLKEM_INFO = encode(DOMAIN_KEK_MLKEM)

export type ProtectionSupport = 'unsupported' | 'unknown'

/** Protected header payload: both hybrid wrapping private halves wrapped under PRF-derived AES-256-GCM keys. */
export interface UnlockProtection {
  readonly kind: typeof UNLOCK_KIND
  readonly credentialId: Bytes
  readonly salt: Bytes
  readonly p256Iv: Bytes
  /** PKCS#8 P-256 private key wrapped with AES-256-GCM under KEK_p256. */
  readonly wrappedP256PrivateKey: Bytes
  readonly mlKemIv: Bytes
  /** 64-byte ML-KEM-768 seed encrypted with AES-256-GCM under KEK_mlkem. */
  readonly wrappedMlKemSeed: Bytes
}

/** PRF output imported as a non-extractable HKDF key, paired with its unlock credential id. */
export interface UnlockSecret {
  readonly credentialId: Bytes
  readonly secret: CryptoKey
}

/** Result of an unlock passkey assertion prompt. */
export interface PresentedUnlock {
  readonly credentialId: Bytes
  readonly secret: CryptoKey | undefined
}

export function parseUnlockProtection(protection: Fields): UnlockProtection {
  const name = 'header.protection'
  assertOnlyFields(protection, name, [
    'kind',
    'credentialId',
    'salt',
    'p256Iv',
    'wrappedP256PrivateKey',
    'mlKemIv',
    'wrappedMlKemSeed',
  ])
  const credentialId = readMinBytes(protection.credentialId, `${name}.credentialId`, 1)
  if (credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) {
    throw corrupted(`${name}.credentialId`)
  }
  return {
    kind: UNLOCK_KIND,
    credentialId,
    salt: readBytes(protection.salt, `${name}.salt`, SALT_LENGTH),
    p256Iv: readBytes(protection.p256Iv, `${name}.p256Iv`, IV_LENGTH),
    wrappedP256PrivateKey: readMinBytes(
      protection.wrappedP256PrivateKey,
      `${name}.wrappedP256PrivateKey`,
      AES_GCM_TAG_LENGTH + 1,
    ),
    mlKemIv: readBytes(protection.mlKemIv, `${name}.mlKemIv`, IV_LENGTH),
    wrappedMlKemSeed: readBytes(
      protection.wrappedMlKemSeed,
      `${name}.wrappedMlKemSeed`,
      ML_KEM_SEED_LENGTH + AES_GCM_TAG_LENGTH,
    ),
  }
}

export function equalUnlockProtection(a: UnlockProtection, b: UnlockProtection): boolean {
  return (
    equalBytes(a.credentialId, b.credentialId) &&
    equalBytes(a.salt, b.salt) &&
    equalBytes(a.p256Iv, b.p256Iv) &&
    equalBytes(a.wrappedP256PrivateKey, b.wrappedP256PrivateKey) &&
    equalBytes(a.mlKemIv, b.mlKemIv) &&
    equalBytes(a.wrappedMlKemSeed, b.wrappedMlKemSeed)
  )
}

/**
 * Prompt-free browser capability check for passkey protection.
 * Returns `'unsupported'` when WebAuthn or `extension:prf` is known to be absent;
 * otherwise `'unknown'` (authenticator PRF support can only be confirmed during `protect()`).
 */
export async function protectionSupport(): Promise<ProtectionSupport> {
  if (
    typeof PublicKeyCredential !== 'function' ||
    typeof navigator === 'undefined' ||
    navigator.credentials === undefined
  ) {
    return 'unsupported'
  }
  const maybeCaps = PublicKeyCredential as unknown as {
    getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>
  }
  if (typeof maybeCaps.getClientCapabilities !== 'function') return 'unknown'
  try {
    const capabilities = await maybeCaps.getClientCapabilities()
    return capabilities['extension:prf'] === false ? 'unsupported' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Prompts for the unlock passkey `credentialId` with user verification and PRF evaluation.
 * Starts the WebAuthn call before its first await so user gesture activation is preserved.
 */
export async function presentUnlockPasskey(credentialId: Bytes): Promise<PresentedUnlock> {
  const { credentialId: answeredBy, result } = await assertUnlock(credentialId)
  const secret = result === undefined ? undefined : await importPrfSecret(result)
  return { credentialId: answeredBy, secret }
}

/**
 * Creates a new discoverable unlock passkey with PRF enabled.
 * Starts `credentials.create()` before its first await; verifies UV in attestation data;
 * runs a follow-up assertion if the authenticator reports `prf.enabled === true` without an inline result.
 */
export async function createUnlockPasskey(isClosed?: () => boolean): Promise<UnlockSecret> {
  if (typeof navigator === 'undefined' || navigator.credentials === undefined) {
    throw new VaultError('unsupported', 'WebAuthn is not available in this environment')
  }
  const label = `Vault unlock (${new Date().toISOString().slice(0, 10)})`
  const publicKey = creationOptions(unlockUserId(), label, {
    prf: { eval: { first: PRF_INPUT } },
  })
  const credential = await prompt(() => navigator.credentials.create({ publicKey }))
  const prf = credential instanceof PublicKeyCredential ? readPrfExtension(credential) : undefined
  if (isClosed?.()) {
    wipePrfResult(prf?.results?.first)
    throw closedError()
  }
  let credentialId: Bytes
  try {
    // Only the credential id, UV flag, and rpIdHash are needed; Safari 27.2 may omit getPublicKey() with extensions.
    ;({ credentialId } = extractCreatedCredential(credential, 'The unlock passkey'))
  } catch (error) {
    wipePrfResult(prf?.results?.first)
    throw error
  }
  let result: unknown = prf?.results?.first
  if (result === undefined && prf?.enabled === true) {
    const second = await assertUnlock(credentialId, (start) => secondPrompt(start, isClosed))
    if (!equalBytes(second.credentialId, credentialId)) {
      wipePrfResult(second.result)
      throw new VaultError('unavailable', 'The second prompt was answered by another passkey')
    }
    result = second.result
  }
  if (result === undefined) {
    throw new VaultError('unsupported', 'The authenticator returned no PRF result')
  }
  const secret = await importPrfSecret(result)
  return { credentialId, secret }
}

async function assertUnlock(
  credentialId: Bytes,
  ask: (start: StartPrompt) => Promise<Credential | null> = prompt,
): Promise<{ credentialId: Bytes; result: unknown }> {
  if (typeof navigator === 'undefined' || navigator.credentials === undefined) {
    throw new VaultError('unsupported', 'WebAuthn is not available in this environment')
  }
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(UNLOCK_CHALLENGE_LENGTH))),
    allowCredentials: [{ type: 'public-key', id: credentialId }],
    userVerification: 'required',
    extensions: {
      prf: { eval: { first: PRF_INPUT } },
    } as unknown as AuthenticationExtensionsClientInputs,
  }
  const credential = await ask(() => navigator.credentials.get({ publicKey }))
  if (
    typeof PublicKeyCredential === 'undefined' ||
    typeof AuthenticatorAssertionResponse === 'undefined' ||
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  ) {
    throw new VaultError('unavailable', 'The browser returned no passkey assertion')
  }
  const result: unknown = readPrfExtension(credential)?.results?.first
  const authData = new Uint8Array(credential.response.authenticatorData)
  if (!isUserVerified(authData)) {
    wipePrfResult(result)
    throw noUserVerification('The unlock passkey')
  }
  if (!matchesRpIdHash(authData)) {
    wipePrfResult(result)
    throw new VaultError('unavailable', 'The unlock passkey RP ID hash does not match this origin')
  }
  return { credentialId: new Uint8Array(credential.rawId), result }
}

/**
 * Wraps the hybrid wrapping private pair under PRF-derived AES-256-GCM keys and returns both
 * the persisted `UnlockProtection` record and a non-extractable in-memory `WrappingPrivateKey`.
 */
export async function protectWrappingKey(
  unlock: UnlockSecret,
  v: number,
  wrappingPublicKey: WrappingPublicKey,
  extractableP256PrivateKey: CryptoKey,
  mlKemSeed: Bytes,
): Promise<{ protection: UnlockProtection; privateKey: WrappingPrivateKey }> {
  const { credentialId } = unlock
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SALT_LENGTH)))
  const p256Iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)))
  const mlKemIv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)))
  const aad = protectionAad(v, wrappingPublicKey, credentialId, salt)

  try {
    const [kekP256, kekMlKem] = await deriveKeks(unlock.secret, salt)
    const p256Params: AesGcmParams = { name: 'AES-GCM', iv: p256Iv, additionalData: aad }
    const mlKemParams: AesGcmParams = { name: 'AES-GCM', iv: mlKemIv, additionalData: aad }

    const wrappedP256PrivateKey = new Uint8Array(
      await crypto.subtle.wrapKey('pkcs8', extractableP256PrivateKey, kekP256, p256Params),
    )
    const wrappedMlKemSeed = new Uint8Array(
      await crypto.subtle.encrypt(mlKemParams, kekMlKem, mlKemSeed),
    )
    // Re-unwrap P-256 as non-extractable so the unlocked context never holds an extractable CryptoKey.
    const p256PrivateKey = await unwrapP256PrivateKey(kekP256, p256Params, wrappedP256PrivateKey)
    const heldSeed = copyBytes(mlKemSeed)

    return {
      protection: {
        kind: UNLOCK_KIND,
        credentialId,
        salt,
        p256Iv,
        wrappedP256PrivateKey,
        mlKemIv,
        wrappedMlKemSeed,
      },
      privateKey: { p256PrivateKey, mlKemSeed: heldSeed },
    }
  } catch (cause) {
    throw webCryptoError('Failed to wrap vault keys under passkey protection', cause)
  }
}

/** Unwraps both hybrid wrapping private halves from a protected header; throws `corrupted` on any mismatch. */
export async function unwrapWrappingKey(
  secret: CryptoKey,
  header: {
    readonly v: number
    readonly wrappingPublicKey: WrappingPublicKey
    readonly protection: UnlockProtection
  },
): Promise<WrappingPrivateKey> {
  const { v, wrappingPublicKey, protection } = header
  const { credentialId, salt, p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed } =
    protection
  const aad = protectionAad(v, wrappingPublicKey, credentialId, salt)

  let kekP256: CryptoKey
  let kekMlKem: CryptoKey
  try {
    ;[kekP256, kekMlKem] = await deriveKeks(secret, salt)
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to derive unlock keys', cause)
  }

  const p256PrivateKey = await openSealed(
    () =>
      unwrapP256PrivateKey(
        kekP256,
        { name: 'AES-GCM', iv: p256Iv, additionalData: aad },
        wrappedP256PrivateKey,
      ),
    'header.protection does not decrypt',
  )
  const plainSeed = await openSealed(
    () =>
      crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: mlKemIv, additionalData: aad },
        kekMlKem,
        wrappedMlKemSeed,
      ),
    'header.protection does not decrypt',
  )
  const mlKemSeed = new Uint8Array(plainSeed)
  if (
    mlKemSeed.byteLength !== ML_KEM_SEED_LENGTH ||
    !mlKemSeedMatches(mlKemSeed, wrappingPublicKey.mlKem768)
  ) {
    wipeBytes(mlKemSeed)
    throw corrupted('header.protection does not decrypt')
  }
  return { p256PrivateKey, mlKemSeed }
}

function unwrapP256PrivateKey(
  kek: CryptoKey,
  params: AesGcmParams,
  wrappedPrivateKey: Bytes,
): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey('pkcs8', wrappedPrivateKey, kek, params, P256_ECDH, false, [
    'deriveKey',
  ])
}

/** AAD binding every non-ciphertext field of a protected header. */
export function protectionAad(
  v: number,
  wrappingPublicKey: WrappingPublicKey,
  credentialId: Bytes,
  salt: Bytes,
): Bytes {
  return encode(
    DOMAIN_HEADER_AAD,
    v,
    wrappingPublicKey.p256,
    wrappingPublicKey.mlKem768,
    UNLOCK_KIND,
    credentialId,
    salt,
  )
}

function unlockUserId(): Bytes {
  const id = new Uint8Array(new ArrayBuffer(USER_MARK_LENGTH + USER_ID_RANDOM_LENGTH))
  id.set(sha256(PRF_INPUT).subarray(0, USER_MARK_LENGTH))
  id.set(crypto.getRandomValues(new Uint8Array(USER_ID_RANDOM_LENGTH)), USER_MARK_LENGTH)
  return id
}

function wipePrfResult(result: unknown): void {
  if (ArrayBuffer.isView(result)) {
    wipeBytes(new Uint8Array(result.buffer, result.byteOffset, result.byteLength))
  } else if (result instanceof ArrayBuffer) {
    wipeBytes(new Uint8Array(result))
  }
}

/** Validates that a WebAuthn PRF output is a 32-byte ArrayBuffer/view, imports as HKDF key, and wipes it. */
async function importPrfSecret(result: unknown): Promise<CryptoKey> {
  let bytes: Uint8Array
  if (ArrayBuffer.isView(result)) {
    bytes = new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
  } else if (result instanceof ArrayBuffer) {
    bytes = new Uint8Array(result)
  } else {
    throw new VaultError('unsupported', 'The authenticator returned a malformed PRF output')
  }
  if (bytes.byteLength !== PRF_OUTPUT_LENGTH) {
    wipeBytes(bytes)
    throw new VaultError(
      'unsupported',
      `The authenticator returned a ${bytes.byteLength}-byte PRF output (expected ${PRF_OUTPUT_LENGTH})`,
    )
  }
  const keyBytes = copyBytes(bytes)
  wipeBytes(bytes)
  try {
    return await crypto.subtle.importKey('raw', keyBytes, 'HKDF', false, ['deriveKey'])
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to import the PRF secret', cause)
  } finally {
    wipeBytes(keyBytes)
  }
}

/** Derives two domain-separated AES-256-GCM keys so key-wrapping and seed-encryption never share a key or nonce space. */
function deriveKeks(secret: CryptoKey, salt: Bytes): Promise<[CryptoKey, CryptoKey]> {
  return Promise.all([
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: KEK_P256_INFO },
      secret,
      AES_GCM_256,
      false,
      ['wrapKey', 'unwrapKey'],
    ),
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: KEK_MLKEM_INFO },
      secret,
      AES_GCM_256,
      false,
      ['encrypt', 'decrypt'],
    ),
  ])
}
