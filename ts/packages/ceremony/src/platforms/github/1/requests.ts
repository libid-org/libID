import { GITHUB } from '@libid/contracts/ceremony'
import { notarizedRequests } from '../../notarized/requests.js'
import { expiredCode } from './provider.js'

export const requests = notarizedRequests(GITHUB, {
  expiredCode,
  headers: {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Mozilla/5.0',
    'X-GitHub-Api-Version': '2022-11-28',
  },
  identityBody: (body) => body,
})
