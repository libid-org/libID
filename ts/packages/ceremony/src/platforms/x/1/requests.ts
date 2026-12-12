import { X } from '@libid/contracts/ceremony'
import { isRecord } from '../../../primitives.js'
import { notarizedRequests } from '../../notarized/requests.js'
import { expiredCode } from './provider.js'

const { idField, handleField } = X.identity!

export const requests = notarizedRequests(X, {
  expiredCode,
  tokenFields: (input) => ({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  }),
  headers: { Accept: 'application/json' },
  isResponse: ({ data }, { userId, userName }) =>
    isRecord(data) && data[idField] === userId && data[handleField] === userName,
})
