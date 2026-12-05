import type { Asset, LocalAsset } from '../assets/index.js'
import { proofAssets } from '../barretenberg/barretenberg.assets.js'
import {
  circuit,
  crs,
  verificationKey,
} from '../barretenberg/circuits/bearer-link/bearerLink.assets.js'
import { notaryAssets } from '../notary/notary.assets.js'
import { googleAssets } from './google/1/google.assets.js'
import type { PlatformId, SupportedCeremonyVersion } from './index.js'
import { telegramAssets } from './telegram/1/telegram.assets.js'

/** Every X/GitHub v1 resource: the proof engine, the notary client and the bearer-link circuit with its SRS. */
const notarizedAssets = [...proofAssets, ...crs, ...notaryAssets, circuit, verificationKey] as const

/** X's code lasts 25 s and waits only for the notary client, so it goes first. */
const first = (asset: LocalAsset): LocalAsset => ({ ...asset, first: true })

export const assetsByPlatform = {
  google: { 1: googleAssets },
  x: { 1: [...notaryAssets.map(first), ...proofAssets, ...crs, circuit, verificationKey] },
  github: { 1: notarizedAssets },
  telegram: { 1: telegramAssets },
} as const satisfies { [P in PlatformId]: { [V in SupportedCeremonyVersion<P>]: readonly Asset[] } }

/** Every released circuit (a JSON archive member) the build checks against the shared SRS capacity. */
export const circuits = [
  ...new Set(Object.values(assetsByPlatform).flatMap((versions) => Object.values(versions).flat())),
].filter((asset): asset is LocalAsset => !asset.isExternal && !!asset.member?.endsWith('.json'))
