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
import { telegramAssets } from './telegram/1/telegram.assets.js'

/** Only the notary client needs to arrive before a short-lived code is issued. */
const first = (asset: LocalAsset): LocalAsset => ({ ...asset, first: true })

type Version = { [P in PlatformId]: PlatformCeremony<P> }[PlatformId]

const assetSets = {
  google: () => googleAssets,
  telegram: () => telegramAssets,
  notarized(tokenFirst: boolean) {
    const backend = [...proofAssets, ...crs]
    const runtime = tokenFirst
      ? [...notaryAssets.map(first), ...backend]
      : [...backend, ...notaryAssets]
    return [...runtime, circuit, verificationKey]
  },
} satisfies Record<Version['assetSet'], (tokenFirst: boolean) => readonly Asset[]>

/** Each catalog version selects a resource set. Only the build and tests import this table. */
export const profiles: Record<string, readonly Asset[]> = Object.fromEntries(
  Object.entries(platforms).flatMap(([platform, { versions }]) =>
    Object.entries<Version>(versions).map(([version, { assetSet, tokenFirst }]) => [
      profileKey(platform, version),
      assetSets[assetSet](tokenFirst),
    ]),
  ),
)

/** Every released circuit (a JSON archive member) the build checks against the shared SRS capacity. */
export const circuits = [...new Set(Object.values(profiles).flat())].filter(
  (asset): asset is LocalAsset => !asset.isExternal && !!asset.member?.endsWith('.json'),
)
