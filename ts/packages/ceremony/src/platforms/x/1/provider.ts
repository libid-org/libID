import { PROOF_LIFETIME_SECONDS_X } from '@libid/contracts/ceremony'
import { PLATFORM_X_KEY } from '@libid/contracts/platforms'
import { isAuthorizationCode } from '../../../notary/oauth/validation.js'
import { pkceAuthorizationUrlBuilder } from '../../authorization.js'
import * as notarizedEvents from '../../notarized/events.js'
import { notarizedProfile } from '../../notarized/profile.js'
import { notarizedValidation } from '../../notarized/validation.js'
import type { ReturnRules } from '../../oauthReturn.js'

/**
 * X's authorization code lifetime, measured 2026-11-20 by redeeming real codes at fixed ages from
 * X's redirect: accepted at 10, 15, 18, 21, 22, 23 and 24 s, refused at 25 and 40 s.
 */
const CODE_LIFETIME_SECONDS = 25

/**
 * X's answer to an expired code, measured 2026-11-20; a never-valid code gets the same answer,
 * and `invalid_request` alone names other failures too, so the description is matched as well.
 */
export const expiredCode = {
  name: 'X',
  status: 400,
  error: 'invalid_request',
  description: 'Value passed for the authorization code was invalid.',
  lifetimeSeconds: CODE_LIFETIME_SECONDS,
} as const

/** X rejects an issuer on code returns. */
const returnRules: ReturnRules = {
  transport: 'query',
  credentialField: 'code',
  isCredential: isAuthorizationCode,
  rejected: ['id_token', 'access_token', 'refresh_token', 'iss'],
}

export const version = {
  ...notarizedProfile(expiredCode.lifetimeSeconds),
  ...notarizedEvents,
  pkce: true,
  returnRules,
  buildAuthorizationUrl: pkceAuthorizationUrlBuilder(
    'https://x.com/i/oauth2/authorize',
    'tweet.read users.read',
    [['response_type', 'code']],
  ),
} as const

export const validation = notarizedValidation(PLATFORM_X_KEY, PROOF_LIFETIME_SECONDS_X)
