// The platform conformance table: one typed entry per catalog platform. Adding a platform to
// the catalog fails typecheck here until its entry exists; the conformance suites beside this
// file then run the catalog, OAuth return, validator and prover checks over every entry.

import { readFileSync } from 'node:fs'
import {
  MAX_FUTURE_ATTESTATION_SKEW_SECONDS_TELEGRAM,
  PROOF_LIFETIME_SECONDS_GITHUB,
  PROOF_LIFETIME_SECONDS_TELEGRAM,
  PROOF_LIFETIME_SECONDS_X,
} from '@libid/contracts/ceremony'
import type { OAuthReturn } from '../../ccdp/navigation.js'
import { LIBID_RS_ATTESTED_DATA } from '../../notary/fixtures/libid-rs.js'
import type { IdentityRequest } from '../../notary/oauth/identity.js'
import type { TokenRequest, TokenRequestInput } from '../../notary/oauth/token.js'
import { b64urlDecode, b64urlEncode } from '../../primitives.js'
import { provider as github } from '../github/1/provider.js'
import * as googleValidation from '../google/1/validation.js'
import type { PlatformId, ProofByPlatformVersion, platforms } from '../index.js'
import type { ReturnRules } from '../oauthReturn.js'
import type { ProverModule } from '../provers.js'
import * as telegramValidation from '../telegram/1/validation.js'
import type { Identity } from '../validation.js'
import { provider as x } from '../x/1/provider.js'

type Proof<P extends PlatformId> = ProofByPlatformVersion[P] extends { 1: infer T } ? T : never

type IdentityField = 'oauthClientId' | 'userId' | 'userName'

/** Bridge configuration; the catalog flag decides whether the public credential is required. */
type ClientConfig<P extends PlatformId> = { clientId: string } & ((typeof platforms)[P] extends {
  requiresClientCredential: true
}
  ? { clientCredential: string }
  : { clientCredential?: string })

/** One provider redirect per outcome, bound to the given OAuth state. */
export interface ReturnSamples {
  accepted: { oauthReturn: OAuthReturn; credential: string }
  denied: { oauthReturn: OAuthReturn }
  error: { oauthReturn: OAuthReturn; error: string }
}

type Claim<P extends PlatformId> = { identity: Identity<P>; proof: Proof<P> }

/** The values one authorization request carries; `codeChallenge` is null without PKCE. */
export interface AuthorizationRequestInput {
  clientId: string
  redirectUri: string
  state: string
  authorizationDigest: Uint8Array
  codeChallenge: string | null
}

interface Entry<P extends PlatformId> {
  config: ClientConfig<P>
  /** The authorization endpoint and query fields, in order, its spec table requires for `input`. */
  authorizationRequest: {
    url: string
    fields(input: AuthorizationRequestInput): [string, string][]
  }
  /** Expected return rules, independent of the platform definition. */
  returnRules: ReturnRules
  /** The identity the evidence names; `oauthClientId` is the configured client. */
  identity: Identity<P>
  /** The id node and handle node of `identity`, computed independently of the adapter. */
  nodes: { idNode: string; handleNode: string }
  /** Every identity field at its maximum accepted length. */
  longest: Identity<P>
  /** Platform-specific encodings each identity field rejects, beyond the shared cases. */
  rejectedIdentity: { [K in IdentityField]: readonly string[] }
  /** Client IDs admitted beyond the fixture's, such as form-reserved text a signed audience carries. */
  admittedClientIds: readonly string[]
  /** A structurally valid delivered proof, bound to `identity` and `digest`. */
  proof: Proof<P>
  /** The client authorization digest `proof` is bound to. */
  digest: Uint8Array
  /** Retention expiry the result adapter derives from `proof`, computed independently here. */
  expiresAt: number
  /** The platform version's own validators, which the catalog's result adapter composes. */
  validation: {
    validateIdentity(value: unknown): Identity<P>
    validateProof(value: unknown, identity: Identity<P>, authorizationDigest: Uint8Array): Proof<P>
  }
  /** Out-of-bound values each proof field rejects. */
  rejectedProof: { [K in keyof Proof<P>]-?: readonly unknown[] }
  /** Weighted operations the prover adds to the proof engine's own. */
  operations: readonly string[]
  /** Normative platform test IDs, as title tags, that each conformance section covers here. */
  specTests: { identity: string; returns: string; issuer: string; prover: string }
  returns(state: string): ReturnSamples
  /** The execution leaf, imported independently of the Prover's dispatch table. */
  prover(): Promise<ProverModule<P>>
}

/** Code-flow platforms proven by two notarized HTTP transcripts and, last, the bearer-link circuit. */
export interface NotarizedFixture<P extends PlatformId> extends Entry<P> {
  proverKind: 'notarized'
  proofLifetime: number
  /** A short-lived code needs the uplink for the token session first. */
  tokenSetupFirst: boolean
  prover(): Promise<
    ProverModule<P> & { requests: { token: TokenRequest; identity: IdentityRequest } }
  >
  /** The token endpoint and the form fields, in order, the platform must send for `input`. */
  tokenRequest: { url: string; form(input: TokenRequestInput): [string, string][] }
  /** The identity endpoint and the headers it pins beside Host, Authorization and Connection. */
  identityRequest: { url: string; headers: Record<string, string> }
  /** Normative test IDs the token and identity transcript sections tag for this platform. */
  transcriptTests: { token: string; identity: string }
  /** The platform's user-id and handle tags (REQ-PLAT-05C), spelled out from the specification. */
  tags: { userId: string; handle: string }
  evidence: {
    bearer: string
    /** Measured answer to a token request with an expired code. */
    expiredCodeAnswer: { statusLine: string; body: string }
    /** Token endpoint body carrying `bearer`. */
    tokenBody: string
    /** Identity endpoint body naming `identity`. */
    identityBody: string
    /** The exact anchors `identityBody` reveals around the committed values, in body order. */
    identityAnchors: readonly string[]
    /** The same identity with its members in another order, and the exact anchors it reveals. */
    reorderedIdentityBody: string
    reorderedIdentityAnchors: readonly string[]
    /** The same identity values outside the platform's response shape. */
    misshapenIdentityBody: string
  }
}

