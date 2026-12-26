import { urls } from 'virtual:ceremony-assets'
import { assetKey } from './keys.js'

export * as headers from './headers.js'

/** Exact fetch selected by the emitted graph; ranges distinguish requests to the same URL. */
export interface AssetRequest {
  url: string
  range?: string
  bytes?: number
  mime?: string
  /** The hex SHA-256 of the whole decoded file. */
  sha256?: string
  /** Prefetched once the profile's other requests have arrived. */
  later?: true
  /** Bytes on the wire to a browser that accepts Brotli, for scheduling. */
  wire?: number
}

export type Asset = {
  source: string
  mount: string
  /** The source's `sha256:<hex>` digest, which an HTTPS source requires. */
  sha256?: string
  /** The `bytes=<first>-<last>` of an HTTPS source to download; the published file holds them. */
  range?: string
  member?: string
  headers: Readonly<Record<string, string>>
  bundledUrlModules?: readonly string[]
  /** Resolved built path injected per module by `assetPlugin`; undefined in tests. */
  url?: string
  /** A profile that declares it so prefetches its other declared assets after it. */
  first?: true
}

/**
 * Declare one archive mount, pinned to the release asset's digest as `gh release view` prints it.
 * Members select paths or wildcard matches resolved at build time.
 */
export function archive(source: string, mount: string, sha256: string) {
  return {
    member: (member: string, headers: Asset['headers']): Asset => ({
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
 * change with its bytes. A download carries its digest, and can take just a `range` of its source;
 * the lockfile pins an installed file. Only the build fetches a source.
 */
export function file(
  source: string,
  mount: string,
  headers: Asset['headers'],
  sha256?: string,
  range?: string,
): Asset {
  return { source, mount, headers, ...(sha256 && { sha256 }), ...(range && { range }) }
}

/** Resolve synchronously at the CCDP origin. Never fetches. */
export function assetUrl(asset: Asset): string {
  const path = asset.url ?? urls[assetKey(asset)]
  if (!path) throw new Error('Missing built asset')
  return new URL(path, location.origin).href
}
