import { PROOF_LIFETIME_SECONDS_X, X } from '@libid/contracts/ceremony'
import { PLATFORM_X_KEY } from '@libid/contracts/platforms'
import { defineNotarizedPlatform } from '../../notarized/provider.js'

export const provider = defineNotarizedPlatform({
  platform: PLATFORM_X_KEY,
  profile: X,
  proofLifetimeSeconds: PROOF_LIFETIME_SECONDS_X,
  authorization: {
    endpoint: 'https://x.com/i/oauth2/authorize',
    scope: 'tweet.read users.read',
    leading: [['response_type', 'code']],
    issuer: null,
  },
  loginIsolatesWindow: true,
  requiresClientCredential: false,
  identityHeaders: { Accept: 'application/json' },
  selectIdentity: (body) => body.data,
  // Measured 2026-11-20 from redirect. Accepted at 10, 15, 18, 21, 22, 23 and 24 s,
  // refused at 25 and 40 s. Other failures also use invalid_request, so match the
  // description too. A never-valid code gets the same answer as an expired one.
  expiredCode: {
    name: 'X',
    status: 400,
    error: 'invalid_request',
    description: 'Value passed for the authorization code was invalid.',
    lifetimeSeconds: 25,
  },
})