/** Implicit-flow platforms proven from a signed ID token and its published signing key. */
export interface OidcFixture<P extends PlatformId> extends Entry<P> {
  proverKind: 'oidc'
  evidence: {
    idToken: string
    jwk: Record<string, string>
    /** The digest the token nonce carries. */
    authorizationDigest: Uint8Array
    /** Verifier fields bb.js produced for exactly this token and key. */
    publicInputs: readonly string[]
    /** The circuit input that carries the authorization digest. */
    digestInput: string
    /** The published key with only the members the prover requires. */
    minimalJwk: Record<string, string>
    /** Bridge routes of a code flow: the code swap answers the ID token, and the key set is relayed. */
    bridge?: { tokenUrl: string; keysUrl: string }
  }
  /** Well-formed changes that bind the claim to another authorization, identity or signing key. */
  rejectedBinding: Record<string, (claim: Claim<P>) => Claim<P>>
  /** Token or published-key rewrites the prover rejects before proving; tags follow the name. */
  rejectedEvidence: Record<string, EvidenceChange>
  /**
   * The engine and the key fetch start before the token arrives from the Bridge, so a refused token
   * destroys the engine.
   */
  engineBeforeToken?: true
}

/** A rewrite of the signed token, the published signing key, or both, and the operation that rejects it. */
export interface EvidenceChange {
  idToken?: (idToken: string) => string
  jwk?: (jwk: Record<string, string>) => Record<string, string>
  /** The Bridge's answer to a code swap, in place of the ID token. */
  swap?: () => Response | Promise<Response>
  /** `token-swap` and `authorization` reject before any key fetch and engine unless `engineBeforeToken`. */
  rejectedAt: 'token-swap' | 'authorization' | 'signing-key-fetch' | 'circuit-inputs'
  /** The refusal's text, where the prover names its cause. */
  message?: string
}

export type PlatformFixture<P extends PlatformId> = NotarizedFixture<P> | OidcFixture<P>

const decoder = new TextDecoder()

const encoder = new TextEncoder()

/** Decode one JWT segment's JSON. */
export const jwtPart = (jwt: string, index: 0 | 1): Record<string, unknown> =>
  JSON.parse(decoder.decode(b64urlDecode(jwt.split('.')[index])!))

/** Re-encode a JWT with replaced segments; a string payload is used verbatim. Nothing is re-signed. */
export function jwtWith(
  jwt: string,
  change: {
    header?: Record<string, unknown>
    payload?: Record<string, unknown> | string
    signature?: Uint8Array
  },
): string {
  const [header, payload, signature] = jwt.split('.')
  const encode = (value: Record<string, unknown> | string) =>
    b64urlEncode(encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)))
  return [
    change.header ? encode(change.header) : header,
    change.payload ? encode(change.payload) : payload,
    change.signature ? b64urlEncode(change.signature) : signature,
  ].join('.')
}

/** An RS256 token, its signing JWK and the Authorization Digest its nonce carries. */
function oidcFixture(path: string) {
  const { idToken, jwk, authorizationDigest } = JSON.parse(
    readFileSync(new URL(path, import.meta.url), 'utf8'),
  ) as { idToken: string; jwk: Record<string, string>; authorizationDigest: string }
  return {
    idToken,
    jwk,
    authorizationDigest: Uint8Array.from(Buffer.from(authorizationDigest, 'hex')),
  }
}

/** RS256 needs only the key ID, type, exponent and modulus. */
const minimalJwk = ({ kid, kty, e, n }: Record<string, string>) => ({ kid, kty, e, n })

export const googleV1 = oidcFixture('../google/1/google-v1.fixture.json')

