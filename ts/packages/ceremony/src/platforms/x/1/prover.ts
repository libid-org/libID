import { notarizedProver } from '../../notarized/prover.js'
import { provider } from './provider.js'

export const { prove, requests } = notarizedProver(provider)
