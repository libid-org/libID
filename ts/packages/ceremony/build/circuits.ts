import { gunzipSync } from 'node:zlib'
import { BackendType, Barretenberg } from '@aztec-foundation/bb.js'
import {
  CRS_CHUNK_BYTES,
  G1_POINT_BYTES,
  MIN_SRS_POINTS,
  PROVING_SETTINGS,
} from '../src/barretenberg/parameters.ts'

/**
 * Each circuit fits the SRS it proves with. Build-time circuit statistics use the pinned EVM
 * proof settings, without SRS downloads.
 */
export async function validateCircuitCapacity(
  circuits: ReadonlyMap<string, { bytes: Buffer; srsPoints: number }>,
) {
  for (const { srsPoints } of circuits.values())
    if (
      !Number.isSafeInteger(srsPoints) ||
      srsPoints < MIN_SRS_POINTS ||
      (srsPoints * G1_POINT_BYTES) % CRS_CHUNK_BYTES !== 0
    )
      throw new Error('SRS does not satisfy the pinned browser loader floor')
  const api = await Barretenberg.new({ backend: BackendType.Wasm, threads: 1, skipSrsInit: true })
  type Stats = { gates: number; dyadic: number }
  const stats: Record<string, Stats> = {}
  // Profiles sharing a published circuit receive the same Buffer from the asset table.
  const measured = new Map<Buffer, Stats>()
  try {
    for (const [name, { bytes, srsPoints }] of circuits) {
      let size = measured.get(bytes)
      if (!size) {
        const circuit = JSON.parse(bytes.toString('utf8')) as { bytecode: string }
        const result = await api.circuitStats({
          circuit: {
            name,
            bytecode: gunzipSync(Buffer.from(circuit.bytecode, 'base64')),
            verificationKey: new Uint8Array(),
          },
          includeGatesPerOpcode: false,
          settings: PROVING_SETTINGS,
        })
        size = { gates: result.numGates, dyadic: result.numGatesDyadic }
        measured.set(bytes, size)
      }
      if (size.dyadic > srsPoints) throw new Error(`Circuit exceeds its SRS: ${name}`)
      stats[name] = size
    }
    return stats
  } finally {
    await api.destroy()
  }
}