// Generated once by running googleV1 through the official libid-circuits
// v0.7.1 oidc_google ACIR and bb 6.0.0-rc.2, not by this adapter.
export const googlePublicInputs = [
  '0x00000000000000000000000000000000000000000000000000000000000000b3',
  '0x0000000000000000000000000000000000000000000000000000000000000018',
  '0x00000000000000000000000000000000000000000000000000000000000000fb',
  '0x0000000000000000000000000000000000000000000000000000000000000055',
  '0x000000000000000000000000000000000000000000000000000000000000009e',
  '0x0000000000000000000000000000000000000000000000000000000000000016',
  '0x00000000000000000000000000000000000000000000000000000000000000a1',
  '0x0000000000000000000000000000000000000000000000000000000000000079',
  '0x00000000000000000000000000000000000000000000000000000000000000b8',
  '0x0000000000000000000000000000000000000000000000000000000000000053',
  '0x00000000000000000000000000000000000000000000000000000000000000ed',
  '0x0000000000000000000000000000000000000000000000000000000000000028',
  '0x0000000000000000000000000000000000000000000000000000000000000053',
  '0x0000000000000000000000000000000000000000000000000000000000000057',
  '0x000000000000000000000000000000000000000000000000000000000000006c',
  '0x00000000000000000000000000000000000000000000000000000000000000da',
  '0x0000000000000000000000000000000000000000000000000000000000000016',
  '0x0000000000000000000000000000000000000000000000000000000000000003',
  '0x000000000000000000000000000000000000000000000000000000000000002d',
  '0x0000000000000000000000000000000000000000000000000000000000000093',
  '0x00000000000000000000000000000000000000000000000000000000000000b0',
  '0x0000000000000000000000000000000000000000000000000000000000000083',
  '0x000000000000000000000000000000000000000000000000000000000000009b',
  '0x00000000000000000000000000000000000000000000000000000000000000b8',
  '0x000000000000000000000000000000000000000000000000000000000000001a',
  '0x0000000000000000000000000000000000000000000000000000000000000055',
  '0x0000000000000000000000000000000000000000000000000000000000000013',
  '0x000000000000000000000000000000000000000000000000000000000000005d',
  '0x0000000000000000000000000000000000000000000000000000000000000033',
  '0x000000000000000000000000000000000000000000000000000000000000004c',
  '0x000000000000000000000000000000000000000000000000000000000000000a',
  '0x00000000000000000000000000000000000000000000000000000000000000f5',
  '0x000000000000000000000000000000002f36be056956af2b8464eba0d8b9c613',
  '0x00000000000000000000000000000000f8c22af17a2f81cb1421e176333e62ab',
  '0x00000000000000000000000000000000a83e66b34468315fb68c3098b3c521b7',
  '0x0000000000000000000000000000000049aafb1db3390cb53ec03a8db139f2c7',
  '0x0000000000000000000000000000000078f9907c27a505b9cbd3c0a293d36004',
  '0x00000000000000000000000000000000909f7834d50c6c211265f853d1be2bc9',
  '0x0000000000000000000000000000000000000000000000000000000066d17750',
  '0x0000000000000000000000000000000000cd715c0efe8683fd563164874536bd',
  '0x000000000000000000000000000000000011eec56f0c610cb4d2bd31204e1121',
  '0x0000000000000000000000000000000000201ea9c85ddce480b8cda1f4673562',
  '0x0000000000000000000000000000000000111a83b8970370c51e741eb1918d02',
  '0x00000000000000000000000000000000006039a9bf04504bc1ca76739edf7bbf',
  '0x0000000000000000000000000000000000cf514484f627426ffadcf3d905b278',
  '0x0000000000000000000000000000000000a31f43a9d304373400a07dce94cc15',
  '0x00000000000000000000000000000000008cd7035c6ba90f3e1b446a884180f5',
  '0x00000000000000000000000000000000006db825137247cbc476b1aa2f5f0b44',
  '0x000000000000000000000000000000000088ed355105917f5c379a2f310bfa98',
  '0x0000000000000000000000000000000000b291209dc9b8c0dfaf757bb47a8d22',
  '0x0000000000000000000000000000000000f0271b22324fd79aa41b131e5131ac',
  '0x0000000000000000000000000000000000da9b7daa31b64a24c636d4bc0ff924',
  '0x0000000000000000000000000000000000ef54670783d3c2fceb452f8ad2064a',
  '0x000000000000000000000000000000000012212c1aa0b21f72bb5382e71df69d',
  '0x000000000000000000000000000000000021ea009feb157a6ab19975d1035fdf',
  '0x000000000000000000000000000000000042e8ca9546c840fd469c1789ca029b',
  '0x00000000000000000000000000000000000000000000000000000000000000bd',
]

const googleClaims = jwtPart(googleV1.idToken, 1) as { aud: string; sub: string; email: string }

const googleModulus = b64urlDecode(googleV1.jwk.n)!

// The public inputs of libid-circuits' oidc-telegram Prover.toml (scripts/telegram-fixture-witness.py):
// digest 0-31, audience 32-33, id node 34-35, handle node 36-37, iat 38, modulus 39-56.
export const telegramPublicInputs = [
  '0x00000000000000000000000000000000000000000000000000000000000000da',
  '0x00000000000000000000000000000000000000000000000000000000000000ca',
  '0x00000000000000000000000000000000000000000000000000000000000000ff',
  '0x00000000000000000000000000000000000000000000000000000000000000d6',
  '0x00000000000000000000000000000000000000000000000000000000000000c7',
  '0x00000000000000000000000000000000000000000000000000000000000000bf',
  '0x00000000000000000000000000000000000000000000000000000000000000e3',
  '0x0000000000000000000000000000000000000000000000000000000000000001',
  '0x00000000000000000000000000000000000000000000000000000000000000e7',
  '0x000000000000000000000000000000000000000000000000000000000000003d',
  '0x00000000000000000000000000000000000000000000000000000000000000f3',
  '0x00000000000000000000000000000000000000000000000000000000000000a9',
  '0x0000000000000000000000000000000000000000000000000000000000000052',
  '0x0000000000000000000000000000000000000000000000000000000000000063',
  '0x00000000000000000000000000000000000000000000000000000000000000b4',
  '0x0000000000000000000000000000000000000000000000000000000000000002',
  '0x00000000000000000000000000000000000000000000000000000000000000c9',
  '0x000000000000000000000000000000000000000000000000000000000000004f',
  '0x0000000000000000000000000000000000000000000000000000000000000056',
  '0x000000000000000000000000000000000000000000000000000000000000001a',
  '0x0000000000000000000000000000000000000000000000000000000000000057',
  '0x0000000000000000000000000000000000000000000000000000000000000049',
  '0x0000000000000000000000000000000000000000000000000000000000000010',
  '0x0000000000000000000000000000000000000000000000000000000000000096',
  '0x0000000000000000000000000000000000000000000000000000000000000080',
  '0x0000000000000000000000000000000000000000000000000000000000000090',
  '0x00000000000000000000000000000000000000000000000000000000000000d6',
  '0x000000000000000000000000000000000000000000000000000000000000005f',
  '0x000000000000000000000000000000000000000000000000000000000000009a',
  '0x00000000000000000000000000000000000000000000000000000000000000b0',
  '0x0000000000000000000000000000000000000000000000000000000000000069',
  '0x00000000000000000000000000000000000000000000000000000000000000e3',
  '0x00000000000000000000000000000000f2aee6a0738c354a7ce6fa9a9694c6c1',
  '0x000000000000000000000000000000001ccd0a0c7e170b41cf8e330734dbb414',
  '0x000000000000000000000000000000009ff44e615ff14505c3a406e9931e2442',
  '0x00000000000000000000000000000000ad4f56f3fb5b12e91c143fa6384a3a4c',
  '0x00000000000000000000000000000000f6416e7788cea1d8d9d7ada243b2f998',
  '0x00000000000000000000000000000000a33296b61db647298ce61722c04c925b',
  '0x0000000000000000000000000000000000000000000000000000000070dbca70',
  '0x0000000000000000000000000000000000e1514fa3c4974d1a0637fece10a53f',
  '0x00000000000000000000000000000000000738896f853e321e5977bfb7c23b89',
  '0x00000000000000000000000000000000004848dcdf4760e86540a2cd4bb44bee',
  '0x00000000000000000000000000000000002df3bc361e10f6ca12453bdd175067',
  '0x000000000000000000000000000000000052d0060af6f8b0263939748d9fa66d',
  '0x00000000000000000000000000000000001826e34d9f6187c63807fe806339d1',
  '0x000000000000000000000000000000000042b9b9ff301f79cbbb4ee80f80aab6',
  '0x0000000000000000000000000000000000476d5830b4f1486ea7dfffbe7a4c17',
  '0x0000000000000000000000000000000000ef5f911b10927995a3c16c2ed25cc3',
  '0x0000000000000000000000000000000000a3a25e0cbbe7bc39d182f6fa11fd8f',
  '0x00000000000000000000000000000000005b6d1c2d3b57985149cb5b0dfb2fcd',
  '0x0000000000000000000000000000000000fb2ca955d31372eff7a16b0bfdd778',
  '0x00000000000000000000000000000000005debc0518ad33bf87c7b9594769805',
  '0x00000000000000000000000000000000000b80663c63ee708512212dceb1a004',
  '0x0000000000000000000000000000000000dfaf1fe49884224453fbbbe3af9cd9',
  '0x0000000000000000000000000000000000443e806438f69af826cfd2c1b8beaa',
  '0x00000000000000000000000000000000006e236e39697f5ac592e78ea304a62e',
  '0x00000000000000000000000000000000000000000000000000000000000000ac',
]

