import { isAuthorizationCode } from '../../notary/oauth/validation.js'
import { pkceAuthorizationUrlBuilder } from '../authorization.js'
import type { ReturnRules } from '../oauthReturn.js'
import { events, progressWeights } from './events.js'

/**
 * Codes that expire within this many seconds keep the uplink for the token session: its setup
 * uploads a fixed ~1.25 MB, as does the identity session's, so on a slow uplink two setups at once
 * each take about twice as long. Measured 2026-12-04 against the pinned notary through a shaped
 * link, X's token request reached X after 13.5 s instead of 22 s at 1 Mbit/s up, and 24.4 s
 * instead of 42 s at 0.5 Mbit/s; at 20 Mbit/s and 80 ms, notarization ended 0.6–1 s later.
 * Two setups at once took up to 45 s on mainnet, so a code that expires within a minute is at
 * risk; X's 25 s code is staggered, GitHub's 600 s code is not.
 */
const SHORT_CODE_SECONDS = 60

/** The build and the prover use the same schedule for a version's measured code lifetime. */
export const notarizedProfile = (lifetimeSeconds = Infinity) =>
  ({ assetSet: 'notarized', tokenFirst: lifetimeSeconds < SHORT_CODE_SECONDS }) as const

/** Client metadata for a notarized S256 code flow. Require the configured issuer or reject iss. */
export function notarizedVersion(options: {
  endpoint: string
  scope: string
  leading?: [string, string][]
  issuer?: string
  expiredCode: { lifetimeSeconds: number }
}) {
  const { endpoint, scope, leading, issuer, expiredCode } = options
  const rejected = ['id_token', 'access_token', 'refresh_token']
  const returnRules: ReturnRules = {
    transport: 'query',
    credentialField: 'code',
    isCredential: isAuthorizationCode,
    rejected,
  }
  if (issuer === undefined) rejected.push('iss')
  else returnRules.authorizationIssuer = issuer
  return {
    ...notarizedProfile(expiredCode.lifetimeSeconds),
    pkce: true,
    returnRules,
    buildAuthorizationUrl: pkceAuthorizationUrlBuilder(endpoint, scope, leading),
    events,
    progressWeights,
  } as const
}
