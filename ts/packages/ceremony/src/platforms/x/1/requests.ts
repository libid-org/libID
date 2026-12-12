import { X } from '@libid/contracts/ceremony'
import { notarizedRequests } from '../../notarized/requests.js'
import { expiredCode } from './provider.js'

export const requests = notarizedRequests(X, {
  expiredCode,
  headers: { Accept: 'application/json' },
  identityBody: (body) => body.data,
})