export const telegramV1 = oidcFixture('../telegram/1/telegram-v1.fixture.json')

const telegramIat = jwtPart(telegramV1.idToken, 1).iat as number

const noUsername = 'Set a Telegram username, then try again'

const telegramModulus = b64urlDecode(telegramV1.jwk.n)!

/** A token rewritten by `change`, refused before a key is chosen. */
const rewrite = (change: (idToken: string) => string, message?: string): EvidenceChange => ({
  idToken: change,
  rejectedAt: 'authorization',
  ...(message === undefined ? {} : { message }),
})

/** A token claiming `change`, refused before a key is chosen. */
const claiming = (change: Record<string, unknown>, message?: string) =>
  rewrite((t) => jwtWith(t, { payload: { ...jwtPart(t, 1), ...change } }), message)

/** A token with segment `index` replaced by `value`. */
const segment = (index: number, value: string) =>
  rewrite((t) => Object.assign(t.split('.'), { [index]: value }).join('.'))

/** A Bridge swap answered by `answer`. */
const swapAnswer = (
  answer: () => Response | Promise<Response>,
  message?: string,
): EvidenceChange => ({
  swap: answer,
  rejectedAt: 'token-swap',
  ...(message === undefined ? {} : { message }),
})

/** A Bridge swap answered with `body` as JSON. */
const swapBody = (body: unknown, message?: string) => swapAnswer(() => Response.json(body), message)

/** RS256 token and key rewrites every OIDC prover refuses. */
const rs256Evidence: Record<string, EvidenceChange> = {
  'a non-RS256 algorithm': rewrite((t) =>
    jwtWith(t, { header: { ...jwtPart(t, 0), alg: 'HS256' } }),
  ),
  'a missing key ID': rewrite((t) => jwtWith(t, { header: { alg: 'RS256' } })),
  'a short signature': {
    idToken: (idToken) => jwtWith(idToken, { signature: new Uint8Array(255) }),
    rejectedAt: 'circuit-inputs',
  },
  'a non-65537 exponent': { jwk: (jwk) => ({ ...jwk, e: 'Aw' }), rejectedAt: 'circuit-inputs' },
  'a short modulus': {
    jwk: (jwk) => ({ ...jwk, n: b64urlEncode(new Uint8Array(255).fill(0xff)) }),
    rejectedAt: 'circuit-inputs',
  },
}

/** A claim whose public inputs are rewritten by `change`. */
const withInputs =
  (change: (fields: string[]) => string[]) =>
  <C extends { proof: { publicInputs: readonly string[] } }>(claim: C): C => ({
    ...claim,
    proof: { ...claim.proof, publicInputs: change([...claim.proof.publicInputs]) },
  })

/** A claim whose identity is rewritten by `change`. */
const withIdentity =
  (change: (identity: { userId: string }) => object) =>
  <C extends { identity: { userId: string } }>(claim: C): C => ({
    ...claim,
    identity: { ...claim.identity, ...change(claim.identity) },
  })

/** The public input at `index` with its low bit flipped. */
const flippedInput = (index: number) =>
  withInputs((fields) => fields.map((f, i) => (i === index ? flipped(f) : f)))

/** The id node's two halves, public inputs 34 and 35, swapped. */
const swappedIdNode = withInputs(([...f]) => {
  ;[f[34], f[35]] = [f[35], f[34]]
  return f
})

/** A token whose claim JSON is rewritten as text, keeping its header and signature. */
const payloadText = (idToken: string, change: (json: string) => string) =>
  jwtWith(idToken, { payload: change(decoder.decode(b64urlDecode(idToken.split('.')[1])!)) })

/** A token claiming `exp` as given. */
const expiry = (exp: unknown) => claiming({ exp })

/** How the runtime refuses identifiers the circuit cannot hold, before the key fetch. */
const circuitRefusal =
  'Google account identifiers exceed the lengths or characters the circuit supports'

/** A token claiming `sub` as given, refused with `message`. */
const subject = (sub: string, message = circuitRefusal) => claiming({ sub }, message)

/** `field` with its low bit flipped: still canonical, but a different value. */
const flipped = (field: string) => `0x${(BigInt(field) ^ 1n).toString(16).padStart(64, '0')}`

/** Wrong count, holes or noncanonical field encodings; binding is `rejectedBinding`. */
const publicInputViolations = (fields: readonly string[]) => [
  [],
  fields.slice(1),
  [...fields, fields[0]],
  new Array(fields.length),
  ...[
    0,
    null,
    '0x00',
    '00'.repeat(32),
    `0X${'00'.repeat(32)}`,
    `0x${'AA'.repeat(32)}`,
    `0x${'gg'.repeat(32)}`,
    `${fields[0]}\n`,
  ].map((field) => [field, ...fields.slice(1)]),
]

