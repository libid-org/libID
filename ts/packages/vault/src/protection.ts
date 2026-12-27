import { argon2idAsync } from '@noble/hashes/argon2.js'
import { type Bytes, copyBytes, encode, equalBytes, wipeBytes } from './bytes.js'
import { insteadOfCorrupted, VaultError, webCryptoError } from './errors.js'
import {
  passkeyUserId,
  publicKeyCandidates,
  readAssertion,
  signedBytes,
  UNLOCK_MARK,
} from './key-types/passkey.js'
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
  PasskeyIdentity,
  PasswordIdentity,
  PromptContext,
  ProtectedHeader,
  SeenPasskey,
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
const DOMAIN_KEK_P256 = 'vault/v1/unlock/p256'
const DOMAIN_KEK_MLKEM = 'vault/v1/unlock/mlkem'
const DOMAIN_HEADER_AAD = 'vault/v1/header'

export const PROTECTED_KIND = 'protected' satisfies ProtectedHeader['kind']
export const SALT_LENGTH = 32
export const LOCK_ID_LENGTH = 16
const PRF_OUTPUT_LENGTH = 32
const UNLOCK_CHALLENGE_LENGTH = 32

// RFC 9106 §4 asks for 64 MiB and 3 passes where memory is limited. One lane, because the hash runs
// on one thread here and more lanes would only help whoever guesses. Stored with each password, so
// new ones can use more.
const ARGON2_MEMORY_KIB = 64 * 1024
const ARGON2_PASSES = 3
export const HMAC_SHA256: HmacKeyGenParams = { name: 'HMAC', hash: 'SHA-256', length: 256 }

const KEK_P256_INFO = encode(DOMAIN_KEK_P256)
const KEK_MLKEM_INFO = encode(DOMAIN_KEK_MLKEM)

/** Has a passkey return its secret for the lock `lockId`. */
export function prfExtension(lockId: Bytes): PrfExtensionInput {
  return { prf: { eval: { first: encode(DOMAIN_UNLOCK, lockId) } } }
}

/** An unlock method with its secret, imported as a non-extractable HKDF key. */
export interface UnlockSecret<Identity extends UnlockIdentity = UnlockIdentity> {
  readonly identity: Identity
  readonly secret: CryptoKey
  readonly seen?: SeenPasskey
  /** Of a password: what `stretchPassword()` needs besides it, to be stored next to the header. */
  readonly passwordKey?: CryptoKey
}

/** Result of an unlock passkey assertion prompt. */
export interface PresentedUnlock {
  readonly seen: SeenPasskey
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
  lockId: Bytes,
  context: PromptContext,
): Promise<PresentedUnlock> {
  const { seen, result } = await assertUnlock(credentialIds, lockId, context)
  return { seen, secret: result === undefined ? undefined : await importPrfSecret(result) }
}

/** Has a passkey with PRF output `result` unlock, and wipes that. */
async function passkeySecret(
  seen: SeenPasskey,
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
      credentialId: seen.credentialId,
      rpId: seen.rpId,
      publicKeys: seen.publicKeys(),
    },
    secret: await importPrfSecret(result),
    seen,
  }
}

/**
 * Creates a new discoverable unlock passkey with PRF enabled, on this device or, with `external`,
 * on a phone or a security key.
 * Starts `credentials.create()` before its first await; verifies UV in attestation data;
 * runs a follow-up assertion if the authenticator reports `prf.enabled === true` without an inline result.
 * A passkey that turns out unusable is reported to its provider as unknown. `ask` is
 * `secondPrompt` when another passkey prompt came right before.
 */
