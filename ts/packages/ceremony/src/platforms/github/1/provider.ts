import { PROOF_LIFETIME_SECONDS_GITHUB } from '@libid/contracts/ceremony'
import { PLATFORM_GITHUB_KEY } from '@libid/contracts/platforms'
import { notarizedVersion } from '../../notarized/profile.js'
import { notarizedValidation } from '../../notarized/validation.js'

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

export const version = notarizedVersion({
  endpoint: 'https://github.com/login/oauth/authorize',
  issuer: 'https://github.com/login/oauth',
  scope: 'read:user',
  expiredCode,
})

export const validation = notarizedValidation(PLATFORM_GITHUB_KEY, PROOF_LIFETIME_SECONDS_GITHUB)
