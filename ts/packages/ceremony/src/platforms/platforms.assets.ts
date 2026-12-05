import type { Asset, LocalAsset } from '../assets/index.js'
import { proofAssets } from '../barretenberg/barretenberg.assets.js'
import {
  circuit,
  crs,
  verificationKey,
} from '../barretenberg/circuits/bearer-link/bearerLink.assets.js'
import { kosClient, type NotaryClient, otClients } from '../notary/notary.assets.js'
import { googleAssets } from './google/1/google.assets.js'
import type { PlatformId, SupportedCeremonyVersion } from './index.js'

/** X's code lasts 25 s and waits only for the notary client, so it goes first. */
const first = (asset: LocalAsset): LocalAsset => ({ ...asset, first: true })

/** Every profile with one notary client: X/GitHub add the proof engine and the bearer-link circuit with its SRS. */
const profilesWith = ({ assets: notary }: NotaryClient) =>
  ({
    google: { 1: googleAssets },
    x: { 1: [...notary.map(first), ...proofAssets, ...crs, circuit, verificationKey] },
    github: { 1: [...proofAssets, ...crs, ...notary, circuit, verificationKey] },
  }) as const satisfies {
    [P in PlatformId]: { [V in SupportedCeremonyVersion<P>]: readonly Asset[] }
  }

export const assetsByPlatform = profilesWith(kosClient)

/** The same profiles for a notary whose `/info` names an OT extension, with that extension's client. */
export const assetsByOt = Object.fromEntries(
  Object.entries(otClients).map(([ot, client]) => [ot, profilesWith(client)]),
)

/** Every released circuit (a JSON archive member) the build checks against the shared SRS capacity. */
export const circuits = [
  ...new Set(Object.values(assetsByPlatform).flatMap((versions) => Object.values(versions).flat())),
].filter((asset): asset is LocalAsset => !asset.isExternal && !!asset.member?.endsWith('.json'))
