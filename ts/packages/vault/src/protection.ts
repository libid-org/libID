import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { VaultError, webCryptoError } from './errors.js'
import { P256_ECDH } from './p256-spki.js'
import {
  AES_GCM_256,
  expandPrivateKey,
  type GeneratedWrappingKeyPair,
  IV_LENGTH,
  openSealed,
  randomBytes,
  type WrappingPrivateKey,
} from './seal.js'
import type { ProtectedHeader } from './types.js'
import {
  creationOptions,
  extractCreatedCredential,
  forgetCredential,
  hasWebAuthn,
  isUserVerified,
  matchesRpIdHash,
  noUserVerification,
  prompt,
  readPrfExtension,
  type StartPrompt,
  secondPrompt,
  wipePrfResult,
} from './webauthn.js'

// Storage format v1 passkey protection constants.
const DOMAIN_UNLOCK = 'vault/v1/unlock'
const DOMAIN_KEK_P256 = 'vault/v1/unlock/p256'
const DOMAIN_KEK_MLKEM = 'vault/v1/unlock/mlkem'
const DOMAIN_HEADER_AAD = 'vault/v1/header'

export const UNLOCK_KIND = 'passkey' satisfies ProtectedHeader['kind']
export const SALT_LENGTH = 32
const PRF_OUTPUT_LENGTH = 32
const USER_MARK_LENGTH = 16
const USER_ID_RANDOM_LENGTH = 16
const UNLOCK_CHALLENGE_LENGTH = 32

const PRF_INPUT = encode(DOMAIN_UNLOCK)
const KEK_P256_INFO = encode(DOMAIN_KEK_P256)
const KEK_MLKEM_INFO = encode(DOMAIN_KEK_MLKEM)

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

/**
 * Prompt-free browser capability check for passkey protection. `false` means WebAuthn or
 * `extension:prf` is known to be absent; `true` still leaves the authenticator to be found out
 * by `protect()`.
 */
export async function canProtect(): Promise<boolean> {
  if (!hasWebAuthn()) return false
  const maybeCaps = PublicKeyCredential as unknown as {
    getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>
  }
  try {
    const capabilities = await maybeCaps.getClientCapabilities?.()
    return capabilities?.['extension:prf'] !== false
  } catch {
    return true
  }
}

/**
 * Prompts for the unlock passkey `credentialId` with user verification and PRF evaluation.
 * Starts the WebAuthn call before its first await so user gesture activation is preserved.
 */
export async function presentUnlockPasskey(
  credentialId: Bytes,
  signal: AbortSignal,
): Promise<PresentedUnlock> {
  const { credentialId: answeredBy, result } = await assertUnlock(credentialId, signal)
  const secret = result === undefined ? undefined : await importPrfSecret(result)
  return { credentialId: answeredBy, secret }
}

/**
 * Creates a new discoverable unlock passkey with PRF enabled.
 * Starts `credentials.create()` before its first await; verifies UV in attestation data;
 * runs a follow-up assertion if the authenticator reports `prf.enabled === true` without an inline result.
 * A passkey that turns out unusable is reported to its provider as unknown.
 */
export async function createUnlockPasskey(signal: AbortSignal): Promise<UnlockSecret> {
  const label = `Vault unlock (${new Date().toISOString().slice(0, 10)})`
  const publicKey = creationOptions(unlockUserId(), label, {
    prf: { eval: { first: PRF_INPUT } },
  })
  const credential = await prompt(
    (signal) => navigator.credentials.create({ publicKey, signal }),
    signal,
  )
  const prf = credential instanceof PublicKeyCredential ? readPrfExtension(credential) : undefined
  let result: unknown = prf?.results?.first
  // Read ahead of the checks, so that a passkey failing them can be forgotten.
  const created =
    credential instanceof PublicKeyCredential ? new Uint8Array(credential.rawId) : undefined
  try {
    // Only the credential id, UV flag, and rpIdHash are needed; Safari 27.2 may omit getPublicKey() with extensions.
    const { credentialId } = extractCreatedCredential(credential, 'The unlock passkey')
    if (result === undefined && prf?.enabled === true) {
      const second = await assertUnlock(credentialId, signal, secondPrompt)
      result = second.result
      if (!equalBytes(second.credentialId, credentialId)) {
        throw new VaultError('unavailable', 'The second prompt was answered by another passkey')
      }
    }
    if (result === undefined) {
      throw new VaultError('unsupported', 'The authenticator returned no PRF result')
    }
    return { credentialId, secret: await importPrfSecret(result) }
  } catch (error) {
    wipePrfResult(result)
    if (created) forgetCredential(created)
    throw error
  }
}

