import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, copyBytes, encode, equalBytes, isUint8Array, toBase64Url } from '../bytes.js'
import { VaultError } from '../errors.js'
import { isP256Spki, P256_SPKI_PREFIX, p256PointToSpki } from '../p256-spki.js'
import { corrupted, readMinBytes } from '../readers.js'
import { randomBytes } from '../seal.js'
import type { KeyType, NewKeyRequest } from '../types.js'
import {
  creationOptions,
  ES256_ALG,
  extractCreatedCredential,
  isUserVerified,
  MAX_CREDENTIAL_ID_LENGTH,
  MIN_AUTHENTICATOR_DATA_LENGTH,
  matchesRpIdHash,
  noUserVerification,
  prompt,
  secondPrompt,
} from '../webauthn.js'
import { parsePrehashed } from './prehashed.js'

// Storage format v1 passkey key constants.
const DOMAIN_SCOPE_MARK = 'vault/v1/passkey-scope'
const SCOPE_MARK_LENGTH = 16
const USER_ID_RANDOM_LENGTH = 16
const ADD_CHALLENGE_LENGTH = 32
const DEFAULT_USER_NAME = 'Vault key'
// Authenticators may emit high-S ECDSA signatures; ES256 hashes the signed bytes with SHA-256.
const VERIFY_OPTIONS = { prehash: true, lowS: false, format: 'der' } as const

export interface PasskeyPart {
  readonly credentialId: Uint8Array<ArrayBuffer>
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
}

/**
 * Discoverable ES256 WebAuthn passkey whose private key never leaves its authenticator.
 * Both `generate` and `sign` require user verification (checked in `authenticatorData`) and
 * start the WebAuthn prompt synchronously before any await. `add` discovers a passkey on a
 * fresh device and recovers its exact P-256 SPKI public key from two assertions.
 */
export const passkey: PasskeyKeyType = {
  canAdd: true,
  fields: ['credentialId'],
  parse: (record) => {
    const credentialId = readMinBytes(record.credentialId, 'key.credentialId', 1)
    if (credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) {
      throw corrupted('key.credentialId')
    }
    return { credentialId }
  },
  isPublicKey: isP256Spki,
  identity: (record) => record.credentialId,
  identityFromRef: (fields) => readCredentialIdArgument(fields.credentialId),
  info: ({ credentialId }) => ({ credentialId }),
  parseSignOptions: (options, data) => parsePrehashed('passkey', options, data),

  async generate(request) {
    const publicKeyOptions = keyCreationOptions(request)
    const { credentialId, publicKey } = readCreatedPasskey(
      await prompt(
        (signal) => navigator.credentials.create({ publicKey: publicKeyOptions, signal }),
        request.signal,
      ),
    )
    return {
      publicKey,
      identity: credentialId,
      part: async () => ({ credentialId }),
      erase: () => {},
    }
  },

  async sign(data, load, options, closing, identity) {
    // Always there, from `identityFromRef()`.
    const credentialId = identity!
    const challenge = options?.prehashed === true ? data : sha256(data)
    const assertion = readAssertion(
      await prompt(
        (signal) =>
          navigator.credentials.get({
            publicKey: {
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
    const fault = checkAssertion(assertion, record.credentialId, challenge, `Key ${record.id}`)
    if (fault !== undefined) throw corrupted(`key ${record.id}: ${fault}`)
    if (!verifyAssertion(assertion, record.publicKey)) {
      throw corrupted(`key ${record.id} does not match its public key`)
    }
    const { authenticatorData, clientDataJSON, signature } = assertion
    return { authenticatorData, clientDataJSON, signature }
  },

  reseal: async () => undefined,

  async add(scope, closing) {
    const challenge = randomChallenge()
    const first = readAssertion(
      await prompt(
        (signal) =>
          navigator.credentials.get({
            publicKey: { challenge, userVerification: 'required' },
            signal,
          }),
        closing,
      ),
    )
    if (
      first.userHandle === undefined ||
      !equalBytes(first.userHandle.subarray(0, SCOPE_MARK_LENGTH), scopeMark(scope))
    ) {
      throw new VaultError('not-found', 'The presented passkey does not belong to this scope')
    }
    failAdd(checkAssertion(first, first.credentialId, challenge, 'The presented passkey'))
    const { credentialId } = first
    return {
      identity: credentialId,
      // Authenticate an already-stored record's publicKey against the live assertion we just received.
      verifyStored: (record) => verifyAssertion(first, record.publicKey),
      async complete() {
        const secondChallenge = randomChallenge()
        const allowCredentials = [{ type: 'public-key' as const, id: credentialId }]
        const answered = await secondPrompt(
          (signal) =>
            navigator.credentials.get({
              publicKey: {
                challenge: secondChallenge,
                allowCredentials,
                userVerification: 'required',
              },
              signal,
            }),
          closing,
        )
        const second = readAssertion(answered)
        failAdd(checkAssertion(second, credentialId, secondChallenge, 'The presented passkey'))
        const publicKey = sharedPublicKey(signedBytes(first), signedBytes(second))
        if (
          publicKey === undefined ||
          !verifyAssertion(first, publicKey) ||
          !verifyAssertion(second, publicKey)
        ) {
          throw addFailed('its two assertions share no unique public key')
        }
        return {
          publicKey,
          identity: credentialId,
          part: async () => ({ credentialId }),
          erase: () => {},
        }
      },
    }
  },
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

function keyCreationOptions({ scope, label }: NewKeyRequest): PublicKeyCredentialCreationOptions {
  return creationOptions(passkeyUserId(scope), label ?? DEFAULT_USER_NAME)
}

function passkeyUserId(scope: string): Bytes {
  const id = new Uint8Array(new ArrayBuffer(SCOPE_MARK_LENGTH + USER_ID_RANDOM_LENGTH))
  id.set(scopeMark(scope))
  id.set(randomBytes(USER_ID_RANDOM_LENGTH), SCOPE_MARK_LENGTH)
  return id
}

function scopeMark(scope: string): Uint8Array {
  return sha256(encode(DOMAIN_SCOPE_MARK, scope)).subarray(0, SCOPE_MARK_LENGTH)
}

function readCreatedPasskey(credential: Credential | null): {
  credentialId: Bytes
  publicKey: Bytes
} {
  const { credentialId, response } = extractCreatedCredential(credential, 'The new passkey')
  const spki = response.getPublicKey()
  const publicKey = spki === null ? undefined : new Uint8Array(spki)
  if (
    response.getPublicKeyAlgorithm() !== ES256_ALG ||
    publicKey === undefined ||
    !isP256Spki(publicKey)
  ) {
    throw new VaultError('unavailable', 'The new passkey did not return a valid ES256 public key')
  }
  return { credentialId, publicKey }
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
  if (!matchesRpIdHash(assertion.authenticatorData)) {
    return 'the assertion RP ID hash does not match this origin'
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

function readCredentialIdArgument(value: unknown): Bytes {
  if (!isUint8Array(value)) throw new TypeError('key.credentialId must be a Uint8Array')
  return copyBytes(value)
}
