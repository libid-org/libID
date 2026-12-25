import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  type Bytes,
  concatBytes,
  copyBytes,
  encode,
  equalBytes,
  isUint8Array,
  toBase64Url,
} from '../bytes.js'
import { VaultError } from '../errors.js'
import { isP256Spki, P256_SPKI_PREFIX, p256PointToSpki } from '../p256-spki.js'
import { corrupted, readMinBytes } from '../readers.js'
import { randomBytes } from '../seal.js'
import type { KeyType, NewKey, PresentedKey, PromptContext } from '../types.js'
import {
  creationOptions,
  isRpId,
  isUserVerified,
  MAX_CREDENTIAL_ID_LENGTH,
  MIN_AUTHENTICATOR_DATA_LENGTH,
  matchesRpIdHash,
  noUserVerification,
  type PrfExtensionInput,
  prompt,
  readCreatedCredential,
  readPrfExtension,
  secondPrompt,
  wipePrfResult,
} from '../webauthn.js'
import { parsePrehashed } from './prehashed.js'

// Storage format v1 passkey key constants.
const DOMAIN_SCOPE_MARK = 'vault/v1/passkey-scope'
const SCOPE_MARK_LENGTH = 16
/** Keeps two passkeys of a scope from replacing each other at the authenticator. */
const USER_ID_RANDOM_LENGTH = 8
const ADD_CHALLENGE_LENGTH = 32
/** What a passkey is called at its provider unless the app labels it. */
export const DEFAULT_PASSKEY_NAME = 'Vault key'
/** What is left of the 64 bytes that WebAuthn §5.4.3 allows a user handle. */
export const MAX_APP_DATA_LENGTH = 64 - SCOPE_MARK_LENGTH - USER_ID_RANDOM_LENGTH
// Authenticators may emit high-S ECDSA signatures; ES256 hashes the signed bytes with SHA-256.
const VERIFY_OPTIONS = { prehash: true, lowS: false, format: 'der' } as const

export interface PasskeyPart {
  readonly credentialId: Uint8Array<ArrayBuffer>
  /** Relying party ID it was created with. */
  readonly rpId: string
  /** What the app stored in the passkey when it was created. */
  readonly appData?: Uint8Array<ArrayBuffer>
}

/** Signing options for `passkey` keys. */
export interface PasskeySignOptions {
  /**
   * When `true`, `data` MUST be a caller-computed 32-byte digest and is the WebAuthn challenge as it
   * is, as ERC-7913 and other on-chain verifiers of a hash expect. Default `false`: the challenge is
   * `SHA-256(data)`.
   */
  readonly prehashed?: boolean
}

/** WebAuthn ES256 assertion returned by signing with a passkey key (`signature` is ASN.1 DER). */
export interface PasskeySignature {
  readonly authenticatorData: Uint8Array<ArrayBuffer>
  readonly clientDataJSON: Uint8Array<ArrayBuffer>
  readonly signature: Uint8Array<ArrayBuffer>
}

type PasskeyKeyType = KeyType<
  PasskeyPart,
  PasskeySignature,
  PasskeyPart,
  PasskeySignOptions | undefined
> & {
  readonly canAdd: true
  readonly takesAppData: true
}

/**
 * Discoverable ES256 WebAuthn passkey whose private key never leaves its authenticator.
 * Both `generate` and `sign` require user verification (checked in `authenticatorData`) and
 * start the WebAuthn prompt synchronously before any await. `add` discovers a passkey on a
 * fresh device and recovers its exact P-256 SPKI public key from two assertions.
 */
