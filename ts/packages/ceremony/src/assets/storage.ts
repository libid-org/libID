import { validateResponse } from './download.js'
import type { AssetRequest } from './index.js'
import { requestKey } from './keys.js'

const CACHE = 'libid-ceremony-assets-v1'
const PREFIX = '/__libid_ceremony_cache__/'

/** Cache Storage needs a 200. Reuse its body stream for the loader's 206 response. */
export function forRequest(stored: Response, spec: AssetRequest): Response {
  return spec.range ? new Response(stored.body, { status: 206, headers: stored.headers }) : stored
}

/** A validated stored copy, or undefined after evicting an invalid entry. */
async function cachedResponse(
  cache: Cache,
  key: string,
  spec: AssetRequest,
): Promise<Response | undefined> {
  const hit = await cache.match(key)
  if (!hit) return
  // Complete bodies were checked and length-tagged before cache.put; both ordinary and ranged
  // hits stream directly without rereading or copying the body.
  try {
    if (
      hit.redirected ||
      hit.type === 'opaque' ||
      hit.type === 'opaqueredirect' ||
      hit.status !== 200 ||
      hit.headers.has('content-encoding') ||
      (spec.bytes !== undefined && hit.headers.get('content-length') !== String(spec.bytes))
    )
      throw new Error('Invalid cached asset')
    const response = forRequest(hit, spec)
    validateResponse(response, spec)
    return response
  } catch {
    try {
      await cache.delete(key)
    } catch {
      /* Deletion failure does not disable fetching. */
    }
    return
  }
}

/** Cache Storage is optional. A miss can write back through the same handle used for lookup. */
export class AssetStorage {
  private opening?: Promise<Cache>

  constructor(private readonly origin: string) {}

  /** Coalesce concurrent `caches.open` calls without retaining a handle across cache deletion. */
  private openCache(): Promise<Cache> {
    if (!this.opening)
      this.opening = caches.open(CACHE).finally(() => {
        this.opening = undefined
      })
    return this.opening
  }

  /** The stored key includes both the exact URL and Range, as a same-origin synthetic URL. */
  private storageKey(spec: AssetRequest): string {
    return this.origin + PREFIX + encodeURIComponent(requestKey(spec))
  }

  /** On activation, retain the complete release graph; inaccessible storage never blocks fetching. */
  async reconcile(required: Iterable<AssetRequest>): Promise<void> {
    try {
      const keep = new Set(Array.from(required, (spec) => this.storageKey(spec)))
      const cache = await this.openCache()
      await Promise.all(
        (await cache.keys())
          .filter((key) => key.url.startsWith(this.origin + PREFIX) && !keep.has(key.url))
          .map((key) => cache.delete(key).catch(() => false)),
      )
    } catch {
      /* Cache maintenance is best effort, independent of ceremony readiness. */
    }
  }

  /** How many `specs` Cache Storage lacks; inaccessible storage lacks all of them. */
  async unstored(specs: AssetRequest[]): Promise<number> {
    if (!specs.length) return 0
    try {
      const cache = await this.openCache()
      const stored = new Set((await cache.keys()).map((key) => key.url))
      return specs.filter((spec) => !stored.has(this.storageKey(spec))).length
    } catch {
      return specs.length
    }
  }

  async lookup(spec: AssetRequest): Promise<{
    hit?: Response
    save?: (response: Response) => Promise<void>
  }> {
    const key = this.storageKey(spec)
    let cache: Cache | undefined
    try {
      cache = await this.openCache()
      const hit = await cachedResponse(cache, key, spec)
      if (hit) return { hit }
    } catch {
      /* Storage denial does not disable fetching. */
    }
    if (!cache) return {}
    const store = cache
    return {
      save: async (response) => {
        try {
          await store.put(key, response.clone())
        } catch {
          /* A valid response remains usable when storage is full. */
        }
      },
    }
  }
}
