import * as assets from '../assets/index.js'
import { G1_POINT_BYTES, G2_BYTES } from './parameters.js'

const wasmHeaders = { ...assets.headers.immutable, ...assets.headers.wasm }

export const acvm = assets.file(
  'npm:@noir-lang/acvm_js/web/acvm_js_bg.wasm',
  'noir/{version}/acvm_js_bg.wasm',
  wasmHeaders,
)

export const abi = assets.file(
  'npm:@noir-lang/noirc_abi/web/noirc_abi_wasm_bg.wasm',
  'noir/{version}/noirc_abi_wasm_bg.wasm',
  wasmHeaders,
)

export const bbWasm = {
  ...assets.file(
    'npm:@aztec-foundation/bb.js/dest/node/barretenberg_wasm/barretenberg-threads.wasm.gz',
    'bb/{version}/wasm/barretenberg-threads.wasm',
    { ...assets.headers.immutable, ...assets.headers.wasm },
  ),
  bundledUrlModules: [
    '@aztec-foundation/bb.js/dest/browser/barretenberg_wasm/fetch_code/browser/barretenberg-threads.js',
    '@aztec-foundation/bb.js/dest/browser/barretenberg_wasm/fetch_code/browser/barretenberg.js',
  ],
}

/** bb.js takes the unthreaded file name and appends `-threads` itself under shared memory. */
export const bbWasmPath = (): string => assets.assetUrl(bbWasm).replace(/-threads\.wasm$/, '.wasm')

// bb.js 6.0.0 CRS loaders take no base URL and fetch Aztec's CDN. Keep these external
// and matched to its native URLs/ranges; build/loaders.test.ts observes real loaders. The pins
// let the build serve the same bytes from the CCDP origin, which the root worker fetches
// instead: on the connection the rest of the profile already uses.
const crsFile = (name: string, sha256: string, request: { range: string } | { bytes: number }) =>
  assets.external(`https://crs.aztec-cdn.foundation/${name}`, {
    fallback: [`https://crs.aztec-labs.com/${name}`],
    sha256,
    ...request,
  })

/** Pins of the G1 ranges the circuits use, by point count. */
const G1_PINS: Readonly<Record<number, string>> = {
  [2 ** 17]: 'sha256:fad8203ae1fd103658d4bb33b2b4cf126a28352b5de4684737cff23cc15fb94b',
  [2 ** 18]: 'sha256:5107a7926d504236331b4872b7218a1ca18921b5358d894822576e1aeb684934',
}
const G2_PIN = 'sha256:01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f'

/** The BN254 SRS of a circuit sized `points`: that many compressed G1 points, and G2. */
export const srs = (points: number) => {
  const g1 = G1_PINS[points]
  if (!g1) throw new Error(`No pinned G1 range of ${points} points`)
  return [
    crsFile('g1_compressed.dat', g1, { range: `bytes=0-${points * G1_POINT_BYTES - 1}` }),
    crsFile('g2.dat', G2_PIN, { bytes: G2_BYTES }),
  ] as const
}

/** The proving code every circuit shares; each circuit declares its own SRS. */
export const proofAssets = [acvm, abi, bbWasm] as const