export const passkey: PasskeyKeyType = {
  canAdd: true,
  takesAppData: true,
  fields: ['credentialId', 'rpId', 'appData'],
  parse: (record) => {
    const credentialId = readMinBytes(record.credentialId, 'key.credentialId', 1)
    if (credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) {
      throw corrupted('key.credentialId')
    }
    const { rpId } = record
    if (!isRpId(rpId)) throw corrupted('key.rpId')
    if (!Object.hasOwn(record, 'appData')) return { credentialId, rpId }
    const appData = readMinBytes(record.appData, 'key.appData', 1)
    if (appData.byteLength > MAX_APP_DATA_LENGTH) throw corrupted('key.appData')
    return { credentialId, rpId, appData }
  },
  isPublicKey: isP256Spki,
  identity: (record) => record.credentialId,
  readRef({ credentialId, rpId }) {
    if (!isUint8Array(credentialId)) throw new TypeError('key.credentialId must be a Uint8Array')
    if (!isRpId(rpId)) throw new TypeError('key.rpId must be a domain name')
    return { identity: copyBytes(credentialId), rpId }
  },
  info: passkeyPart,
  parseSignOptions: (options, data) => parsePrehashed('passkey', options, data),

  async generate({ scope, label = DEFAULT_PASSKEY_NAME, appData, rpId, signal }) {
    const publicKey = creationOptions({
      rpId,
      userId: passkeyUserId(scope, appData),
      name: label,
    })
    const created = readCreatedCredential(
      await prompt((signal) => navigator.credentials.create({ publicKey, signal }), signal),
      rpId,
      'The new passkey',
    )
    const { credentialId } = created
    return newPasskeyKey(created.publicKey(), { credentialId, rpId, appData })
  },

  async sign(data, load, options, { signal: closing }, ref) {
    // Always there, from `readRef()`.
    const { identity: credentialId, rpId } = ref!
    const challenge = options?.prehashed === true ? data : sha256(data)
    const assertion = readAssertion(
      await prompt(
        (signal) =>
          navigator.credentials.get({
            publicKey: {
              rpId,
              challenge,
              allowCredentials: [{ type: 'public-key', id: credentialId }],
              userVerification: 'required',
            },
            signal,
          }),
        closing,
      ),
    )
    const { record } = await load()
    const fault = checkAssertion(
      assertion,
      record.credentialId,
      challenge,
      record.rpId,
      `Key ${record.id}`,
    )
    if (fault !== undefined) throw corrupted(`key ${record.id}: ${fault}`)
    if (!verifyAssertion(assertion, record.publicKey)) {
      throw corrupted(`key ${record.id} does not match its public key`)
    }
    const { authenticatorData, clientDataJSON, signature, userHandle } = assertion
    // An authenticator that was given the credential id may leave the user handle out.
    if (userHandle?.byteLength && !carries(userHandle, record.appData)) {
      throw corrupted(`key ${record.id} does not match the app data in its passkey`)
    }
    return { authenticatorData, clientDataJSON, signature }
  },

  reseal: async () => undefined,

  add: (scope, context) => presentPasskey(scope, context),
}

/**
 * Has the user pick a passkey of `scope`, which `credentials.get()` finds without knowing its id.
 * `prf` is the PRF output if `extensions` ask for it, for the caller to wipe. `ask` is
 * `secondPrompt` when another passkey prompt came right before.
 */