/** One byte past the delivered proof bound. */
const oversizedProof = new Uint8Array(4 * 1024 * 1024 + 1)

/** Out-of-bound OIDC proof fields, beside the signed time field's. */
const oidcRejectedProof = (modulus: Uint8Array, publicInputs: readonly string[]) => ({
  identityProof: [new Uint8Array(), oversizedProof],
  signingKeyModulus: [modulus.slice(1), new Uint8Array(257)],
  publicInputs: publicInputViolations(publicInputs),
})

const unsafeTimes = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]

/** Another authorization, client, account, handle or key, or the id node's halves reordered. */
const oidcBinding = (oauthClientId: string, userName: string) => ({
  'authorization digest': flippedInput(0),
  audience: withIdentity(() => ({ oauthClientId })),
  'user ID': withIdentity(({ userId }) => ({ userId: `${userId}0` })),
  handle: withIdentity(() => ({ userName })),
  'signing-key modulus': <C extends { proof: { signingKeyModulus: Uint8Array } }>(claim: C): C => ({
    ...claim,
    proof: {
      ...claim.proof,
      signingKeyModulus: claim.proof.signingKeyModulus.map((b, i) => (i ? b : b ^ 1)),
    },
  }),
  'public-input order': swappedIdNode,
})

const bearer = 'fixture_BEARER-123'

const userId = '9007199254740993' // Above Number.MAX_SAFE_INTEGER.

const notarizedOperations = [
  'token-fetch',
  'token-attestation',
  'identity-fetch',
  'identity-attestation',
]

const notarizedSpecTests = {
  identity: '[TEST-PLAT-02]',
  returns: '[TEST-PLAT-18]',
  prover: '[TEST-PLAT-15A] [TEST-PLAT-15B] [TEST-PLAT-17A] [TEST-PLAT-21]',
}

/** Form-authenticated client IDs whose serialization would change the frozen request bytes. */
const formSerializationChanges = ['a+b', 'a b', 'a%2Fb']

const decimalIdViolations = ['-1', '1.5', '1e3', '1 2', '"1"', 'x1']

/** Handles the token check refuses beyond the shared cases (§2.1a). */
const handleViolations = ['a\\b', 'a\tb']

const attestation = (byte: number) => ({
  attestedData: LIBID_RS_ATTESTED_DATA.slice(),
  signature: new Uint8Array(65).fill(byte),
})

/** The pinned attestation's u64 creation time (after its 32-byte authority) plus the launch lifetime. */
const bearerExpiresAt = Number(new DataView(LIBID_RS_ATTESTED_DATA.buffer).getBigUint64(32)) + 3600

const bearerDigest = new Uint8Array(32).fill(5)

const notarizedProof = () => ({
  bearerLinkProof: new Uint8Array([1]),
  tokenAttestation: attestation(1),
  identityAttestation: attestation(2),
})

const rejectedAttestations = [
  { attestedData: new Uint8Array(), signature: new Uint8Array(65) },
  { attestedData: new Uint8Array(2 * 1024 * 1024 + 1), signature: new Uint8Array(65) },
  { attestedData: new Uint8Array([1]), signature: new Uint8Array(64) },
  { attestedData: new Uint8Array([1]), signature: new Uint8Array(66) },
  { signature: new Uint8Array(65) },
  { ...attestation(1), extra: 1 },
]

const notarizedRejectedProof = {
  bearerLinkProof: [new Uint8Array(), oversizedProof],
  tokenAttestation: rejectedAttestations,
  identityAttestation: rejectedAttestations,
}

/** A query code return; `suffix` carries any issuer field the rules require. */
const codeReturns =
  (suffix = '', denialDetail = '', error = 'server_error') =>
  (state: string): ReturnSamples => ({
    accepted: {
      oauthReturn: { query: `?code=fixture&state=${state}${suffix}`, fragment: '' },
      credential: 'fixture',
    },
    denied: {
      oauthReturn: {
        query: `?error=access_denied${denialDetail}&state=${state}${suffix}`,
        fragment: '',
      },
    },
    error: {
      oauthReturn: { query: `?error=${error}&state=${state}${suffix}`, fragment: '' },
      error,
    },
  })

/** A code-flow request with S256 PKCE and, where `nonce`, the digest as its nonce. */
const codeRequest = (url: string, scope: string, nonce = false) => ({
  url,
  fields: (input: AuthorizationRequestInput): [string, string][] => [
    ['response_type', 'code'],
    ['client_id', input.clientId],
    ['redirect_uri', input.redirectUri],
    ['scope', scope],
    ['state', input.state],
    ...(nonce ? [['nonce', b64urlEncode(input.authorizationDigest)] as [string, string]] : []),
    ['code_challenge', String(input.codeChallenge)],
    ['code_challenge_method', 'S256'],
  ],
})

