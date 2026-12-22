import { recordValidator } from '../primitives.js'
import type { PlatformId } from './index.js'

/** Browser acceptance cap on opaque ZK proof bytes, not a circuit dimension. */
const MAX_PROOF_BYTES = 4 * 1024 * 1024

/** One platform user; the wire form is `Identity<string>` until a platform slice checks it. */
export interface Identity<P extends string = PlatformId> {
  platformId: P
  oauthClientId: string
  userId: string
  userName: string
}

export const isProofBytes = (v: unknown): v is Uint8Array =>
  v instanceof Uint8Array && v.length > 0 && v.length <= MAX_PROOF_BYTES

const stringWhere = (valid: (value: string) => boolean) => (value: unknown) =>
  typeof value === 'string' && valid(value)

/** The platform's literal ID plus one encoding predicate per string field. */
export const identityValidator = <P extends string>(
  platform: P,
  valid: Record<'oauthClientId' | 'userId' | 'userName', (value: string) => boolean>,
) =>
  recordValidator<Identity<P>>(`Invalid ${platform} identity`, {
    platformId: (value) => value === platform,
    oauthClientId: stringWhere(valid.oauthClientId),
    userId: stringWhere(valid.userId),
    userName: stringWhere(valid.userName),
  })

/** Validate each version's proof before deriving its retention metadata. */
export const resultAdapter = <I, P>(validation: {
  validateIdentity(value: unknown): I
  validateProof(value: unknown, identity: I, authorizationDigest: Uint8Array): P
  proofExpiresAt(proof: P): number
}) => ({
  acceptResult(identityValue: unknown, proofValue: unknown, authorizationDigest: Uint8Array) {
    const identity = validation.validateIdentity(identityValue)
    const proof = validation.validateProof(proofValue, identity, authorizationDigest)
    return { identity, proof, expiresAt: validation.proofExpiresAt(proof) }
  },
})