export async function presentPasskey(
  scope: string,
  { rpId, signal: closing }: PromptContext,
  extensions?: PrfExtensionInput,
  ask: typeof prompt = prompt,
): Promise<PresentedKey<PasskeyPart> & { readonly prf: unknown }> {
  const challenge = randomChallenge()
  const answer = await ask(
    (signal) =>
      navigator.credentials.get({
        publicKey: {
          rpId,
          challenge,
          userVerification: 'required',
          ...(extensions && {
            extensions: extensions as unknown as AuthenticationExtensionsClientInputs,
          }),
        },
        signal,
      }),
    closing,
  )
  const prf: unknown =
    answer instanceof PublicKeyCredential ? readPrfExtension(answer)?.results?.first : undefined
  let first: Assertion
  let userHandle: Bytes
  try {
    first = readAssertion(answer)
    userHandle = first.userHandle ?? new Uint8Array()
    if (!equalBytes(userHandle.subarray(0, SCOPE_MARK_LENGTH), scopeMark(scope))) {
      throw new VaultError('not-found', 'The presented passkey does not belong to this scope')
    }
    failAdd(checkAssertion(first, first.credentialId, challenge, rpId, 'The presented passkey'))
  } catch (error) {
    wipePrfResult(prf)
    throw error
  }
  const { credentialId } = first
  const carried = readAppData(userHandle)
  const appData = carried.byteLength > 0 ? carried : undefined
  return {
    prf,
    identity: credentialId,
    // Authenticate an already-stored record against the live assertion we just received.
    verifyStored: (record) =>
      verifyAssertion(first, record.publicKey) &&
      record.rpId === rpId &&
      carries(userHandle, record.appData),
    async complete() {
      const secondChallenge = randomChallenge()
      const allowCredentials = [{ type: 'public-key' as const, id: credentialId }]
      const answered = await secondPrompt(
        (signal) =>
          navigator.credentials.get({
            publicKey: {
              rpId,
              challenge: secondChallenge,
              allowCredentials,
              userVerification: 'required',
            },
            signal,
          }),
        closing,
      )
      const second = readAssertion(answered)
      failAdd(checkAssertion(second, credentialId, secondChallenge, rpId, 'The presented passkey'))
      const publicKey = sharedPublicKey(signedBytes(first), signedBytes(second))
      if (
        publicKey === undefined ||
        !verifyAssertion(first, publicKey) ||
        !verifyAssertion(second, publicKey)
      ) {
        throw addFailed('its two assertions share no unique public key')
      }
      return newPasskeyKey(publicKey, { credentialId, rpId, appData })
    },
  }
}

/** A passkey as a key to store. Nothing in it is secret. */
export function newPasskeyKey(
  publicKey: Bytes,
  passkey: Omit<PasskeyPart, 'appData'> & { readonly appData?: Bytes | undefined },
): NewKey<PasskeyPart> {
  return {
    publicKey,
    identity: passkey.credentialId,
    part: async () => passkeyPart(passkey),
    erase: () => {},
  }
}

function passkeyPart({
  credentialId,
  rpId,
  appData,
}: Omit<PasskeyPart, 'appData'> & { readonly appData?: Bytes | undefined }): PasskeyPart {
  return { credentialId, rpId, ...(appData && { appData }) }
}

function failAdd(fault: string | undefined): void {
  if (fault !== undefined) throw addFailed(fault)
}

function addFailed(fault: string): VaultError {
  return new VaultError('unavailable', `Adding the presented passkey failed: ${fault}`)
}

function randomChallenge(): Bytes {
  return randomBytes(ADD_CHALLENGE_LENGTH)
}

/** User handle of a passkey of `scope`. It never changes, so the passkey stays in that scope. */
export function passkeyUserId(scope: string, appData: Bytes = new Uint8Array()): Bytes {
  return concatBytes(scopeMark(scope), randomBytes(USER_ID_RANDOM_LENGTH), appData)
}

function readAppData(userHandle: Bytes): Bytes {
  return copyBytes(userHandle.subarray(SCOPE_MARK_LENGTH + USER_ID_RANDOM_LENGTH))
}

function carries(userHandle: Bytes, appData: Bytes = new Uint8Array()): boolean {
  return equalBytes(readAppData(userHandle), appData)
}

function scopeMark(scope: string): Uint8Array {
  return sha256(encode(DOMAIN_SCOPE_MARK, scope)).subarray(0, SCOPE_MARK_LENGTH)
}

interface Assertion extends PasskeySignature {
  readonly credentialId: Bytes
  readonly userHandle: Bytes | undefined
}

