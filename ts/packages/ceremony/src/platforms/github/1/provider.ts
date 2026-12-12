import { GITHUB, PROOF_LIFETIME_SECONDS_GITHUB } from '@libid/contracts/ceremony'
import { PLATFORM_GITHUB_KEY } from '@libid/contracts/platforms'
import { defineNotarizedPlatform } from '../../notarized/provider.js'

export const provider = defineNotarizedPlatform({
  platform: PLATFORM_GITHUB_KEY,
  profile: GITHUB,
  proofLifetimeSeconds: PROOF_LIFETIME_SECONDS_GITHUB,
  authorization: {
    endpoint: 'https://github.com/login/oauth/authorize',
    scope: 'read:user',
    issuer: 'https://github.com/login/oauth',
  },
  loginIsolatesWindow: false,
  requiresClientCredential: true,
  identityHeaders: {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Mozilla/5.0',
    'X-GitHub-Api-Version': '2022-11-28',
  },
  selectIdentity: (body) => body,
  // GitHub documents 10 minutes. Measured 2026-11-20 from redirect, accepted at
  // 540 s and refused at 660 s. Incorrect and expired codes both returned HTTP 200
  // with "The code passed is incorrect or expired." and the same error code.
  expiredCode: {
    name: 'GitHub',
    status: 200,
    error: 'bad_verification_code',
    lifetimeSeconds: 600,
  },
})