export async function createUnlockPasskey(
  { external, label, appData }: UnlockRequest & { type: 'passkey' },
  lockId: Bytes,
  context: PromptContext,
  ask: typeof prompt = prompt,
): Promise<UnlockSecret<PasskeyIdentity>> {
  const { rpId, signal } = context
  const userHandle = passkeyUserId(UNLOCK_MARK, appData)
  const options = creationOptions({
    rpId,
    userId: userHandle,
    name: label ?? `Vault unlock (${new Date().toISOString().slice(0, 10)})`,
    extensions: prfExtension(lockId),
    authenticatorAttachment: external ? 'cross-platform' : 'platform',
  })
  const credential = await ask(
    (signal) => navigator.credentials.create({ publicKey: options, signal }),
    signal,
  )
  const prf = credential instanceof PublicKeyCredential ? readPrfExtension(credential) : undefined
  const result: unknown = prf?.results?.first
  // Read ahead of the checks, so that a passkey failing them can be forgotten.
  const created =
    credential instanceof PublicKeyCredential ? new Uint8Array(credential.rawId) : undefined
  try {
    const { credentialId, publicKey } = readCreatedCredential(
      credential,
      rpId,
      'The unlock passkey',
    )
    const known = publicKey()
    const seen = { credentialId, rpId, userHandle, publicKeys: () => (known ? [known] : []) }
    if (result === undefined && prf?.enabled === true) {
      const answer = await assertKnown(credentialId, lockId, context, secondPrompt)
      return await passkeySecret(known ? seen : { ...answer.seen, userHandle }, answer.result)
    }
    return await passkeySecret(seen, result)
  } catch (error) {
    wipePrfResult(result)
    if (created) forgetCredential(rpId, created)
    throw error
  }
}

/**
 * Has the passkey `credentialId`, or else one the user picks, unlock the lock `lockId`. Starts its
 * prompt before any await.
 */
export async function unlockWithPasskey(
  credentialId: Bytes | undefined,
  lockId: Bytes,
  context: PromptContext,
  ask: typeof prompt,
): Promise<UnlockSecret<PasskeyIdentity>> {
  const { seen, result } = await (credentialId
    ? assertKnown(credentialId, lockId, context, ask)
    : assertUnlock([], lockId, context, ask))
  return passkeySecret(seen, result)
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
  }
  return { identity, secret: await stretchPassword(password, identity, key), passwordKey: key }
}

/**
 * Turns `password` into the secret of `identity`: Argon2id, then HMAC under `key`. The browser holds
 * that and does not export it, so that a script which copies the database out of the browser cannot
 * guess the password elsewhere.
 */
export async function stretchPassword(
  password: Bytes,
  { salt, memory, passes }: PasswordIdentity,
  key: CryptoKey,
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
  lockId: Bytes,
  { rpId, signal }: PromptContext,
  ask: typeof prompt = prompt,
): Promise<{ seen: SeenPasskey; result: unknown }> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    rpId,
    challenge: randomBytes(UNLOCK_CHALLENGE_LENGTH),
    // Without any, the user picks one.
    allowCredentials: credentialIds.map((id) => ({ type: 'public-key', id })),
    userVerification: 'required',
    extensions: prfExtension(lockId) as unknown as AuthenticationExtensionsClientInputs,
  }
  const credential = await ask((signal) => navigator.credentials.get({ publicKey, signal }), signal)
  const result: unknown =
    credential instanceof PublicKeyCredential
      ? readPrfExtension(credential)?.results?.first
      : undefined
  try {
    const assertion = readAssertion(credential)
    const { credentialId, userHandle, authenticatorData } = assertion
    if (!isUserVerified(authenticatorData)) throw noUserVerification('The unlock passkey')
    if (!matchesRpIdHash(authenticatorData, rpId)) {
      throw new VaultError('unavailable', `The unlock passkey RP ID hash does not match ${rpId}`)
    }
    const publicKeys = () => publicKeyCandidates(signedBytes(assertion))
    return { seen: { credentialId, rpId, userHandle, publicKeys }, result }
  } catch (error) {
    wipePrfResult(result)
    throw error
  }
}

/** Has the passkey `credentialId`, and no other, answer. */
async function assertKnown(
  credentialId: Bytes,
  lockId: Bytes,
  context: PromptContext,
  ask: typeof prompt,
): Promise<{ seen: SeenPasskey; result: unknown }> {
  const answer = await assertUnlock([credentialId], lockId, context, ask)
  if (!equalBytes(answer.seen.credentialId, credentialId)) {
    wipePrfResult(answer.result)
    throw new VaultError('unavailable', 'The prompt was answered by another passkey')
  }
  return answer
}

/**
 * Header of a newly protected lock with one unlock method, and the non-extractable private key it
 * opens.
 */
