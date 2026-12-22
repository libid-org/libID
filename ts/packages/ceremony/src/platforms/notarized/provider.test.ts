import { GITHUB, GOOGLE, X } from '@libid/contracts/ceremony'
import { expect, it } from 'vitest'
import { defineNotarizedPlatform } from './provider.js'
import { notarizedRequests } from './requests.js'

const options = {
  platform: 'x',
  profile: X,
  proofLifetimeSeconds: 3600,
  authorization: { endpoint: 'https://example.org/authorize', scope: 'read', issuer: null },
  loginIsolatesWindow: false,
  requiresClientCredential: false,
  expiredCode: { name: 'Example', status: 400, error: 'expired', lifetimeSeconds: 30 },
  identityHeaders: { Accept: 'application/json' },
  selectIdentity: (body: Record<string, unknown>) => body.account,
}

it.each([
  GITHUB,
  { ...X, ceremonyVersion: 2 },
  { ...X, token: null },
  { ...X, identity: null },
  GOOGLE,
])('rejects the wrong platform, version or missing session before registration (%#)', (profile) => {
  expect(() => defineNotarizedPlatform({ ...options, profile })).toThrow('notarized v1 profile')
})

it.each([
  { profile: X, requiresClientCredential: true },
  { profile: GITHUB, requiresClientCredential: false },
])(
  'checks the public credential policy against $profile.platform',
  ({ profile, requiresClientCredential }) => {
    expect(() =>
      defineNotarizedPlatform({
        ...options,
        platform: profile.platform,
        profile,
        requiresClientCredential,
      }),
    ).toThrow('Public credential policy')
  },
)

it('uses the declared record selector and the contract keys for the identity cross-check', () => {
  const { identity } = notarizedRequests(defineNotarizedPlatform(options))
  const selected = { userId: '123', userName: 'alice' }
  const account = { id: '123', username: 'alice' }
  expect(identity.isResponse({ account }, selected)).toBe(true)
  expect(identity.isResponse({ data: account }, selected)).toBe(false)
})

it('rejects an unsupported form field before constructing a request', () => {
  const profile = {
    ...X,
    token: { ...X.token!, tokenFields: [...X.token!.tokenFields, 'future_field'] },
  }
  const { token } = notarizedRequests(defineNotarizedPlatform({ ...options, profile }))
  expect(() =>
    token.build({
      clientId: 'example',
      redirectUri: 'https://bridge.test/auth/callback',
      code: 'fixture',
      codeVerifier: 'A'.repeat(43),
    }),
  ).toThrow('Unknown token field future_field')
})
