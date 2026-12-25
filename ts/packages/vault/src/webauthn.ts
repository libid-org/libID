import { sha256 } from '@noble/hashes/sha2.js'
import { type Bytes, concatBytes, equalBytes, fromHex, toBase64Url, wipeBytes } from './bytes.js'
import { VaultError } from './errors.js'
import { isP256Spki, p256PointToSpki } from './p256-spki.js'

const ES256_ALG = -7
/** Maximum WebAuthn credential ID length in bytes (WebAuthn §5.8.3 / Credential ID). */
export const MAX_CREDENTIAL_ID_LENGTH = 1023
const CREATE_CHALLENGE_LENGTH = 32
const RP_NAME = 'Vault'
// authenticatorData: 32B rpIdHash || 1B flags || 4B signCount (WebAuthn §6.1, minimum 37 bytes).
export const MIN_AUTHENTICATOR_DATA_LENGTH = 37
const RP_ID_HASH_LENGTH = 32
const FLAGS_OFFSET = 32
const FLAG_UP_AND_UV = 0x05
const FLAG_AT = 0x40
const AAGUID_LENGTH = 16
const P256_COORDINATE_LENGTH = 32
// The CTAP2 canonical CBOR of an ES256 COSE_Key: { 1: 2, 3: -7, -1: 1, -2: x, -3: y }.
const COSE_ES256_TO_X = fromHex('a5010203262001215820')
const COSE_ES256_TO_Y = fromHex('225820')
// Safari 27.2 returns focus to the page ~575ms after a security-key prompt before allowing a chained prompt.
const FOCUS_WAIT_MS = 2000
const utf8 = new TextEncoder()

/** Starts a WebAuthn ceremony prompt, which must be given `signal` so aborting it closes the prompt. */
export type StartPrompt = (signal: AbortSignal) => Promise<Credential | null>

/** Narrow internal shape for WebAuthn PRF extension outputs (compatible with TS 5 & TS 7 DOM libs). */
export interface PrfExtensionResult {
  readonly enabled?: boolean
  readonly results?: {
    readonly first?: unknown
  }
}

export interface PrfExtensionInput {
  readonly prf: {
    readonly eval?: {
      readonly first: Bytes
    }
  }
}

/** Reads the `prf` extension output from a PublicKeyCredential safely across DOM lib versions. */
export function readPrfExtension(credential: PublicKeyCredential): PrfExtensionResult | undefined {
  const results = credential.getClientExtensionResults() as { prf?: PrfExtensionResult }
  return results.prf
}

/**
 * Discoverable ES256 credential creation options requiring user verification. Always asks for PRF,
 * because some authenticators only enable it when a passkey is created: without `eval`, a passkey
 * can still become an unlock method later.
 */
export function creationOptions({
  rpId,
  userId,
  name,
  extensions = { prf: {} },
  authenticatorAttachment,
}: {
  readonly rpId: string
  readonly userId: Bytes
  readonly name: string
  readonly extensions?: PrfExtensionInput
  readonly authenticatorAttachment?: AuthenticatorAttachment
}): PublicKeyCredentialCreationOptions {
  return {
    rp: { id: rpId, name: RP_NAME },
    user: { id: userId, name, displayName: name },
    challenge: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(CREATE_CHALLENGE_LENGTH))),
    pubKeyCredParams: [{ type: 'public-key', alg: ES256_ALG }],
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
      ...(authenticatorAttachment !== undefined && { authenticatorAttachment }),
    },
    attestation: 'none',
    extensions: extensions as unknown as AuthenticationExtensionsClientInputs,
  }
}

/** Zeroes a PRF output that will not be used. */
export function wipePrfResult(result: unknown): void {
  if (ArrayBuffer.isView(result)) {
    wipeBytes(new Uint8Array(result.buffer, result.byteOffset, result.byteLength))
  } else if (result instanceof ArrayBuffer) {
    wipeBytes(new Uint8Array(result))
  }
}