export async function createProtectedHeader(
  unlock: UnlockSecret,
  id: Bytes,
  { publicKey, p256PrivateKey, mlKemSeed }: GeneratedWrappingKeyPair,
): Promise<{ header: ProtectedHeader; privateKey: WrappingPrivateKey }> {
  const lock = { id, wrappingPublicKey: publicKey }
  const method = await wrapPrivateKey(lock, unlock, { p256PrivateKey, mlKemSeed })
  return {
    header: { v: HEADER_VERSION, kind: PROTECTED_KIND, ...lock, methods: [method] },
    // Unwrapped again, so that the unlocked context never holds an extractable CryptoKey.
    privateKey: await unwrapWrappingKey(unlock.secret, lock, method),
  }
}

/** Unwraps both hybrid private halves from an unlock method. */
export async function unwrapWrappingKey(
  secret: CryptoKey,
  lock: LockIdentity,
  method: StoredUnlockMethod,
): Promise<WrappingPrivateKey> {
  const { p256PrivateKey, mlKemSeed } = await openPrivateKey(secret, lock, method, false)
  return expandPrivateKey(p256PrivateKey, mlKemSeed, lock.wrappingPublicKey)
}

/** Has `added` open the same private key as `method`, which `secret` opens. */
export async function rewrapPrivateKey(
  secret: CryptoKey,
  lock: LockIdentity,
  method: StoredUnlockMethod,
  added: UnlockSecret,
): Promise<StoredUnlockMethod> {
  const halves = await openPrivateKey(secret, lock, method, true)
  try {
    return await wrapPrivateKey(lock, added, halves)
  } finally {
    wipeBytes(halves.mlKemSeed)
  }
}

type LockIdentity = Pick<ProtectedHeader, 'id' | 'wrappingPublicKey'>
type PrivateHalves = Pick<GeneratedWrappingKeyPair, 'p256PrivateKey' | 'mlKemSeed'>

async function wrapPrivateKey(
  lock: LockIdentity,
  { identity, secret }: UnlockSecret,
  { p256PrivateKey, mlKemSeed }: PrivateHalves,
): Promise<StoredUnlockMethod> {
  const p256Iv = randomBytes(IV_LENGTH)
  const mlKemIv = randomBytes(IV_LENGTH)
  const additionalData = methodAad(lock, identity)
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
    throw webCryptoError('Failed to wrap the private keys of the lock for an unlock method', cause)
  }
}

/** Caller wipes `mlKemSeed`. Throws `wrong-password`, or `method-failed` on any other mismatch. */
async function openPrivateKey(
  secret: CryptoKey,
  lock: LockIdentity,
  method: StoredUnlockMethod,
  extractable: boolean,
): Promise<PrivateHalves> {
  const { type, salt, p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed } = method
  const additionalData = methodAad(lock, method)

  let kekP256: CryptoKey
  let kekMlKem: CryptoKey
  try {
    ;[kekP256, kekMlKem] = await deriveKeks(secret, salt)
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to derive unlock keys', cause)
  }

  const failed = `The ${type} no longer opens the lock, though another method may`
  // Storage edited to look like this cannot be told from a mistyped password.
  const [code, message] =
    type === 'password'
      ? (['wrong-password', 'The password does not open the lock'] as const)
      : (['method-failed', failed] as const)
  const p256PrivateKey = await insteadOfCorrupted(code, message, () =>
    openSealed(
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
    ),
  )
  const mlKemSeed = await insteadOfCorrupted('method-failed', failed, () =>
    openSealed(
      () =>
        crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: mlKemIv, additionalData },
          kekMlKem,
          wrappedMlKemSeed,
        ),
      'wrappedMlKemSeed does not decrypt',
    ),
  )
  return { p256PrivateKey, mlKemSeed: new Uint8Array(mlKemSeed) }
}

/** AAD binding an unlock method to the lock it opens and to every field that is not ciphertext. */
export function methodAad(
  { id, wrappingPublicKey }: LockIdentity,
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
      ? [identity.credentialId, identity.rpId, ...identity.publicKeys]
      : [identity.memory, identity.passes]),
  )
}

/** Validates that a WebAuthn PRF output is a 32-byte ArrayBuffer/view, imports as HKDF key, and wipes it. */
export async function importPrfSecret(result: unknown): Promise<CryptoKey> {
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