async function assertUnlock(
  credentialId: Bytes,
  signal: AbortSignal,
  ask: (start: StartPrompt, signal: AbortSignal) => Promise<Credential | null> = prompt,
): Promise<{ credentialId: Bytes; result: unknown }> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: randomBytes(UNLOCK_CHALLENGE_LENGTH),
    allowCredentials: [{ type: 'public-key', id: credentialId }],
    userVerification: 'required',
    extensions: {
      prf: { eval: { first: PRF_INPUT } },
    } as unknown as AuthenticationExtensionsClientInputs,
  }
  const credential = await ask((signal) => navigator.credentials.get({ publicKey, signal }), signal)
  if (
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
 * Wraps a fresh hybrid key pair under PRF-derived AES-256-GCM keys. Returns the header to store
 * and the non-extractable private key that opens it.
 */
export async function createProtectedHeader(
  { credentialId, secret }: UnlockSecret,
  v: ProtectedHeader['v'],
  { publicKey, p256PrivateKey, mlKemSeed }: GeneratedWrappingKeyPair,
): Promise<{ header: ProtectedHeader; privateKey: WrappingPrivateKey }> {
  const identity = {
    v,
    kind: UNLOCK_KIND,
    wrappingPublicKey: publicKey,
    credentialId,
    salt: randomBytes(SALT_LENGTH),
  } as const
  const p256Iv = randomBytes(IV_LENGTH)
  const mlKemIv = randomBytes(IV_LENGTH)
  const additionalData = headerAad(identity)
  try {
    const [kekP256, kekMlKem] = await deriveKeks(secret, identity.salt)
    const p256Params: AesGcmParams = { name: 'AES-GCM', iv: p256Iv, additionalData }
    const mlKemParams: AesGcmParams = { name: 'AES-GCM', iv: mlKemIv, additionalData }
    const wrappedP256PrivateKey = new Uint8Array(
      await crypto.subtle.wrapKey('pkcs8', p256PrivateKey, kekP256, p256Params),
    )
    const wrappedMlKemSeed = new Uint8Array(
      await crypto.subtle.encrypt(mlKemParams, kekMlKem, mlKemSeed),
    )
    // Re-unwrap P-256 as non-extractable so the unlocked context never holds an extractable CryptoKey.
    const heldP256 = await unwrapP256PrivateKey(kekP256, p256Params, wrappedP256PrivateKey)
    return {
      header: { ...identity, p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed },
      privateKey: expandPrivateKey(heldP256, copyBytes(mlKemSeed), publicKey),
    }
  } catch (cause) {
    throw webCryptoError('Failed to wrap vault keys under passkey protection', cause)
  }
}

/** Unwraps both hybrid wrapping private halves from a protected header; throws `corrupted` on any mismatch. */
export async function unwrapWrappingKey(
  secret: CryptoKey,
  header: ProtectedHeader,
): Promise<WrappingPrivateKey> {
  const { salt, p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed } = header
  const additionalData = headerAad(header)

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
        { name: 'AES-GCM', iv: p256Iv, additionalData },
        wrappedP256PrivateKey,
      ),
    'header.wrappedP256PrivateKey does not decrypt',
  )
  const mlKemSeed = await openSealed(
    () =>
      crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: mlKemIv, additionalData },
        kekMlKem,
        wrappedMlKemSeed,
      ),
    'header.wrappedMlKemSeed does not decrypt',
  )
  return expandPrivateKey(p256PrivateKey, new Uint8Array(mlKemSeed), header.wrappingPublicKey)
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
export function headerAad({
  v,
  kind,
  wrappingPublicKey,
  credentialId,
  salt,
}: Pick<ProtectedHeader, 'v' | 'kind' | 'wrappingPublicKey' | 'credentialId' | 'salt'>): Bytes {
  return encode(
    DOMAIN_HEADER_AAD,
    v,
    wrappingPublicKey.p256,
    wrappingPublicKey.mlKem768,
    kind,
    credentialId,
    salt,
  )
}

function unlockUserId(): Bytes {
  const id = new Uint8Array(new ArrayBuffer(USER_MARK_LENGTH + USER_ID_RANDOM_LENGTH))
  id.set(sha256(PRF_INPUT).subarray(0, USER_MARK_LENGTH))
  id.set(randomBytes(USER_ID_RANDOM_LENGTH), USER_MARK_LENGTH)
  return id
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
