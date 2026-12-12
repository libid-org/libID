import { PROOF_LIFETIME_SECONDS_GITHUB } from '@libid/contracts/ceremony'
import { PLATFORM_GITHUB_KEY } from '@libid/contracts/platforms'
import { isAuthorizationCode } from '../../../notary/oauth/validation.js'
import { pkceAuthorizationUrlBuilder } from '../../authorization.js'
import * as notarizedEvents from '../../notarized/events.js'
import { notarizedProfile } from '../../notarized/profile.js'
import { notarizedValidation } from '../../notarized/validation.js'
import type { ReturnRules } from '../../oauthReturn.js'

/**
 * GitHub's authorization code lifetime, the 10 minutes GitHub documents, measured 2026-11-20 by
 * redeeming real codes at fixed ages from GitHub's redirect: accepted at 540 s, refused at 660 s.
 */
const CODE_LIFETIME_SECONDS = 600

/**
 * GitHub's answer to an incorrect or expired code, sent with a 200, measured 2026-11-20 with a
 * never-valid code and with a real code refused at 660 s ("The code passed is incorrect or
 * expired.").
 */
export const expiredCode = {
  name: 'GitHub',
  status: 200,
  error: 'bad_verification_code',
  lifetimeSeconds: CODE_LIFETIME_SECONDS,
} as const

/** GitHub requires its exact issuer on success and error returns. */
const returnRules: ReturnRules = {
  transport: 'query',
  credentialField: 'code',
  isCredential: isAuthorizationCode,
  rejected: ['id_token', 'access_token', 'refresh_token'],
  authorizationIssuer: 'https://github.com/login/oauth',
}

export const version = {
  ...notarizedProfile(expiredCode.lifetimeSeconds),
  ...notarizedEvents,
  pkce: true,
  returnRules,
  buildAuthorizationUrl: pkceAuthorizationUrlBuilder(
    'https://github.com/login/oauth/authorize',
    'read:user',
  ),
} as const

export const validation = notarizedValidation(PLATFORM_GITHUB_KEY, PROOF_LIFETIME_SECONDS_GITHUB)
