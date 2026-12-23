import { urls } from 'virtual:ceremony-assets'
import { assetKey } from './keys.js'

export * as headers from './headers.js'

/** Exact fetch selected by the emitted graph; ranges distinguish requests to the same URL. */
export interface AssetRequest {
  url: string
  range?: string
  bytes?: number
  mime?: string
  /** Prefetched once the profile's other requests have arrived. */
  later?: true
  /** Bytes on the wire to a browser that accepts Brotli, for scheduling. */
  wire?: number
  /** A same-origin copy of exactly these bytes, which the root worker fetches instead. */
  mirror?: string
}

export type LocalAsset = {
  source: string
  mount: string
  /** The source's `sha256:<hex>` digest, which an HTTPS source requires. */
  sha256?: string
  member?: string
  headers: Readonly<Record<string, string>>
  bundledUrlModules?: readonly string[]
  /** Resolved built path injected per module by `assetPlugin`; undefined in tests. */
  url?: string
  isExternal?: false
  /** A profile that declares it so prefetches its other declared assets after it. */
  first?: true
}

export type ExternalAsset = {
  source: string
  isExternal: true
  range?: string
  bytes?: number
  fallback?: readonly string[]
  /** The response's `sha256:<hex>` digest; the build then serves a copy from the CCDP origin. */
  sha256?: string
}

export type Asset = LocalAsset | ExternalAsset

/**
 * Declare one archive mount, pinned to the release asset's digest as `gh release view` prints it.
 * Members select paths or wildcard matches resolved at build time.
 */
export function archive(source: string, mount: string, sha256: string) {
  return {
    member: (member: string, headers: LocalAsset['headers']): LocalAsset => ({
      source,
      mount,
      sha256,
      member,
      headers,
    }),
  }
}

/**
 * Declare an installed package file or a standalone download. An installed file publishes under a
 * hash of the bytes it serves; a standalone download publishes at its mount, so its mount must
 * change with its bytes. A download carries its digest; the lockfile pins an installed file.
 */
export function file(
  source: string,
  mount: string,
  headers: LocalAsset['headers'],
  sha256?: string,
): LocalAsset {
  return { source, mount, headers, ...(sha256 && { sha256 }) }
}

/**
 * Retain a native external loader URL and its request shape. With a pin, the build serves a copy
 * that the root worker fetches in its place; the loader still asks for the external URL.
 */
export function external(
  source: string,
  options: Omit<ExternalAsset, 'source' | 'isExternal'> = {},
): ExternalAsset {
  return { ...options, source, isExternal: true }
}

/** Resolve synchronously at the CCDP origin, or retain an external URL. Never fetches. */
export function assetUrl(asset: Asset): string {
  if (asset.isExternal) return asset.source
  const path = asset.url ?? urls[assetKey(asset)]
  if (!path) throw new Error('Missing built asset')
  return new URL(path, location.origin).href
}