export const fixtures = {
  google: {
    proverKind: 'oidc',
    config: { clientId: googleClaims.aud },
    returnRules: {
      transport: 'fragment',
      credentialField: 'id_token',
      rejected: ['code', 'access_token', 'refresh_token'],
    },
    identity: {
      platformId: 'google',
      oauthClientId: googleClaims.aud,
      userId: googleClaims.sub,
      userName: googleClaims.email,
    },
    nodes: {
      idNode: '0xa83e66b34468315fb68c3098b3c521b749aafb1db3390cb53ec03a8db139f2c7',
      handleNode: '0x78f9907c27a505b9cbd3c0a293d36004909f7834d50c6c211265f853d1be2bc9',
    },
    longest: {
      platformId: 'google',
      oauthClientId: 'a'.repeat(128),
      userId: 'a'.repeat(31),
      userName: `${'a'.repeat(50)}@example.com`,
    },
    // Circuit text excludes exactly the shared quote, control and non-ASCII cases.
    rejectedIdentity: {
      oauthClientId: [],
      userId: handleViolations,
      userName: ['a\\b@example.com'],
    },
    admittedClientIds: ['a+b'],
    proof: {
      identityProof: new Uint8Array([1]),
      tokenExpiresAt: jwtPart(googleV1.idToken, 1).exp as number,
      signingKeyModulus: googleModulus,
      publicInputs: googlePublicInputs,
    },
    digest: googleV1.authorizationDigest,
    expiresAt: jwtPart(googleV1.idToken, 1).exp as number,
    validation: googleValidation,
    rejectedProof: {
      ...oidcRejectedProof(googleModulus, googlePublicInputs),
      tokenExpiresAt: unsafeTimes,
    },
    operations: ['signing-key-fetch'],
    specTests: {
      identity: '[TEST-PLAT-02]',
      returns: '[TEST-PLAT-03] [TEST-PLAT-05]',
      issuer: '',
      prover: '[TEST-PLAT-06]',
    },
    authorizationRequest: {
      url: 'https://accounts.google.com/o/oauth2/v2/auth',
      fields: (input) => [
        ['response_type', 'id_token'],
        ['response_mode', 'fragment'],
        ['client_id', input.clientId],
        ['redirect_uri', input.redirectUri],
        ['scope', 'openid email'],
        ['state', input.state],
        ['nonce', b64urlEncode(input.authorizationDigest)],
      ],
    },
    returns: (state) => ({
      accepted: {
        oauthReturn: { query: '', fragment: `#state=${state}&id_token=${googleV1.idToken}` },
        credential: googleV1.idToken,
      },
      denied: { oauthReturn: { query: '', fragment: `#state=${state}&error=access_denied` } },
      error: {
        oauthReturn: { query: '', fragment: `#state=${state}&error=server_error` },
        error: 'server_error',
      },
    }),
    prover: () => import('../google/1/prover.js'),
    evidence: {
      ...googleV1,
      publicInputs: googlePublicInputs,
      digestInput: 'authorization_digest',
      minimalJwk: minimalJwk(googleV1.jwk),
    },
    rejectedEvidence: {
      ...rs256Evidence,
      'an email beyond the circuit width': claiming(
        { email: `${'a'.repeat(53)}@gmail.com` },
        circuitRefusal,
      ),
      'a nonce of the wrong width': { ...claiming({ nonce: 'AA' }), rejectedAt: 'circuit-inputs' },
      'a noncanonical claim spelling': {
        idToken: (idToken) =>
          payloadText(idToken, (json) => json.replace('"email":"', '"email": "')),
        rejectedAt: 'circuit-inputs',
      },
      'a missing structural terminator': {
        idToken: (idToken) =>
          payloadText(idToken, (json) => json.replace('","email_verified"', '" ,"email_verified"')),
        rejectedAt: 'circuit-inputs',
      },
      // The circuit discloses the email as the user name, so an unverified one never proves.
      'an unverified email': claiming({ email_verified: false }),
      // Only the id node leaves the circuit, which rejects these; the runtime refuses them first.
      'an empty sub': subject('', 'invalid Google ID token'),
      'a quote in the sub [REQ-PLAT-16C]': subject('a"b'),
      'a control byte in the sub [REQ-PLAT-16C]': subject('a\x1fb'),
      'a delete byte in the sub [REQ-PLAT-16C]': subject('a\x7fb'),
      'a non-ASCII sub [REQ-PLAT-16C]': subject('é'),
      'a sub over 31 bytes [REQ-PLAT-16C]': subject('1'.repeat(32)),
      'a fractional expiry [TEST-COMMON-12]': expiry(1.5),
      'a negative expiry [TEST-COMMON-12]': expiry(-1),
      'an unrepresentable expiry [TEST-COMMON-12]': expiry(2 ** 64),
      'a string expiry [TEST-COMMON-12]': expiry('1725001000'),
      'an expiry over 12 digits [TEST-PLAT-06]': expiry(10 ** 12),
    },
    rejectedBinding: {
      ...oidcBinding('other', 'b@example.com'),
      'token expiry': ({ identity, proof }) => ({
        identity,
        proof: { ...proof, tokenExpiresAt: proof.tokenExpiresAt + 1 },
      }),
    },
  },
  x: {
    proverKind: 'notarized',
    proofLifetime: PROOF_LIFETIME_SECONDS_X,
    tokenSetupFirst: true,
    config: { clientId: 'client' },
    returnRules: {
      transport: 'query',
      credentialField: 'code',
      rejected: ['id_token', 'access_token', 'refresh_token', 'iss'],
    },
    identity: { platformId: 'x', oauthClientId: 'client', userId, userName: 'alice' },
    nodes: {
      idNode: '0x1e10f4e9e35c4206ec33c151acfad43a7e2c4934e2fa293895a7a98cae5af4ad',
      handleNode: '0x0bed64615b5776d2567a82467d7be0e266e02803910d694a72703ee2a4cc911a',
    },
    longest: {
      platformId: 'x',
      oauthClientId: 'a'.repeat(512),
      userId: '18446744073709551615',
      userName: 'a'.repeat(39),
    },
    rejectedIdentity: {
      oauthClientId: formSerializationChanges,
      userId: decimalIdViolations,
      userName: handleViolations,
    },
    admittedClientIds: [],
    proof: notarizedProof(),
    digest: bearerDigest,
    expiresAt: bearerExpiresAt,
    validation: x.validation,
    rejectedProof: notarizedRejectedProof,
    operations: notarizedOperations,
    specTests: { ...notarizedSpecTests, issuer: '[TEST-PLAT-18]' },
    authorizationRequest: codeRequest('https://x.com/i/oauth2/authorize', 'tweet.read users.read'),
    returns: codeReturns(),
    prover: () => import('../x/1/prover.js'),
    tags: { userId: 'libid.x.user-id', handle: 'libid.x.handle' },
    tokenRequest: {
      url: 'https://api.x.com/2/oauth2/token',
      form: (input) => [
        ['grant_type', 'authorization_code'],
        ['client_id', input.clientId],
        ['code', input.code],
        ['redirect_uri', input.redirectUri],
        ['code_verifier', input.codeVerifier],
      ],
    },
    identityRequest: {
      url: 'https://api.x.com/2/users/me',
      headers: { Accept: 'application/json' },
    },
    transcriptTests: {
      token:
        '[LIBID-PROVER-003] [REQ-PLAT-56A] [REQ-PLAT-56B] [REQ-PLAT-56C] [TEST-PLAT-09A] [TEST-PLAT-09B] [TEST-PLAT-09C]',
      identity: '[LIBID-PROVER-003]',
    },
    evidence: {
      // Measured 2026-11-20.
      expiredCodeAnswer: {
        statusLine: '400 Bad Request',
        body: '{"error":"invalid_request","error_description":"Value passed for the authorization code was invalid."}',
      },
      bearer,
      tokenBody: `{ "access_token" : "${bearer}", "token_type": "bearer" }`,
      identityBody: `{ "data": { "username": "alice", "id": "${userId}" } }`,
      identityAnchors: ['"username": "', '"', '"id": "', '"'],
      reorderedIdentityBody: `{ "data": { "id": "${userId}", "username": "alice" } }`,
      reorderedIdentityAnchors: ['"id": "', '"', '"username": "', '"'],
      misshapenIdentityBody: `{ "login": "alice", "other": { "id": "${userId}", "username": "alice" } }`,
    },
  },
  github: {
    proverKind: 'notarized',
    proofLifetime: PROOF_LIFETIME_SECONDS_GITHUB,
    tokenSetupFirst: false,
    config: { clientId: 'client', clientCredential: 'public-fixture' },
    returnRules: {
      transport: 'query',
      credentialField: 'code',
      rejected: ['id_token', 'access_token', 'refresh_token'],
      authorizationIssuer: 'https://github.com/login/oauth',
    },
    identity: { platformId: 'github', oauthClientId: 'client', userId, userName: 'alice' },
    nodes: {
      idNode: '0xece2b9dfbe2af83f140db2e365068198e82936121690e46a12cc31746775c6c7',
      handleNode: '0xd66ff0131d29d89b9fd4d2126290081d0c79c41186f3d719b83dd36061b68f0e',
    },
    longest: {
      platformId: 'github',
      oauthClientId: 'a'.repeat(512),
      userId: '18446744073709551615',
      userName: 'a'.repeat(39),
    },
    rejectedIdentity: {
      oauthClientId: formSerializationChanges,
      userId: decimalIdViolations,
      userName: handleViolations,
    },
    admittedClientIds: [],
    proof: notarizedProof(),
    digest: bearerDigest,
    expiresAt: bearerExpiresAt,
    validation: github.validation,
    rejectedProof: notarizedRejectedProof,
    operations: notarizedOperations,
    specTests: { ...notarizedSpecTests, issuer: '[LIBID-OAUTH-031] [TEST-PLAT-12A]' },
    authorizationRequest: {
      url: 'https://github.com/login/oauth/authorize',
      fields: (input) => [
        ['client_id', input.clientId],
        ['redirect_uri', input.redirectUri],
        ['scope', 'read:user'],
        ['state', input.state],
        ['code_challenge', String(input.codeChallenge)],
        ['code_challenge_method', 'S256'],
      ],
    },
    returns: codeReturns(
      `&iss=${encodeURIComponent('https://github.com/login/oauth')}`,
      '&error_description=Access+denied&error_uri=%2Fhelp',
      'application_suspended',
    ),
    prover: () => import('../github/1/prover.js'),
    tags: { userId: 'libid.github.user-id', handle: 'libid.github.handle' },
    tokenRequest: {
      url: 'https://github.com/login/oauth/access_token',
      form: (input) => [
        ['client_id', input.clientId],
        ['code', input.code],
        ['redirect_uri', input.redirectUri],
        ['code_verifier', input.codeVerifier],
        ['client_secret', input.clientCredential ?? ''],
      ],
    },
    identityRequest: {
      url: 'https://api.github.com/user',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Mozilla/5.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
    transcriptTests: {
      token: '[LIBID-PROVER-004] [TEST-PLAT-12] [TEST-PLAT-14]',
      identity: '[LIBID-PROVER-004] [REQ-PLAT-60] [TEST-PLAT-22]',
    },
    evidence: {
      // Measured 2026-11-20.
      expiredCodeAnswer: {
        statusLine: '200 OK',
        body: '{"error":"bad_verification_code","error_description":"The code passed is incorrect or expired.","error_uri":"https://docs.github.com/apps/managing-oauth-apps/troubleshooting-oauth-app-access-token-request-errors/#bad-verification-code"}',
      },
      bearer,
      tokenBody: `{ "access_token" : "${bearer}", "token_type": "bearer" }`,
      identityBody: `{ "login" : "alice", "id" : ${userId} , "unused": true }`,
      // A numeric ID's closing anchor is its whitespace and the delimiter that ends it: a comma or a brace.
      identityAnchors: ['"login" : "', '"', '"id" : ', ' ,'],
      reorderedIdentityBody: `{ "unused": true, "login" : "alice", "id" : ${userId} }`,
      reorderedIdentityAnchors: ['"login" : "', '"', '"id" : ', ' }'],
      misshapenIdentityBody: `{ "login": "alice", "other": { "id": ${userId}, "username": "alice" } }`,
    },
  },
  telegram: {
    proverKind: 'oidc',
    // The bot id; Telegram's token secret stays in the Bridge, so no public credential.
    config: { clientId: '7000000001' },
    returnRules: {
      transport: 'query',
      credentialField: 'code',
      rejected: ['id_token', 'access_token', 'refresh_token'],
    },
    // The handle as signed; only its node is folded.
    identity: {
      platformId: 'telegram',
      oauthClientId: '7000000001',
      userId: '7051836294',
      userName: 'Brynn_QX',
    },
    // SHA-256 of each tag and value, by Python's hashlib; they equal public inputs 34-37.
    nodes: {
      idNode: '0x9ff44e615ff14505c3a406e9931e2442ad4f56f3fb5b12e91c143fa6384a3a4c',
      handleNode: '0xf6416e7788cea1d8d9d7ada243b2f998a33296b61db647298ce61722c04c925b',
    },
    longest: {
      platformId: 'telegram',
      oauthClientId: '9'.repeat(20),
      userId: '18446744073709551615',
      userName: 'a'.repeat(32),
    },
    rejectedIdentity: {
      oauthClientId: [],
      userId: decimalIdViolations,
      userName: handleViolations,
    },
    // The Bridge, not the client, requires a numeric bot id.
    admittedClientIds: ['x1'],
    proof: {
      identityProof: new Uint8Array([1]),
      tokenIssuedAt: telegramIat,
      signingKeyModulus: telegramModulus,
      publicInputs: telegramPublicInputs,
    },
    digest: telegramV1.authorizationDigest,
    // iat + the proof lifetime (REQ-PLAT-77); the 30 s exp is not used.
    expiresAt: telegramIat + PROOF_LIFETIME_SECONDS_TELEGRAM,
    validation: telegramValidation,
    rejectedProof: {
      ...oidcRejectedProof(telegramModulus, telegramPublicInputs),
      tokenIssuedAt: unsafeTimes,
    },
    operations: ['token-swap', 'signing-key-fetch'],
    specTests: {
      identity: '[REQ-PLAT-79]',
      returns: '[TEST-PLAT-26]',
      issuer: '[TEST-PLAT-26]',
      prover: '[REQ-PLAT-77]',
    },
    authorizationRequest: codeRequest('https://oauth.telegram.org/auth', 'openid profile', true),
    returns: codeReturns(),
    prover: () => import('../telegram/1/prover.js'),
    evidence: {
      ...telegramV1,
      publicInputs: telegramPublicInputs,
      digestInput: 'authorization_digest',
      minimalJwk: minimalJwk(telegramV1.jwk),
      bridge: {
        tokenUrl: 'https://bridge.test/api/v1/ceremony/telegram/token',
        keysUrl: 'https://bridge.test/api/v1/ceremony/telegram/jwks',
      },
    },
    engineBeforeToken: true,
    rejectedEvidence: {
      'a Bridge error answered with 200': swapBody(
        { error: 'invalid_grant' },
        'Telegram refused the code: invalid_grant',
      ),
      'a Bridge error beside a token': swapBody(
        { error: 'x', id_token: 'h.p.s' },
        'Telegram refused the code: x',
      ),
      'a Bridge error that is not a code': swapBody(
        { error: 'Bad <b>grant</b>' },
        'Telegram refused the code',
      ),
      'a Bridge answer without an ID token': swapBody({ access_token: 'a' }),
      'an empty ID token': swapBody({ id_token: '' }),
      'a non-string ID token': swapBody({ id_token: 1 }),
      'a Bridge answer over 64 KiB': swapBody({ id_token: 'h'.repeat(65536) }),
      'a non-JSON Bridge answer': swapAnswer(() => new Response('<html>')),
      'a Bridge HTTP failure': swapAnswer(() => new Response(null, { status: 502 })),
      'a Bridge network failure': swapAnswer(() =>
        Promise.reject(new TypeError('Failed to fetch')),
      ),
      ...rs256Evidence,
      'an empty key ID [REQ-PLAT-77]': rewrite((t) =>
        jwtWith(t, { header: { alg: 'RS256', kid: '' } }),
      ),
      'two segments': rewrite((t) => t.split('.').slice(0, 2).join('.')),
      'an empty signature': segment(2, ''),
      'a non-base64url signature': segment(2, 'a+b'),
      'a non-UTF-8 payload': segment(1, b64urlEncode(Uint8Array.of(0xff))),
      'a non-JSON payload': segment(1, 'bm90IGpzb24'),
      'another issuer [REQ-PLAT-77]': claiming({ iss: 'https://oauth.telegram.org/' }),
      'another audience [REQ-PLAT-77]': claiming({ aud: '7000000002' }),
      'an audience array': claiming({ aud: ['7000000001'] }),
      'an iat over 5 minutes ahead [REQ-PLAT-77]': claiming({
        iat: telegramIat + MAX_FUTURE_ATTESTATION_SKEW_SECONDS_TELEGRAM + 1,
      }),
      'no iat': claiming({ iat: undefined }),
      'no nonce': claiming({ nonce: undefined }),
      'a 31-byte nonce': claiming({ nonce: b64urlEncode(telegramV1.authorizationDigest.slice(1)) }),
      'a 33-byte nonce': claiming({ nonce: b64urlEncode(new Uint8Array(33)) }),
      'a padded nonce': claiming({ nonce: `${b64urlEncode(telegramV1.authorizationDigest)}=` }),
      'no username [REQ-PLAT-79]': claiming({ preferred_username: undefined }, noUsername),
      'an empty username [REQ-PLAT-79]': claiming({ preferred_username: '' }, noUsername),
      // The identity table's rules, checked before a key is chosen.
      'a 33-byte username': claiming({ preferred_username: 'a'.repeat(33) }),
      'a backslash in the username': claiming({ preferred_username: 'a\\b' }),
      'a quote in the username': claiming({ preferred_username: 'a"b' }),
      'no id': claiming({ id: undefined }),
      'a numeric id': claiming({ id: 7051836294 }),
      ...Object.fromEntries(
        ['', '-1', '42a', '1'.repeat(21)].map((id) => [`id ${id}`, claiming({ id })]),
      ),
    },
    rejectedBinding: {
      ...oidcBinding('7000000002', 'Bob_TG'),
      iat: ({ identity, proof }) => ({
        identity,
        proof: { ...proof, tokenIssuedAt: proof.tokenIssuedAt + 1 },
      }),
      'handle node': flippedInput(36),
      'iat field': flippedInput(38),
      'modulus field': flippedInput(39),
    },
  },
} satisfies { [P in PlatformId]: PlatformFixture<P> }
