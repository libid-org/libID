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
import type { Lock } from '../lock.js'
import { isP256Spki, P256_SPKI_PREFIX, p256PointToSpki } from '../p256-spki.js'
import { corrupted, readMinBytes } from '../readers.js'
import { randomBytes } from '../seal.js'
import type { AddContext, AlsoUnlock, KeyType, NewKey, PresentedKey } from '../types.js'
import {
  creationOptions,
  isCredentialId,
  isRpId,
  isUserVerified,
  MAX_CREDENTIAL_ID_LENGTH,
  MIN_AUTHENTICATOR_DATA_LENGTH,
  matchesRpIdHash,
  noUserVerification,
  prompt,
  readCreatedCredential,
  readPrfExtension,
  secondPrompt,
  wipePrfResult,
} from '../webauthn.js'
import { parsePrehashed } from './prehashed.js'

// Storage format v1 passkey key constants.
const DOMAIN_VAULT_MARK = 'vault/v1/passkey-key'
const DOMAIN_UNLOCK_MARK = 'vault/v1/passkey-unlock'
const MARK_LENGTH = 16
/** Keeps two passkeys from replacing each other at the authenticator. */
const USER_ID_RANDOM_LENGTH = 8
const ADD_CHALLENGE_LENGTH = 32
/** What a passkey is called at its provider unless the app labels it. */
const DEFAULT_PASSKEY_NAME = 'Vault key'
/** What is left of the 64 bytes that WebAuthn §5.4.3 allows a user handle. */
export const MAX_APP_DATA_LENGTH = 64 - MARK_LENGTH - USER_ID_RANDOM_LENGTH
/** Starts the user handle of a passkey that a lock created. Any vault may add it as a key. */
export const UNLOCK_MARK = sha256(encode(DOMAIN_UNLOCK_MARK)).subarray(0, MARK_LENGTH)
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
  /**
   * The lock of the vault, to unlock with the same prompt. The passkey must be one of its unlock
   * methods. If either fails, there is no signature and the lock stays locked. An unlocked one
   * changes nothing.
   */
  readonly unlock?: Lock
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
  parseSignOptions(options, data) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      return parsePrehashed('passkey', options, data)
    }
    const { unlock, ...others } = options as PasskeySignOptions
    const parsed = parsePrehashed('passkey', others, data)
    return unlock === undefined ? parsed : { ...parsed, unlock }
  },

  async generate({ vault, label = DEFAULT_PASSKEY_NAME, appData, rpId, signal }) {
    const publicKey = creationOptions({
      rpId,
      userId: passkeyUserId(vaultMark(vault), appData),
      name: label,
    })
    const created = readCreatedCredential(
      await prompt((signal) => navigator.credentials.create({ publicKey, signal }), signal),
      rpId,
      'The new passkey',
    )
    const { credentialId } = created
    const spki = created.publicKey()
    if (!spki) {
      throw new VaultError('unavailable', 'The new passkey did not return a valid ES256 public key')
    }
    return newPasskeyKey(spki, { credentialId, rpId, appData })
  },

  async sign(data, load, options, { signal: closing, unlockWith }, ref) {
    // Always there, from `readRef()`.
    const { identity: credentialId, rpId } = ref!
    const challenge = options?.prehashed === true ? data : sha256(data)
    const ask = async (signal: AbortSignal, also?: AlsoUnlock): Promise<PasskeySignature> => {
      const answer = await prompt(
        (signal) =>
          navigator.credentials.get({
            publicKey: {
              rpId,
              challenge,
              allowCredentials: [{ type: 'public-key', id: credentialId }],
              userVerification: 'required',
              ...(also && {
                extensions: also.extension as unknown as AuthenticationExtensionsClientInputs,
              }),
            },
            signal,
          }),
        signal,
      )
      const prf: unknown =
        answer instanceof PublicKeyCredential ? readPrfExtension(answer)?.results?.first : undefined
      try {
        const assertion = readAssertion(answer)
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
        if (userHandle && !carries(userHandle, record.appData)) {
          throw corrupted(`key ${record.id} does not match the app data in its passkey`)
        }
        // Not that of the record, which may have been edited to fit a signature that repeats.
        // The app gets the bytes of the assertion, and may change or transfer them.
        const signed = signedBytes(assertion)
        const publicKeys = () => publicKeyCandidates(signed)
        await also?.unlock(prf, { credentialId, rpId, userHandle, publicKeys })
        return { authenticatorData, clientDataJSON, signature }
      } finally {
        wipePrfResult(prf)
      }
    }
    if (options?.unlock === undefined) return ask(closing)
    return unlockWith(options.unlock, credentialId, ask)
  },

  reseal: async () => undefined,

  add: presentPasskey,
}

/**
 * Has the user pick a passkey of `vault`, or one that a lock created, which `credentials.get()`
 * finds without knowing its id. With `addSeen` it has to be `seen`, if there is one, and what is
 * known of that may do without a prompt.
 */
