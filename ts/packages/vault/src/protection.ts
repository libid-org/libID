import { argon2idAsync } from '@noble/hashes/argon2.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, concatBytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { VaultError, webCryptoError } from './errors.js'
import { DEFAULT_PASSKEY_NAME, newPasskeyKey, passkeyUserId } from './key-types/passkey.js'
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
import type {
  NewKey,
  PasskeyIdentity,
  PasswordIdentity,
  PromptContext,
  ProtectedHeader,
  StoredUnlockMethod,
  UnlockIdentity,
} from './types.js'
import type { UnlockRequest } from './unlock-method.js'
import { HEADER_VERSION, UNLOCK_METHOD_VERSION } from './versions.js'
import {
  creationOptions,
  forgetCredential,
  hasWebAuthn,
  isUserVerified,
  matchesRpIdHash,
  noUserVerification,
  type PrfExtensionInput,
  prompt,
  readCreatedCredential,
  readPrfExtension,
  secondPrompt,
  wipePrfResult,
} from './webauthn.js'

// Storage format v1 protection constants.
const DOMAIN_UNLOCK = 'vault/v1/unlock'
const DOMAIN_UNLOCK_MARK = 'vault/v1/passkey-unlock'
const DOMAIN_KEK_P256 = 'vault/v1/unlock/p256'
const DOMAIN_KEK_MLKEM = 'vault/v1/unlock/mlkem'
const DOMAIN_HEADER_AAD = 'vault/v1/header'

export const PROTECTED_KIND = 'protected' satisfies ProtectedHeader['kind']
export const SALT_LENGTH = 32
export const VAULT_ID_LENGTH = 16
const PRF_OUTPUT_LENGTH = 32
const USER_MARK_LENGTH = 16
const USER_ID_RANDOM_LENGTH = 16
const UNLOCK_CHALLENGE_LENGTH = 32

// RFC 9106 §4 asks for 64 MiB and 3 passes where memory is limited. One lane, because the hash runs
// on one thread here and more lanes would only help whoever guesses. Stored with each password, so
// new ones can use more.
const ARGON2_MEMORY_KIB = 64 * 1024
const ARGON2_PASSES = 3
export const HMAC_SHA256: HmacKeyGenParams = { name: 'HMAC', hash: 'SHA-256', length: 256 }

/** Starts the user handle of a passkey that only unlocks. Others start with the mark of their vault. */
const UNLOCK_MARK = sha256(encode(DOMAIN_UNLOCK_MARK)).subarray(0, USER_MARK_LENGTH)
const KEK_P256_INFO = encode(DOMAIN_KEK_P256)
const KEK_MLKEM_INFO = encode(DOMAIN_KEK_MLKEM)

/** Has a passkey return its secret for the vault `vaultId`. */
export function prfExtension(vaultId: Bytes): PrfExtensionInput {
  return { prf: { eval: { first: encode(DOMAIN_UNLOCK, vaultId) } } }
}

/** An unlock method with its secret, imported as a non-extractable HKDF key. */
export interface UnlockSecret<Identity extends UnlockIdentity = UnlockIdentity> {
  readonly identity: Identity
  readonly secret: CryptoKey
}

/** A new unlock method, and the key to store with it if its passkey is one too. */
export interface NewUnlockMethod extends UnlockSecret {
  readonly key?: NewKey
}

/** Result of an unlock passkey assertion prompt. */
export interface PresentedUnlock {
  readonly credentialId: Bytes
  /** The passkey says about itself that it is no key, so it is of no use without the vault. */
  readonly unlockOnly: boolean
  readonly secret: CryptoKey | undefined
}

/**
 * Whether to propose a passkey kept by this device, without prompting. `true` still leaves the user
 * free to decline, and `protect()` to find out about PRF.
 */
export async function hasDevicePasskey(): Promise<boolean> {
  if (!hasWebAuthn()) return false
  const api = PublicKeyCredential as unknown as {
    getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>
    isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>
  }
  try {
    // Not its `passkeyPlatformAuthenticator`, which is also true with only a phone, and which
    // password managers do not override.
    if ((await api.getClientCapabilities?.())?.['extension:prf'] === false) return false
  } catch {
    // The next question decides.
  }
  try {
    return (await api.isUserVerifyingPlatformAuthenticatorAvailable?.()) === true
  } catch {
    return false
  }
}

