import type { Session } from '@libid/contracts/ceremony'
import { isBearer } from '../../barretenberg/circuits/bearer-link/inputs.js'
import { MAX_BEARER_BYTES } from '../../barretenberg/circuits/bearer-link/parameters.js'
import { isClientCredential, isRedirectUri } from '../../ccdp/index.js'
import { identityRequest } from '../../notary/oauth/identity.js'
import { tokenRequest } from '../../notary/oauth/token.js'
import { isRecord } from '../../primitives.js'
import { isPkceValue } from '../authorization.js'
import type { NotarizedPlatform } from './provider.js'

const url = ({ authority, path }: Session) => `https://${authority}${path}`

/** Only the lazy prover loads these request builders and the bearer-link constraints. */
export function notarizedRequests(provider: NotarizedPlatform) {
  const { platform, token, identity, expiredCode, identityHeaders, selectIdentity } = provider
  const { idField, handleField, idShape } = identity
  const quoted = idShape === 'jsonString'
  return {
    token: tokenRequest({
      url: url(token.session),
      expiredCode,
      acceptsInput: (input) => isRedirectUri(input.redirectUri) && isPkceValue(input.codeVerifier),
      bearer: { maxBytes: MAX_BEARER_BYTES, valid: isBearer },
      fields(input) {
        const values: Record<string, string> = {
          grant_type: 'authorization_code',
          client_id: input.clientId,
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier,
        }
        if (provider.entry.requiresClientCredential) {
          if (!isClientCredential(input.clientCredential)) throw new Error('Invalid token request')
          values.client_secret = input.clientCredential
        }
        return token.tokenFields.map((field) => {
          if (!Object.hasOwn(values, field)) throw new Error(`Unknown token field ${field}`)
          return [field, values[field]]
        })
      },
    }),
    identity: identityRequest({
      url: url(identity.session),
      headers: identityHeaders,
      platform,
      userId: { field: idField, quoted },
      userName: { field: handleField },
      isResponse(body, { userId, userName }) {
        const record = selectIdentity(body)
        // Only this JSON cross-check can round an integer. The proof uses exact transcript bytes.
        return (
          isRecord(record) &&
          record[idField] === (quoted ? userId : Number(userId)) &&
          record[handleField] === userName
        )
      },
    }),
  }
}
