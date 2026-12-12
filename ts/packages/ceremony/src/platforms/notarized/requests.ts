import type { Profile, Session } from '@libid/contracts/ceremony'
import { isBearer } from '../../barretenberg/circuits/bearer-link/inputs.js'
import { MAX_BEARER_BYTES } from '../../barretenberg/circuits/bearer-link/parameters.js'
import { isClientCredential, isRedirectUri } from '../../ccdp/index.js'
import { identityRequest } from '../../notary/oauth/identity.js'
import { type ExpiredCode, tokenRequest } from '../../notary/oauth/token.js'
import { isRecord } from '../../primitives.js'
import { isPkceValue } from '../authorization.js'

const url = ({ authority, path }: Session) => `https://${authority}${path}`

/** Only the lazy prover needs the request builders and bearer-link circuit constraints. */
export function notarizedRequests(
  { platform, token, identity }: Profile,
  options: {
    expiredCode: ExpiredCode
    headers: Record<string, string>
    identityBody(body: Record<string, unknown>): unknown
  },
) {
  if (!token || !identity) throw new Error(`Missing notarized sessions for ${platform}`)
  const { idField, idShape, handleField } = identity
  const quoted = idShape === 'jsonString'
  return {
    token: tokenRequest({
      url: url(token.session),
      expiredCode: options.expiredCode,
      acceptsInput: (input) => isRedirectUri(input.redirectUri) && isPkceValue(input.codeVerifier),
      bearer: { maxBytes: MAX_BEARER_BYTES, valid: isBearer },
      fields(input) {
        // The verifier pins both membership and order. Only a listed client_secret is revealed.
        return token.tokenFields.map((field) => {
          switch (field) {
            case 'grant_type':
              return [field, 'authorization_code']
            case 'client_id':
              return [field, input.clientId]
            case 'code':
              return [field, input.code]
            case 'redirect_uri':
              return [field, input.redirectUri]
            case 'code_verifier':
              return [field, input.codeVerifier]
            case 'client_secret':
              if (!isClientCredential(input.clientCredential))
                throw new Error('Invalid token request')
              return [field, input.clientCredential]
            default:
              throw new Error(`Unknown token field ${field}`)
          }
        })
      },
    }),
    identity: identityRequest({
      url: url(identity.session),
      headers: options.headers,
      platform,
      userId: { field: idField, quoted },
      userName: { field: handleField },
      isResponse(body, { userId, userName }) {
        const record = options.identityBody(body)
        // Only the JSON cross-check may round an integer. The proof uses the exact selected bytes.
        return (
          isRecord(record) &&
          record[idField] === (quoted ? userId : Number(userId)) &&
          record[handleField] === userName
        )
      },
    }),
  }
}