async function presentPasskey(
  vault: string,
  { signal, seen, addSeen, learn, ...context }: AddContext,
): Promise<PresentedKey<PasskeyPart>> {
  const wanted = addSeen ? seen : undefined
  const rpId = wanted?.rpId ?? context.rpId
  let passkey = wanted
  if (!wanted?.userHandle || wanted.publicKeys().length !== 1) {
    // Only an authenticator that is not told which passkey is sure to return the user handle.
    const id = wanted?.userHandle && wanted.credentialId
    // Right after unlocking, the page may not have the focus back.
    const answer = await presentAssertion(rpId, id, signal, addSeen ? secondPrompt : prompt)
    const { credentialId } = answer
    if (wanted && !equalBytes(credentialId, wanted.credentialId)) {
      throw new VaultError('not-found', 'The presented passkey is not the one of the lock')
    }
    const isSeen = seen && equalBytes(seen.credentialId, credentialId)
    const publicKeys = narrow(
      publicKeyCandidates(signedBytes(answer)),
      isSeen ? seen.publicKeys() : [],
    )
    const userHandle = wanted?.userHandle ?? answer.userHandle
    passkey = { credentialId, rpId, userHandle, publicKeys: () => publicKeys }
    if (wanted) learn(passkey)
  }
  const { userHandle = new Uint8Array(), publicKeys } = passkey!
  const appData = appDataFor(vault, userHandle)
  // Copies, as the app gets to hold them.
  const credentialId = copyBytes(passkey!.credentialId)
  const candidates = publicKeys().map((key) => copyBytes(key))
  return {
    identity: credentialId,
    verifyStored: (record) =>
      candidates.some((key) => equalBytes(key, record.publicKey)) &&
      record.rpId === rpId &&
      carries(userHandle, record.appData),
    async complete() {
      let left = candidates
      if (left.length !== 1) {
        const second = await presentAssertion(rpId, credentialId, signal, secondPrompt)
        left = candidates.filter((key) => verifyAssertion(second, key))
      }
      const [publicKey, other] = left
      if (!publicKey || other) throw addFailed('its two assertions share no unique public key')
      const settled = [copyBytes(publicKey)]
      if (wanted) learn({ ...passkey!, publicKeys: () => settled })
      return newPasskeyKey(publicKey, { credentialId, rpId, appData })
    },
  }
}

/** Prompts for the passkey `credentialId`, or for any, to sign a random challenge. */
async function presentAssertion(
  rpId: string,
  credentialId: Bytes | undefined,
  signal: AbortSignal,
  ask: typeof prompt,
): Promise<Assertion> {
  const challenge = randomChallenge()
  const answer = await ask(
    (signal) =>
      navigator.credentials.get({
        publicKey: {
          rpId,
          challenge,
          ...(credentialId && {
            allowCredentials: [{ type: 'public-key' as const, id: credentialId }],
          }),
          userVerification: 'required',
        },
        signal,
      }),
    signal,
  )
  const assertion = readAssertion(answer)
  const expected = credentialId ?? assertion.credentialId
  const fault = checkAssertion(assertion, expected, challenge, rpId, 'The presented passkey')
  if (fault !== undefined) throw addFailed(fault)
  return assertion
}

/** What a passkey carries for the app, once it is seen to be one that `vault` may add. */
function appDataFor(vault: string, userHandle: Bytes): Bytes | undefined {
  const mark = userHandle.subarray(0, MARK_LENGTH)
  if (!equalBytes(mark, vaultMark(vault)) && !equalBytes(mark, UNLOCK_MARK)) {
    throw new VaultError('not-found', 'The presented passkey does not belong to this vault')
  }
  const appData = readAppData(userHandle)
  return appData.byteLength > 0 ? appData : undefined
}

/** A passkey as a key to store. Nothing in it is secret. */
function newPasskeyKey(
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

function addFailed(fault: string): VaultError {
  return new VaultError('unavailable', `Adding the presented passkey failed: ${fault}`)
}

function randomChallenge(): Bytes {
  return randomBytes(ADD_CHALLENGE_LENGTH)
}

/** User handle of a new passkey. It never changes, so a passkey of a vault stays in that vault. */
export function passkeyUserId(mark: Uint8Array, appData: Bytes = new Uint8Array()): Bytes {
  return concatBytes(mark, randomBytes(USER_ID_RANDOM_LENGTH), appData)
}

function readAppData(userHandle: Bytes): Bytes {
  return copyBytes(userHandle.subarray(MARK_LENGTH + USER_ID_RANDOM_LENGTH))
}

function carries(userHandle: Bytes, appData: Bytes = new Uint8Array()): boolean {
  return equalBytes(readAppData(userHandle), appData)
}

function vaultMark(vault: string): Uint8Array {
  return sha256(encode(DOMAIN_VAULT_MARK, vault)).subarray(0, MARK_LENGTH)
}

interface Assertion extends PasskeySignature {
  readonly credentialId: Bytes
  readonly userHandle: Bytes | undefined
}

export function readAssertion(credential: Credential | null): Assertion {
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  ) {
    throw new VaultError('unavailable', 'The browser returned no passkey assertion')
  }
  const { response } = credential
  const credentialId = new Uint8Array(credential.rawId)
  if (!isCredentialId(credentialId)) {
    throw new VaultError('unavailable', 'The authenticator returned an invalid credential id')
  }
  return {
    credentialId,
    userHandle: response.userHandle?.byteLength ? new Uint8Array(response.userHandle) : undefined,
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

export function signedBytes({
  authenticatorData,
  clientDataJSON,
  signature,
}: PasskeySignature): SignedAssertionData {
  const clientDataHash = sha256(clientDataJSON)
  const signed = new Uint8Array(
    new ArrayBuffer(authenticatorData.byteLength + clientDataHash.byteLength),
  )
  signed.set(authenticatorData)
  signed.set(clientDataHash, authenticatorData.byteLength)
  return { signed, signature: copyBytes(signature) }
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

/** The candidates in `keys` that another signature or the creation of the passkey left possible too. */
export function narrow(keys: readonly Bytes[], known: readonly Bytes[]): readonly Bytes[] {
  const both = keys.filter((key) => known.some((other) => equalBytes(key, other)))
  return both.length > 0 ? both : keys
}
