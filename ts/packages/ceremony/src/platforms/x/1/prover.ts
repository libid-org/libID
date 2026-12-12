import { PLATFORM_X_KEY } from '@libid/contracts/platforms'
import type { ProverContext } from '../../context.js'
import { proveNotarized } from '../../notarized/prover.js'
import { requests } from './requests.js'

export const prove = (context: ProverContext<'x'>) =>
  proveNotarized(context, PLATFORM_X_KEY, requests)
