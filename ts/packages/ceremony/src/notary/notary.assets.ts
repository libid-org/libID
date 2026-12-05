import type { LocalAsset } from '../assets/index.js'
import * as assets from '../assets/index.js'
import { type NotaryOt, notaryOt } from './info.js'

// The asset plugin lowers each `archive(...).member('<literal>')` at build time, so every
// release spells out its own members.
const moduleHeaders = { ...assets.headers.immutable, ...assets.headers.javascript }
const wasmHeaders = { ...assets.headers.immutable, ...assets.headers.wasm }
const spawnHeaders = { ...assets.headers.immutable, ...assets.headers.executionWorker }

/** One notary release's browser bundle: the tlsn module, its WASM and the module's worker. */
const notaryClient = (module: LocalAsset, wasm: LocalAsset, spawn: LocalAsset) => ({
  module,
  wasm,
  assets: [module, wasm, spawn] as const,
})

export type NotaryClient = ReturnType<typeof notaryClient>

const kos = assets.archive(
  'https://github.com/libid-org/notary/releases/download/v0.7.0/tlsn-wasm-0.7.0.tar.gz',
  'tlsn/v0.7.0',
  'sha256:4fd772f68b8648855d8c361f836300f9a8f35aac081027d2e04f38e20b74e473',
)

const softspoken = assets.archive(
  'https://github.com/libid-org/notary/releases/download/v0.8.0-rc.1/tlsn-wasm-0.8.0-rc.1.tar.gz',
  'tlsn/v0.8.0-rc.1',
  'sha256:e39aebac4bfb434f0c66381290bbbfd925bd1c0d7ab8a6e9a8b23995b78ed3ad',
)

/** The client for a notary whose `/info` names no OT extension: Ferret bootstrapped with KOS. */
export const kosClient = notaryClient(
  kos.member('tlsn_wasm.js', moduleHeaders),
  kos.member('tlsn_wasm_bg.wasm', wasmHeaders),
  kos.member('snippets/web-spawn-*/js/spawn.js', spawnHeaders),
)

/** The client for each OT extension a notary's `/info` names as `ot`; the two cannot interoperate. */
export const otClients = {
  'softspoken-8': notaryClient(
    softspoken.member('tlsn_wasm.js', moduleHeaders),
    softspoken.member('tlsn_wasm_bg.wasm', wasmHeaders),
    softspoken.member('snippets/web-spawn-*/js/spawn.js', spawnHeaders),
  ),
} as const satisfies Record<NotaryOt, NotaryClient>

/** The browser bundle the notary speaks, by its `/info`. */
export const notaryClientFor = async (notaryAddress: string): Promise<NotaryClient> => {
  const ot = await notaryOt(notaryAddress)
  return ot ? otClients[ot] : kosClient
}

export const notaryAssets = kosClient.assets
