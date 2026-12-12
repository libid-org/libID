import type { Profile, Session } from '@libid/contracts/ceremony'
import { isBearer } from '../../barretenberg/circuits/bearer-link/inputs.js'
import { MAX_BEARER_BYTES } from '../../barretenberg/circuits/bearer-link/parameters.js'
import { isRedirectUri } from '../../ccdp/index.js'
import { type IdentityLayout, identityRequest } from '../../notary/oauth/identity.js'
import { type ExpiredCode, type TokenRequestInput, tokenRequest } from '../../notary/oauth/token.js'
import { isPkceValue } from '../authorization.js'

const url = ({ authority, path }: Session) => `https://${authority}${path}`

/** The contract pins the wire layout. Each provider supplies its form values and JSON checks. */
export function notarizedRequests(
  { platform, token, identity }: Profile,
  options: {
    expiredCode: ExpiredCode
    tokenFields(input: TokenRequestInput): Record<string, string>
    headers: IdentityLayout['headers']
    isResponse: IdentityLayout['isResponse']
  },
) {
  if (!token || !identity) throw new Error(`Missing notarized sessions for ${platform}`)
  return {
    token: tokenRequest({
      url: url(token.session),
      expiredCode: options.expiredCode,
      acceptsInput: (input) => isRedirectUri(input.redirectUri) && isPkceValue(input.codeVerifier),
      bearer: { maxBytes: MAX_BEARER_BYTES, valid: isBearer },
      fields(input) {
        const values = options.tokenFields(input)
        return token.tokenFields.map((field) => {
          if (!Object.hasOwn(values, field)) throw new Error(`Unknown token field ${field}`)
          return [field, values[field]]
        })
      },
    }),
    identity: identityRequest({
      url: url(identity.session),
      headers: options.headers,
      platform,
      userId: { field: identity.idField, quoted: identity.idShape === 'jsonString' },
      userName: { field: identity.handleField },
      isResponse: options.isResponse,
    }),
  }
}