function readAssertion(credential: Credential | null): Assertion {
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  ) {
    throw new VaultError('unavailable', 'The browser returned no passkey assertion')
  }
  const { response } = credential
  const credentialId = new Uint8Array(credential.rawId)
  if (credentialId.byteLength < 1 || credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) {
    throw new VaultError('unavailable', 'The authenticator returned an invalid credential id')
  }
  return {
    credentialId,
    userHandle: response.userHandle === null ? undefined : new Uint8Array(response.userHandle),
    authenticatorData: new Uint8Array(response.authenticatorData),
    clientDataJSON: new Uint8Array(response.clientDataJSON),
    signature: new Uint8Array(response.signature),
  }
}

function checkAssertion(
  assertion: Assertion,
  credentialId: Bytes,
  challenge: Bytes,
  rpId: string,
  subject: string,
): string | undefined {
  if (!equalBytes(assertion.credentialId, credentialId)) {
    return 'the assertion is for another credential'
  }
  if (assertion.authenticatorData.byteLength < MIN_AUTHENTICATOR_DATA_LENGTH) {
    return 'the assertion authenticatorData is truncated'
  }
  if (!isUserVerified(assertion.authenticatorData)) {
    throw noUserVerification(subject)
  }
  if (!matchesRpIdHash(assertion.authenticatorData, rpId)) {
    return `the assertion RP ID hash does not match ${rpId}`
  }
  const clientData = parseClientData(assertion.clientDataJSON)
  if (clientData?.type !== 'webauthn.get' || clientData.challenge !== toBase64Url(challenge)) {
    return 'the assertion clientDataJSON does not match this challenge'
  }
  const currentOrigin =
    typeof globalThis.location === 'object' &&
    globalThis.location !== null &&
    typeof globalThis.location.origin === 'string'
      ? globalThis.location.origin
      : undefined
  if (
    currentOrigin !== undefined &&
    currentOrigin !== 'null' &&
    clientData.origin !== currentOrigin
  ) {
    return 'the assertion origin does not match this document'
  }
  return undefined
}

export interface SignedAssertionData {
  readonly signed: Bytes
  readonly signature: Bytes
}

function signedBytes({
  authenticatorData,
  clientDataJSON,
  signature,
}: Assertion): SignedAssertionData {
  const clientDataHash = sha256(clientDataJSON)
  const signed = new Uint8Array(
    new ArrayBuffer(authenticatorData.byteLength + clientDataHash.byteLength),
  )
  signed.set(authenticatorData)
  signed.set(clientDataHash, authenticatorData.byteLength)
  return { signed, signature }
}

function verifyAssertion(assertion: Assertion, publicKey: Bytes): boolean {
  const { signed, signature } = signedBytes(assertion)
  try {
    return p256.verify(
      signature,
      signed,
      publicKey.subarray(P256_SPKI_PREFIX.byteLength),
      VERIFY_OPTIONS,
    )
  } catch {
    return false
  }
}

function parseClientData(
  json: Bytes,
): { type?: unknown; challenge?: unknown; origin?: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(json))
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

/** Recovers the candidate P-256 SPKI public keys that verify `signature` over `signed`. */
export function publicKeyCandidates({ signed, signature }: SignedAssertionData): Bytes[] {
  const hash = sha256(signed)
  // Recovery bits 2 and 3 require r >= n (probability ~2^-128 on P-256).
  return [0, 1].flatMap((recovery) => {
    try {
      const parsed = p256.Signature.fromBytes(signature, 'der').addRecoveryBit(recovery)
      return [p256PointToSpki(parsed.recoverPublicKey(hash).toBytes(false))]
    } catch {
      return []
    }
  })
}

/** Returns the unique P-256 SPKI public key shared by two independent ES256 assertions, or `undefined`. */
export function sharedPublicKey(
  first: SignedAssertionData,
  second: SignedAssertionData,
): Bytes | undefined {
  const secondCandidates = publicKeyCandidates(second)
  const shared = publicKeyCandidates(first).filter((candidate) =>
    secondCandidates.some((other) => equalBytes(candidate, other)),
  )
  return shared.length === 1 ? shared[0] : undefined
}
