import { GITHUB } from '@libid/contracts/ceremony'
import { isClientCredential } from '../../../ccdp/index.js'
import { notarizedRequests } from '../../notarized/requests.js'
import { expiredCode } from './provider.js'

const { idField, handleField } = GITHUB.identity!

export const requests = notarizedRequests(GITHUB, {
  expiredCode,
  tokenFields(input) {
    if (!isClientCredential(input.clientCredential)) throw new Error('Invalid token request')
    return {
      client_id: input.clientId,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      client_secret: input.clientCredential,
    }
  },
  headers: {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Mozilla/5.0',
    'X-GitHub-Api-Version': '2022-11-28',
  },
  // JSON may round a large integer. Only this cross-check converts the exact selected ID.
  isResponse: (body, { userId, userName }) =>
    body[idField] === Number(userId) && body[handleField] === userName,
})