/**
 * Prompts for one of the unlock passkeys `credentialIds` with user verification and PRF evaluation.
 * Starts the WebAuthn call before its first await so user gesture activation is preserved.
 */
export async function presentUnlockPasskey(
  credentialIds: readonly Bytes[],
  vaultId: Bytes,
  context: PromptContext,
): Promise<PresentedUnlock> {
  const { credentialId, userHandle, result } = await assertUnlock(credentialIds, vaultId, context)
  const secret = result === undefined ? undefined : await importPrfSecret(result)
  const unlockOnly = equalBytes(userHandle.subarray(0, USER_MARK_LENGTH), UNLOCK_MARK)
  return { credentialId, unlockOnly, secret }
}

/** Has a passkey with PRF output `result` unlock, and wipes that. */
export async function passkeySecret(
  credentialId: Bytes,
  rpId: string,
  result: unknown,
): Promise<UnlockSecret<PasskeyIdentity>> {
  if (result === undefined) {
    throw new VaultError('unsupported', 'The authenticator returned no PRF result')
  }
  return {
    identity: {
      v: UNLOCK_METHOD_VERSION,
      type: 'passkey',
      salt: randomBytes(SALT_LENGTH),
      // Copied, as the app gets these bytes too if the passkey is a key.
      credentialId: copyBytes(credentialId),
      rpId,
    },
    secret: await importPrfSecret(result),
  }
}

/**
 * Creates a new discoverable unlock passkey with PRF enabled, on this device or, with `external`,
 * on a phone or a security key. With `key` it is a signing key of the vault too.
 * Starts `credentials.create()` before its first await; verifies UV in attestation data;
 * runs a follow-up assertion if the authenticator reports `prf.enabled === true` without an inline result.
 * A passkey that turns out unusable is reported to its provider as unknown. `ask` is
 * `secondPrompt` when another passkey prompt came right before.
 */
export async function createUnlockPasskey(
  { external, key }: UnlockRequest & { type: 'passkey' },
  vaultId: Bytes,
  context: PromptContext,
  ask: typeof prompt = prompt,
): Promise<NewUnlockMethod> {
  const { vaultName, rpId, signal } = context
  const publicKey = creationOptions({
    rpId,
    userId: key
      ? passkeyUserId(vaultName, key.appData)
      : concatBytes(UNLOCK_MARK, randomBytes(USER_ID_RANDOM_LENGTH)),
    name: key
      ? (key.label ?? DEFAULT_PASSKEY_NAME)
      : `Vault unlock (${new Date().toISOString().slice(0, 10)})`,
    extensions: prfExtension(vaultId),
    authenticatorAttachment: external ? 'cross-platform' : 'platform',
  })
  const credential = await ask(
    (signal) => navigator.credentials.create({ publicKey, signal }),
    signal,
  )
  const prf = credential instanceof PublicKeyCredential ? readPrfExtension(credential) : undefined
  let result: unknown = prf?.results?.first
  // Read ahead of the checks, so that a passkey failing them can be forgotten.
  const created =
    credential instanceof PublicKeyCredential ? new Uint8Array(credential.rawId) : undefined
  try {
    const { credentialId, publicKey } = readCreatedCredential(
      credential,
      rpId,
      'The unlock passkey',
    )
    const newKey = key && newPasskeyKey(publicKey(), { credentialId, rpId, appData: key.appData })
    if (result === undefined && prf?.enabled === true) {
      const second = await assertUnlock([credentialId], vaultId, context, secondPrompt)
      result = second.result
      if (!equalBytes(second.credentialId, credentialId)) {
        throw new VaultError('unavailable', 'The second prompt was answered by another passkey')
      }
    }
    return { ...(await passkeySecret(credentialId, rpId, result)), ...(newKey && { key: newKey }) }
  } catch (error) {
    wipePrfResult(result)
    if (created) forgetCredential(rpId, created)
    throw error
  }
}

