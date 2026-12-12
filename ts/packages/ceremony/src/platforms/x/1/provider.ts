import { PROOF_LIFETIME_SECONDS_X } from '@libid/contracts/ceremony'
import { PLATFORM_X_KEY } from '@libid/contracts/platforms'
import { notarizedVersion } from '../../notarized/profile.js'
import { notarizedValidation } from '../../notarized/validation.js'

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

export const version = notarizedVersion({
  endpoint: 'https://x.com/i/oauth2/authorize',
  scope: 'tweet.read users.read',
  leading: [['response_type', 'code']],
  expiredCode,
})

export const validation = notarizedValidation(PLATFORM_X_KEY, PROOF_LIFETIME_SECONDS_X)
