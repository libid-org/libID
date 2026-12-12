import type { Asset, LocalAsset } from '../assets/index.js'
import { profileKey } from '../assets/keys.js'
import { proofAssets } from '../barretenberg/barretenberg.assets.js'
import {
  circuit,
  crs,
  verificationKey,
} from '../barretenberg/circuits/bearer-link/bearerLink.assets.js'
import { notaryAssets } from '../notary/notary.assets.js'
import { googleAssets } from './google/1/google.assets.js'
import { type PlatformCeremony, type PlatformId, platforms } from './index.js'

/** Every X/GitHub v1 resource: the proof engine, the notary client and the bearer-link circuit with its SRS. */
const notarizedAssets = [...proofAssets, ...crs, ...notaryAssets, circuit, verificationKey] as const

/** X's code lasts 25 s and waits only for the notary client, so it goes first. */
const first = (asset: LocalAsset): LocalAsset => ({ ...asset, first: true })

type AssetSet = { [P in PlatformId]: PlatformCeremony<P>['assetSet'] }[PlatformId]

const assetSets = {
  google: googleAssets,
  notaryFirst: [...notaryAssets.map(first), ...proofAssets, ...crs, circuit, verificationKey],
  notarized: notarizedAssets,
} satisfies Record<AssetSet, readonly Asset[]>

/** Each catalog version selects a resource set. Only the build and tests import this table. */
export const profiles: Record<string, readonly Asset[]> = Object.fromEntries(
  Object.entries(platforms).flatMap(([platform, { versions }]) =>
    Object.entries<{ assetSet: AssetSet }>(versions).map(([version, { assetSet }]) => [
      profileKey(platform, version),
      assetSets[assetSet],
    ]),
  ),
)

/** Every released circuit (a JSON archive member) the build checks against the shared SRS capacity. */
export const circuits = [...new Set(Object.values(profiles).flat())].filter(
  (asset): asset is LocalAsset => !asset.isExternal && !!asset.member?.endsWith('.json'),
)