export function hasWebAuthn(): boolean {
  return (
    typeof PublicKeyCredential === 'function' && globalThis.navigator?.credentials !== undefined
  )
}

/**
 * Starts a WebAuthn ceremony synchronously before its first await (preserving user gesture
 * activation) and classifies both synchronous and asynchronous browser DOMExceptions into VaultError.
 * Once `signal` aborts, rejects with its reason and drops any credential the prompt still returned.
 */
export async function prompt(start: StartPrompt, signal: AbortSignal): Promise<Credential | null> {
  if (!hasWebAuthn()) {
    throw new VaultError('unsupported', 'WebAuthn is not available in this environment')
  }
  let credential: Credential | null
  try {
    credential = await start(signal)
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof VaultError || cause instanceof TypeError) throw cause
    const name = cause instanceof DOMException ? cause.name : undefined
    if (name === 'NotAllowedError') {
      throw new VaultError('cancelled', `The passkey prompt ended with ${name}`, { cause })
    }
    if (name === 'NotSupportedError' || name === 'ConstraintError' || name === 'SecurityError') {
      throw new VaultError('unsupported', `The passkey prompt ended with ${name}`, { cause })
    }
    throw new VaultError('unavailable', 'The passkey prompt failed', { cause })
  }
  if (signal.aborted && credential instanceof PublicKeyCredential) {
    wipePrfResult(readPrfExtension(credential)?.results?.first)
  }
  signal.throwIfAborted()
  return credential
}

/**
 * Best-effort: tells the passkey provider that `credentialId` is of no use anymore, so it can
 * stop offering it. Browsers without the WebAuthn Signal API keep the passkey.
 */
export function forgetCredential(rpId: string, credentialId: Bytes): void {
  try {
    const api = PublicKeyCredential as unknown as {
      signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>
    }
    api
      .signalUnknownCredential?.({
        rpId,
        credentialId: toBase64Url(credentialId),
      })
      .catch(() => {})
  } catch {
    // Never fail the operation this cleans up after.
  }
}

/**
 * Starts a passkey prompt right after another one (`add`, two-step `protect`, `addUnlockMethod`).
 * Waits briefly for page focus on engines like Safari that reclaim focus asynchronously after a prompt.
 * Checks `signal` before and after the focus wait so a closed vault never starts a second prompt.
 */
export async function secondPrompt(
  start: StartPrompt,
  signal: AbortSignal,
): Promise<Credential | null> {
  signal.throwIfAborted()
  const hasDocument =
    typeof globalThis.document === 'object' &&
    globalThis.document !== null &&
    typeof globalThis.document.hasFocus === 'function'
  if (hasDocument && !globalThis.document.hasFocus()) {
    const focused = await focusWithin(FOCUS_WAIT_MS, signal)
    signal.throwIfAborted()
    if (!focused) throw noFocus()
  }
  try {
    return await prompt(start, signal)
  } catch (error) {
    if (
      error instanceof VaultError &&
      error.code === 'cancelled' &&
      hasDocument &&
      !globalThis.document.hasFocus()
    ) {
      throw noFocus(error.cause)
    }
    throw error
  }
}

function noFocus(cause?: unknown): VaultError {
  return new VaultError(
    'unavailable',
    'The second passkey prompt could not start because the page did not regain focus',
    { cause },
  )
}

/** Resolves to whether the page got focus, at once when `signal` aborts. */
function focusWithin(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (focused: boolean) => {
      clearTimeout(timer)
      globalThis.window.removeEventListener('focus', onFocus)
      signal.removeEventListener('abort', onAbort)
      resolve(focused)
    }
    const onFocus = () => settle(true)
    const onAbort = () => settle(false)
    const timer = setTimeout(() => settle(false), ms)
    globalThis.window.addEventListener('focus', onFocus)
    signal.addEventListener('abort', onAbort)
  })
}

