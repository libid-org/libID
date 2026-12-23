import type { OperationEvent } from '../events.js'

/**
 * Browser-generated bb output, delivered unchecked. Callers' public-input checks do not
 * establish cryptographic validity.
 */
export interface RawProof {
  proof: Uint8Array
  publicInputs: string[]
}

export type FromWorker =
  | { type: 'event'; event: OperationEvent }
  | { type: 'result'; result: RawProof }
  | { type: 'error'; message: string; event: string }

export interface Preload {
  type: 'preload'
  circuitUrl: string
  verificationKeyUrl: string
  /** Requested proof threads, capped by the worker; four when absent. */
  threads?: number
  acvmUrl: string
  abiUrl: string
  wasmPath: string
  /** The BN254 points to load, matching the circuit's profile. */
  srsPoints: number
  /** That many compressed G1 points, and the G2 point, as the profile fetches them. */
  g1Url: string
  g2Url: string
}

export type ToWorker = Preload | { type: 'prove'; inputs: Record<string, unknown> }