/** Sets up `password` as a new unlock method. */
export async function createUnlockPassword(
  password: Bytes,
): Promise<UnlockSecret<PasswordIdentity>> {
  let key: CryptoKey
  try {
    key = await crypto.subtle.generateKey(HMAC_SHA256, false, ['sign'])
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to generate the key next to a password', cause)
  }
  const identity: PasswordIdentity = {
    v: UNLOCK_METHOD_VERSION,
    type: 'password',
    salt: randomBytes(SALT_LENGTH),
    memory: ARGON2_MEMORY_KIB,
    passes: ARGON2_PASSES,
    key,
  }
  return { identity, secret: await stretchPassword(password, identity) }
}

/** Turns `password` into the secret of `identity`: Argon2id, then HMAC under the browser-held key. */
export async function stretchPassword(
  password: Bytes,
  { salt, memory, passes, key }: PasswordIdentity,
): Promise<CryptoKey> {
  let stretched: Uint8Array | undefined
  let bound: Bytes | undefined
  try {
    stretched = await argon2idAsync(password, salt, { m: memory, t: passes, p: 1, dkLen: 32 })
    bound = new Uint8Array(await crypto.subtle.sign('HMAC', key, stretched as Bytes))
    return await crypto.subtle.importKey('raw', bound, 'HKDF', false, ['deriveKey'])
  } catch (cause) {
    throw webCryptoError('The browser failed to process the password', cause)
  } finally {
    if (stretched) wipeBytes(stretched)
    if (bound) wipeBytes(bound)
  }
}

async function assertUnlock(
  credentialIds: readonly Bytes[],
  vaultId: Bytes,
  { rpId, signal }: PromptContext,
  ask: typeof prompt = prompt,
): Promise<{ credentialId: Bytes; userHandle: Bytes; result: unknown }> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    rpId,
    challenge: randomBytes(UNLOCK_CHALLENGE_LENGTH),
    allowCredentials: credentialIds.map((id) => ({ type: 'public-key', id })),
    userVerification: 'required',
    extensions: prfExtension(vaultId) as unknown as AuthenticationExtensionsClientInputs,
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
  if (!matchesRpIdHash(authData, rpId)) {
    wipePrfResult(result)
    throw new VaultError('unavailable', `The unlock passkey RP ID hash does not match ${rpId}`)
  }
  // An authenticator may leave out the user handle of a passkey it was asked for by id.
  const userHandle = new Uint8Array(credential.response.userHandle ?? new ArrayBuffer(0))
  return { credentialId: new Uint8Array(credential.rawId), userHandle, result }
}

/**
 * Header of a newly protected vault with one unlock method, and the non-extractable private key it
 * opens.
 */
export async function createProtectedHeader(
  unlock: UnlockSecret,
  id: Bytes,
  { publicKey, p256PrivateKey, mlKemSeed }: GeneratedWrappingKeyPair,
): Promise<{ header: ProtectedHeader; privateKey: WrappingPrivateKey }> {
  const vault = { id, wrappingPublicKey: publicKey }
  const method = await wrapPrivateKey(vault, unlock, { p256PrivateKey, mlKemSeed })
  return {
    header: { v: HEADER_VERSION, kind: PROTECTED_KIND, ...vault, methods: [method] },
    // Unwrapped again, so that the unlocked context never holds an extractable CryptoKey.
    privateKey: await unwrapWrappingKey(unlock.secret, vault, method),
  }
}

/** Unwraps both hybrid private halves from an unlock method. */
export async function unwrapWrappingKey(
  secret: CryptoKey,
  vault: VaultIdentity,
  method: StoredUnlockMethod,
): Promise<WrappingPrivateKey> {
  const { p256PrivateKey, mlKemSeed } = await openPrivateKey(secret, vault, method, false)
  return expandPrivateKey(p256PrivateKey, mlKemSeed, vault.wrappingPublicKey)
}

