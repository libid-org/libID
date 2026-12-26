import { isG1 } from './crs.js'
import { matchesPin, type PartialBody, sha256Hex, validateResponse } from './download.js'
import type { AssetRequest } from './index.js'
import { requestKey } from './keys.js'

const CACHE = 'libid-ceremony-assets-v1'
const PREFIX = '/__libid_ceremony_cache__/'

/** Cache Storage needs a 200. Reuse its body stream for the loader's 206 response. */
export function forRequest(stored: Response, spec: AssetRequest): Response {
  return spec.range ? new Response(stored.body, { status: 206, headers: stored.headers }) : stored
}

/** Ends when the last stored copy that was asked for has its sum. */
let lastSum: Promise<unknown> = Promise.resolve()

/** The SHA-256 of a stored copy. A copy is held whole while it is summed, so they take turns. */
function summed(stored: Response): Promise<string> {
  const sum = lastSum.then(async () =>
    sha256Hex(new Uint8Array(await stored.clone().arrayBuffer())),
  )
  lastSum = sum.catch(() => {})
  return sum
}

/** A validated stored copy, or undefined after evicting an invalid entry. */
async function cachedResponse(
  cache: Cache,
  key: string,
  spec: AssetRequest,
): Promise<Response | undefined> {
  const hit = await cache.match(key)
  if (!hit) return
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
    // The stored response itself answers: a browser can keep compiled code with it.
    if (spec.sha256 !== undefined && (await summed(hit)) !== spec.sha256)
      throw new Error('Cached asset does not match its pin')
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

/** Stop reading the larger cached G1 as soon as the shorter circuit's points are in hand. */
async function readPrefix(response: Response, size: number, length: number) {
  const reader = response.body?.getReader()
  if (!reader) return
  const bytes = new Uint8Array(size)
  let offset = 0
  try {
    while (offset < length) {
      const { value, done } = await reader.read()
      if (done) return
      const part = value.subarray(0, length - offset)
      bytes.set(part, offset)
      offset += part.length
    }
    return { bytes, from: offset, cached: true }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/** Cache Storage is optional. A miss can write back through the same handle used for lookup. */
export class AssetStorage {
  private opening?: Promise<Cache>
  /** Only a declared G1 file can seed another. */
  private readonly prefixes: (AssetRequest & { bytes: number })[]

  constructor(
    private readonly origin: string,
    allowed: readonly AssetRequest[],
  ) {
    this.prefixes = allowed.filter(isG1)
  }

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

  /**
   * The `specs` Cache Storage lacks; inaccessible storage lacks all of them. One listing answers
   * for every copy, where WebKit's `match` would load each whole body.
   */
  async unstored(specs: AssetRequest[]): Promise<AssetRequest[]> {
    if (!specs.length) return specs
    try {
      const cache = await this.openCache()
      const stored = new Set((await cache.keys()).map((key) => key.url))
      return specs.filter((spec) => !stored.has(this.storageKey(spec)))
    } catch {
      return specs
    }
  }

  /** Forget the stored copy of `spec`, so its next load fetches it. */
  async drop(spec: AssetRequest): Promise<void> {
    try {
      const cache = await this.openCache()
      await cache.delete(this.storageKey(spec))
    } catch {
      /* Without storage no copy serves the next load. */
    }
  }

  private async cachedPrefix(cache: Cache, spec: AssetRequest) {
    if (!isG1(spec)) return
    const other = this.prefixes.find((r) => r.bytes !== spec.bytes)
    if (!other) return
    const copy = await cachedResponse(cache, this.storageKey(other), other)
    if (!copy) return
    const prefix = await readPrefix(copy, spec.bytes, Math.min(spec.bytes, other.bytes))
    // A shorter seed is checked once the network supplies the rest.
    if (prefix && (prefix.from < spec.bytes || (await matchesPin(spec, prefix.bytes))))
      return prefix
    return null // A stored candidate was rejected before dispatch.
  }

  async lookup(spec: AssetRequest): Promise<{
    hit?: Response
    prefix?: PartialBody | null
    save?: (response: Response) => Promise<void>
  }> {
    const key = this.storageKey(spec)
    let cache: Cache | undefined
    let prefix: PartialBody | null | undefined
    try {
      cache = await this.openCache()
      const hit = await cachedResponse(cache, key, spec)
      if (hit) return { hit }
      prefix = await this.cachedPrefix(cache, spec)
    } catch {
      /* Storage denial does not disable fetching. */
    }
    if (!cache) return {}
    const store = cache
    return {
      prefix,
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
