import * as assets from '../assets/index.js'
import { G1_POINT_BYTES } from './parameters.js'

const wasmHeaders = { ...assets.headers.immutable, ...assets.headers.wasm }

export const acvm = assets.file(
  'npm:@noir-lang/acvm_js/web/acvm_js_bg.wasm',
  'noir/acvm_js_bg.wasm',
  wasmHeaders,
)

export const abi = assets.file(
  'npm:@noir-lang/noirc_abi/web/noirc_abi_wasm_bg.wasm',
  'noir/noirc_abi_wasm_bg.wasm',
  wasmHeaders,
)

export const bbWasm = {
  ...assets.file(
    'npm:@aztec-foundation/bb.js/dest/node/barretenberg_wasm/barretenberg-threads.wasm.gz',
    'bb/wasm/barretenberg-threads.wasm',
    { ...assets.headers.immutable, ...assets.headers.wasm },
  ),
  bundledUrlModules: [
    '@aztec-foundation/bb.js/dest/browser/barretenberg_wasm/fetch_code/browser/barretenberg-threads.js',
    '@aztec-foundation/bb.js/dest/browser/barretenberg_wasm/fetch_code/browser/barretenberg.js',
  ],
}

/** bb.js takes the unthreaded file name and appends `-threads` itself under shared memory. */
export const bbWasmPath = (): string => assets.assetUrl(bbWasm).replace(/-threads\.wasm$/, '.wasm')

// The BN254 SRS: leading compressed G1 points of Aztec's file and its G2 point. Only the build
// fetches Aztec's host. It publishes each file under its pin, and browsers load just these copies:
// the proof worker reads them itself, as bb.js's own loaders request Aztec's hosts.
const g1Range = (points: number) => `bytes=0-${points * G1_POINT_BYTES - 1}`

/** The G1 points the circuits use, by count; each mount names its pin. */
const G1: Readonly<Record<number, assets.Asset>> = {
  [2 ** 17]: assets.file(
    'https://crs.aztec-cdn.foundation/g1_compressed.dat',
    'crs/fad8203ae1fd103658d4bb33b2b4cf126a28352b5de4684737cff23cc15fb94b/g1_compressed.dat',
    assets.headers.immutable,
    'sha256:fad8203ae1fd103658d4bb33b2b4cf126a28352b5de4684737cff23cc15fb94b',
    g1Range(2 ** 17),
  ),
  [2 ** 18]: assets.file(
    'https://crs.aztec-cdn.foundation/g1_compressed.dat',
    'crs/5107a7926d504236331b4872b7218a1ca18921b5358d894822576e1aeb684934/g1_compressed.dat',
    assets.headers.immutable,
    'sha256:5107a7926d504236331b4872b7218a1ca18921b5358d894822576e1aeb684934',
    g1Range(2 ** 18),
  ),
}

const g2 = assets.file(
  'https://crs.aztec-cdn.foundation/g2.dat',
  'crs/01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f/g2.dat',
  assets.headers.immutable,
  'sha256:01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f',
)

/** The BN254 SRS of a circuit sized `points`: that many compressed G1 points, and G2. */
export const srs = (points: number) => {
  const g1 = G1[points]
  if (!g1) throw new Error(`No pinned G1 range of ${points} points`)
  return [g1, g2] as const
}

/** The proving code every circuit shares; each circuit declares its own SRS. */
export const proofAssets = [acvm, abi, bbWasm] as const