/** Has `added` open the same private key as `method`, which `secret` opens. */
export async function rewrapPrivateKey(
  secret: CryptoKey,
  vault: VaultIdentity,
  method: StoredUnlockMethod,
  added: UnlockSecret,
): Promise<StoredUnlockMethod> {
  const halves = await openPrivateKey(secret, vault, method, true)
  try {
    return await wrapPrivateKey(vault, added, halves)
  } finally {
    wipeBytes(halves.mlKemSeed)
  }
}

type VaultIdentity = Pick<ProtectedHeader, 'id' | 'wrappingPublicKey'>
type PrivateHalves = Pick<GeneratedWrappingKeyPair, 'p256PrivateKey' | 'mlKemSeed'>

async function wrapPrivateKey(
  vault: VaultIdentity,
  { identity, secret }: UnlockSecret,
  { p256PrivateKey, mlKemSeed }: PrivateHalves,
): Promise<StoredUnlockMethod> {
  const p256Iv = randomBytes(IV_LENGTH)
  const mlKemIv = randomBytes(IV_LENGTH)
  const additionalData = methodAad(vault, identity)
  try {
    const [kekP256, kekMlKem] = await deriveKeks(secret, identity.salt)
    const wrappedP256PrivateKey = await crypto.subtle.wrapKey('pkcs8', p256PrivateKey, kekP256, {
      name: 'AES-GCM',
      iv: p256Iv,
      additionalData,
    } as AesGcmParams)
    const wrappedMlKemSeed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: mlKemIv, additionalData },
      kekMlKem,
      mlKemSeed,
    )
    return {
      ...identity,
      p256Iv,
      wrappedP256PrivateKey: new Uint8Array(wrappedP256PrivateKey),
      mlKemIv,
      wrappedMlKemSeed: new Uint8Array(wrappedMlKemSeed),
    }
  } catch (cause) {
    throw webCryptoError('Failed to wrap the vault keys for an unlock method', cause)
  }
}

/** Caller wipes `mlKemSeed`. Throws `wrong-password`, or `corrupted` on any other mismatch. */
async function openPrivateKey(
  secret: CryptoKey,
  vault: VaultIdentity,
  method: StoredUnlockMethod,
  extractable: boolean,
): Promise<PrivateHalves> {
  const { type, salt, p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed } = method
  const additionalData = methodAad(vault, method)

  let kekP256: CryptoKey
  let kekMlKem: CryptoKey
  try {
    ;[kekP256, kekMlKem] = await deriveKeks(secret, salt)
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to derive unlock keys', cause)
  }

  const p256PrivateKey = await openSealed(
    () =>
      crypto.subtle.unwrapKey(
        'pkcs8',
        wrappedP256PrivateKey,
        kekP256,
        { name: 'AES-GCM', iv: p256Iv, additionalData } as AesGcmParams,
        P256_ECDH,
        extractable,
        ['deriveKey'],
      ),
    'wrappedP256PrivateKey does not decrypt',
  ).catch((error: unknown) => {
    // Storage edited to look like this cannot be told from a mistyped password.
    if (type === 'password' && error instanceof VaultError && error.code === 'corrupted') {
      throw new VaultError('wrong-password', 'The password does not unlock the vault', {
        cause: error,
      })
    }
    throw error
  })
  const mlKemSeed = await openSealed(
    () =>
      crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: mlKemIv, additionalData },
        kekMlKem,
        wrappedMlKemSeed,
      ),
    'wrappedMlKemSeed does not decrypt',
  )
  return { p256PrivateKey, mlKemSeed: new Uint8Array(mlKemSeed) }
}

/** AAD binding an unlock method to the vault it opens and to every field that is not ciphertext. */
export function methodAad(
  { id, wrappingPublicKey }: VaultIdentity,
  identity: UnlockIdentity,
): Bytes {
  return encode(
    DOMAIN_HEADER_AAD,
    identity.v,
    id,
    wrappingPublicKey.p256,
    wrappingPublicKey.mlKem768,
    identity.type,
    identity.salt,
    ...(identity.type === 'passkey'
      ? [identity.credentialId, identity.rpId]
      : [identity.memory, identity.passes]),
  )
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
