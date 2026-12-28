import type { Profile } from '@libid/contracts/ceremony'
import type { ExpiredCode } from '../../notary/oauth/token.js'
import { isAuthorizationCode } from '../../notary/oauth/validation.js'
import { pkceAuthorizationUrlBuilder } from '../authorization.js'
import type { ReturnRules } from '../oauthReturn.js'
import { resultAdapter } from '../validation.js'
import { events, progressWeights } from './events.js'
import { notarizedProfile } from './profile.js'
import { notarizedValidation } from './validation.js'

/** Browser policy for a released v1 bearer-link profile. No prover imports in the catalog. */
export function defineNotarizedPlatform<P extends string, C extends boolean>(options: {
  platform: P
  profile: Profile
  proofLifetimeSeconds: number
  authorization: {
    endpoint: string
    scope: string
    /** Require the exact issuer, or reject iss entirely when null. */
    issuer: string | null
    leading?: [string, string][]
  }
  loginIsolatesWindow: boolean
  /** Explicit opt-in because the complete token request is disclosed. */
  requiresClientCredential: C
  expiredCode: ExpiredCode
  identityHeaders: Record<string, string>
  selectIdentity(body: Record<string, unknown>): unknown
}) {
  const { platform, profile, authorization, requiresClientCredential, expiredCode } = options
  const { token, identity } = profile
  if (profile.platform !== platform || profile.ceremonyVersion !== 1 || !token || !identity)
    throw new Error(`Expected a notarized v1 profile for ${platform}`)
  if (token.tokenFields.includes('client_secret') !== requiresClientCredential)
    throw new Error(`Public credential policy disagrees with the ${platform} token form`)

  const validation = notarizedValidation(platform, options.proofLifetimeSeconds)
  const rejected = ['id_token', 'access_token', 'refresh_token']
  const returnRules: ReturnRules = {
    transport: 'query',
    credentialField: 'code',
    isCredential: isAuthorizationCode,
    rejected,
  }
  if (authorization.issuer === null) rejected.push('iss')
  else returnRules.authorizationIssuer = authorization.issuer

  const schedule = notarizedProfile(expiredCode.lifetimeSeconds)
  const buildAuthorizationUrl = pkceAuthorizationUrlBuilder(
    authorization.endpoint,
    authorization.scope,
    { leading: authorization.leading },
  )

  return {
    platform,
    validation,
    entry: {
      requiresClientCredential,
      loginIsolatesWindow: options.loginIsolatesWindow,
      isClientId: validation.isClientId,
      versions: {
        1: {
          ...schedule,
          pkce: true,
          returnRules,
          buildAuthorizationUrl,
          ...(schedule.tokenFirst && {
            renewal: { codeLifetimeSeconds: expiredCode.lifetimeSeconds, buildAuthorizationUrl },
          }),
          events,
          progressWeights,
          ...resultAdapter(validation),
        },
      },
    },
    token,
    identity,
    expiredCode,
    identityHeaders: options.identityHeaders,
    selectIdentity: options.selectIdentity,
  } as const
}

export type NotarizedPlatform<P extends string = string> = ReturnType<
  typeof defineNotarizedPlatform<P, boolean>
>