/** Checks what `credentials.create()` returned. One that only unlocks needs no `publicKey()`. */
export function readCreatedCredential(
  credential: Credential | null,
  rpId: string,
  subject: string,
): {
  credentialId: Bytes
  /** Reads the P-256 SPKI. */
  publicKey: () => Bytes
} {
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAttestationResponse)
  ) {
    throw new VaultError('unavailable', 'The browser returned no passkey credential')
  }
  const { response } = credential
  const credentialId = new Uint8Array(credential.rawId)
  if (credentialId.byteLength < 1 || credentialId.byteLength > MAX_CREDENTIAL_ID_LENGTH) {
    throw new VaultError(
      'unavailable',
      `${subject}: authenticator returned an invalid credential id`,
    )
  }
  if (typeof response.getAuthenticatorData !== 'function') {
    throw noUserVerification(subject)
  }
  const authData = new Uint8Array(response.getAuthenticatorData())
  if (!isUserVerified(authData)) {
    throw noUserVerification(subject)
  }
  if (!matchesRpIdHash(authData, rpId)) {
    throw new VaultError(
      'unavailable',
      `${subject}: authenticator data RP ID hash does not match ${rpId}`,
    )
  }
  const publicKey = () => {
    const key = readAttestedKey(authData, credentialId)
    if (key) return key
    throw new VaultError('unavailable', `${subject} did not return a valid ES256 public key`)
  }
  return { credentialId, publicKey }
}

/**
 * Reads the public key of `credentialId` from the attested credential data (WebAuthn §6.5.1), as
 * Safari 27.2 may omit `getPublicKey()` with extensions. No CBOR parser is needed: CTAP2 allows
 * exactly one encoding of an ES256 key.
 */
function readAttestedKey(authData: Bytes, credentialId: Bytes): Bytes | undefined {
  if ((authData[FLAGS_OFFSET]! & FLAG_AT) === 0) return undefined
  const idStart = MIN_AUTHENTICATOR_DATA_LENGTH + AAGUID_LENGTH + 2
  const keyStart = idStart + credentialId.byteLength
  const idLength = (authData[idStart - 2]! << 8) | authData[idStart - 1]!
  const id = authData.subarray(idStart, keyStart)
  if (idLength !== credentialId.byteLength || !equalBytes(id, credentialId)) return undefined
  const xStart = keyStart + COSE_ES256_TO_X.byteLength
  const xEnd = xStart + P256_COORDINATE_LENGTH
  const yStart = xEnd + COSE_ES256_TO_Y.byteLength
  if (
    !equalBytes(authData.subarray(keyStart, xStart), COSE_ES256_TO_X) ||
    !equalBytes(authData.subarray(xEnd, yStart), COSE_ES256_TO_Y)
  ) {
    return undefined
  }
  const y = authData.subarray(yStart, yStart + P256_COORDINATE_LENGTH)
  const spki = p256PointToSpki(concatBytes(Uint8Array.of(4), authData.subarray(xStart, xEnd), y))
  return isP256Spki(spki) ? spki : undefined
}

export function isUserVerified(authenticatorData: Uint8Array): boolean {
  if (authenticatorData.byteLength < MIN_AUTHENTICATOR_DATA_LENGTH) return false
  const flags = authenticatorData[FLAGS_OFFSET]
  return flags !== undefined && (flags & FLAG_UP_AND_UV) === FLAG_UP_AND_UV
}

/**
 * Whether `value` can be a relying party ID: a domain name as `location.hostname` spells it, so in
 * lowercase ASCII, and not an origin. The browser checks the rest.
 */
export function isRpId(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,253}$/.test(value) && !/^\.|[A-Z/:]/.test(value)
}

/** Verifies WebAuthn §7.1 / §7.2 `rpIdHash === SHA-256(rpId)`. */
export function matchesRpIdHash(authenticatorData: Uint8Array, rpId: string): boolean {
  const expected = sha256(utf8.encode(rpId))
  return equalBytes(authenticatorData.subarray(0, RP_ID_HASH_LENGTH), expected)
}

export function noUserVerification(subject: string): VaultError {
  return new VaultError(
    'unsupported',
    `${subject}: authenticator did not perform user verification`,
  )
}
