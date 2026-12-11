import { readBody } from '../response.js'
import type { AssetRequest } from './index.js'
import { requestKey } from './keys.js'

const CACHE = 'libid-ceremony-assets-v1'
/** A pause is left out when the profile's remaining downloads would finish sooner than this. */
export const PAUSE_WORTH_MS = 1000
const PREFIX = '/__libid_ceremony_cache__/'
/** A retrieval the network drops is tried this many more times, the nth after n seconds. */
export const NETWORK_RETRIES = 2
const RETRY_DELAY_MS = 1000

/** Validate status and exposed metadata before accepting an asset response. */
function validateResponse(
  response: Response,
  spec: AssetRequest,
  status = spec.range ? 206 : 200,
): void {
  if (
    response.redirected ||
    response.type === 'opaque' ||
    response.type === 'opaqueredirect' ||
    response.status !== status
  )
    throw new Error('Invalid asset response')
  if (spec.mime && response.headers.get('content-type')?.split(';')[0].trim() !== spec.mime)
    throw new Error('Invalid asset media type')
  const range = response.headers.get('content-range')
  if (range) validateContentRange(range, spec)
  // A CORS response hides Content-Encoding, so its length may be the encoded one; the body
  // read still bounds the decoded bytes.
  const length = response.headers.get('content-length')
  if (
    length !== null &&
    (!/^[0-9]+$/.test(length) || (spec.bytes !== undefined && Number(length) !== spec.bytes)) &&
    !response.headers.has('content-encoding') &&
    response.type !== 'cors'
  )
    throw new Error('Unexpected asset size')
}

/** A returned range matches the requested one; a known complete length covers the declared size. */
function validateContentRange(range: string, spec: AssetRequest): void {
  const match = /^bytes ([0-9]+-[0-9]+)\/([1-9][0-9]*|\*)$/.exec(range)
  if (!match || (spec.range && spec.range !== `bytes=${match[1]}`))
    throw new Error('Unexpected asset range')
  if (spec.bytes !== undefined && match[2] !== '*' && BigInt(match[2]) < BigInt(spec.bytes))
    throw new Error('Invalid asset total')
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
    const response = spec.range
      ? new Response(hit.body, { status: 206, headers: hit.headers })
      : hit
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

/** A resumed retrieval was answered with anything but the exact remaining bytes it asked for. */
class ResumeRefused extends Error {}

/** A resumed answer holds exactly the bytes from `from` to the end of a whole copy, unencoded. */
function remainder(response: Response, spec: AssetRequest, from: number): boolean {
  return (
    !response.redirected &&
    response.status === 206 &&
    (!spec.mime || response.headers.get('content-type')?.split(';')[0].trim() === spec.mime) &&
    !response.headers.has('content-encoding') &&
    response.headers.get('content-range') === `bytes ${from}-${spec.bytes! - 1}/${spec.bytes}`
  )
}

/**
 * Validate and bound a fetched body; stored headers describe the decoded bytes. With `into`, a
 * nonzero `from` continues a paused retrieval in the same buffer.
 */
async function fetchedBody(
  received: Response,
  spec: AssetRequest,
  onRead: (length: number) => void,
  into?: { bytes: Uint8Array<ArrayBuffer>; from: number },
): Promise<{ bytes: Uint8Array<ArrayBuffer>; headers: Headers }> {
  const resumed = !!into?.from
  if (resumed && !remainder(received, spec, into!.from)) {
    await received.body?.cancel().catch(() => {})
    throw new ResumeRefused()
  }
  // A mirror holds exactly the requested range, so it answers whole.
  if (!resumed) validateResponse(received, spec, spec.mirror ? 200 : undefined)
  const bytes = await readBody(
    received,
    spec.bytes ?? Number.MAX_SAFE_INTEGER,
    spec.bytes !== undefined,
    onRead,
    into,
  )
  if (spec.bytes !== undefined && bytes.length !== spec.bytes)
    throw new Error('Incomplete asset body')
  const headers = new Headers(received.headers)
  headers.delete('content-encoding')
  // The stored copy describes the whole bytes, as an unpaused retrieval's does.
  if (resumed) headers.delete('content-range')
  headers.set('content-length', String(bytes.length))
  return { bytes, headers }
}

/**
 * The buffer a retrieval reads into when its source can continue it: a mirror of known size on
 * this origin, served unencoded with ranges. Other assets start over: Cloudflare answers their
 * precompressed copies whole.
 */
function resumable(
  spec: AssetRequest,
  origin: string,
): { bytes: Uint8Array<ArrayBuffer>; from: number } | undefined {
  if (spec.bytes === undefined || !spec.mirror) return
  if (new URL(spec.mirror, origin).origin !== origin) return
  return { bytes: new Uint8Array(spec.bytes), from: 0 }
}

/** The Range a retrieval asks for: the rest of its copy after `from` bytes, else its own range. */
function rangeFrom(spec: AssetRequest, from: number): string | undefined {
  if (from) return `bytes=${from}-${spec.bytes! - 1}`
  return spec.mirror ? undefined : spec.range
}

/** Where a load's bytes come from: stored bytes, or a network retrieval (possibly joined). */
export type AssetSource = 'cache' | 'network'

interface PendingLoad {
  dispatched: Promise<AssetSource>
  response: Promise<Response>
  complete: Promise<void>
  /** A cache lookup, a network retrieval, then a settled response while persistence finishes. */
  stage: () => 'lookup' | 'retrieving' | 'settled'
  /** Start a fetch still waiting for `after`. */
  release: () => void
  /** Stop the retrieval, keeping the bytes it holds, until `resume`; a settled load ignores it. */
  pause: () => void
  /** Continue a paused retrieval from the bytes it holds, where its source answers ranges. */
  resume: () => void
  /** Decoded body bytes received so far. */
  read: () => number
  /** When the first network fetch started (`performance.now()`), if one has. */
  started: () => number | undefined
}

/** When a network retrieval started and settled (`performance.now()`). */
type Span = { started: number; settled: number }
type Running = { spec: AssetRequest; load: PendingLoad }
type Done = { spec: AssetRequest; span: Span }

/**
 * Whether the wire bytes `running` still lack arrive within `PAUSE_WORTH_MS` at the rate the
 * wave has carried so far. Settled retrievals count when they overlapped the running ones.
 */
function shortTail(running: readonly Running[], done: readonly Done[]): boolean {
  let first = Math.min(...running.map(({ load }) => load.started() ?? Infinity))
  if (!Number.isFinite(first)) return false
  const overlapping = done.filter(({ span }) => span.settled >= first)
  first = Math.min(first, ...overlapping.map(({ span }) => span.started))
  let remaining = 0
  let carried = 0
  for (const { spec, load } of running) {
    if (spec.wire === undefined || !spec.bytes) return false
    const part = Math.min(load.read() / spec.bytes, 1)
    remaining += (1 - part) * spec.wire
    carried += part * spec.wire
  }
  for (const { spec } of overlapping) {
    if (spec.wire === undefined) return false
    carried += spec.wire
  }
  const elapsed = performance.now() - first
  return carried > 0 && elapsed > 0 && (remaining / carried) * elapsed <= PAUSE_WORTH_MS
}

/** Single-flight delivery of immutable bytes. Storage failure falls back to the same fetch. */
export class AssetCache {
  private readonly pending = new Map<string, PendingLoad>()
  /** When each network retrieval started and settled, so a pause counts settled ones' bytes. */
  private readonly fetched = new Map<string, Span>()
  /** Requests of a taken pause: a retrieval started for one waits for its `resume`. */
  private readonly holding = new Map<string, PromiseWithResolvers<void>>()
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

  /**
   * Settle the running network retrievals of `specs`. `pending` counts them; `missing` counts
   * specs neither loading nor stored, such as a retrieval lost with a stopped worker.
   */
  async remaining(specs: Iterable<AssetRequest>): Promise<{ pending: number; missing: number }> {
    const retrieving: PendingLoad[] = []
    const lookups: PendingLoad[] = []
    const idle: AssetRequest[] = []
    for (const spec of specs) {
      const load = this.pending.get(requestKey(spec))
      if (!load) idle.push(spec)
      else if (load.stage() === 'retrieving') retrieving.push(load)
      else if (load.stage() === 'lookup') lookups.push(load)
    }
    const [missing, sources] = await Promise.all([
      this.unstored(idle),
      Promise.all(lookups.map((load) => load.dispatched)),
    ])
    for (let i = 0; i < lookups.length; i++)
      if (sources[i] === 'network') retrieving.push(lookups[i])
    await Promise.all(retrieving.map((load) => load.response.catch(() => {})))
    return { pending: retrieving.length, missing }
  }

  /**
   * Decoded bytes of `specs` received so far; a settled, stored or never requested spec counts
   * whole. It measures the progress of a wave whose arrival `remaining` awaits.
   */
  received(specs: Iterable<AssetRequest>): number {
    let bytes = 0
    for (const spec of specs) {
      const load = this.pending.get(requestKey(spec))
      bytes += !load || load.stage() === 'settled' ? (spec.bytes ?? 0) : load.read()
    }
    return bytes
  }

  /** How many `specs` Cache Storage lacks; inaccessible storage lacks all of them. */
  private async unstored(specs: AssetRequest[]): Promise<number> {
    if (!specs.length) return 0
    try {
      const cache = await this.openCache()
      const stored = new Set((await cache.keys()).map((key) => key.url))
      return specs.filter((spec) => !stored.has(this.storageKey(spec))).length
    } catch {
      return specs.length
    }
  }

  /**
   * Ensure one URL/range entry is stored or fetching, without cloning or reading a cached body.
   * Joins any running flight for the same URL/range; a miss starts the same single-flight fetch
   * that `load` can join.
   */
  prefetch(
    spec: AssetRequest,
    after?: Promise<unknown>,
  ): { dispatched: Promise<AssetSource>; received: Promise<void>; complete: Promise<void> } {
    const load = this.flight(spec, after)
    // An unordered prefetch, such as another profile's, needs the asset now.
    if (!after) {
      load.release()
      this.resume([spec])
    }
    return {
      dispatched:
        load.stage() === 'settled' ? Promise.resolve<AssetSource>('cache') : load.dispatched,
      received: load.response.then(
        () => {},
        () => {},
      ),
      complete: load.complete,
    }
  }

  /**
   * Join one URL/range fetch, with an independently consumable response for each caller.
   * `dispatched` acknowledges a cache hit or a fetch invoked or queued, allowing OAuth
   * navigation, and names the source; a joiner shares the first caller's, or `cache` once its
   * bytes arrived.
   * `response` validates the body before delivery; `complete` keeps the worker and pending
   * entry alive through best-effort cache persistence, without delaying delivery.
   */
  load(spec: AssetRequest) {
    // A paused flight stays paused: its release, or the profile's next dispatch, continues it.
    return this.share(this.flight(spec))
  }

  /**
   * Stop the unsettled retrievals of `specs`, keeping their bytes, unless what remains would
   * arrive within `PAUSE_WORTH_MS` at the link's observed rate. Both count bytes on the wire
   * (`wire`): what these retrievals carried, settled ones included, since the first of them
   * started. A spec without `wire`, or a wave with nothing fetching yet, pauses. A taken pause
   * also holds a retrieval of `specs` that starts later, such as one the Worker lost; a stored
   * copy is still served at once. Returns whether it took the pause.
   */
  pause(specs: Iterable<AssetRequest>): boolean {
    const all = Array.from(specs)
    const running: Running[] = []
    const done: Done[] = []
    for (const spec of all) {
      const key = requestKey(spec)
      const load = this.pending.get(key)
      const span = this.fetched.get(key)
      if (load && load.stage() !== 'settled') running.push({ spec, load })
      else if (span) done.push({ spec, span })
    }
    if (shortTail(running, done)) return false
    for (const spec of all) {
      const key = requestKey(spec)
      if (!this.holding.has(key)) this.holding.set(key, Promise.withResolvers<void>())
    }
    for (const { load } of running) load.pause()
    return true
  }

  /** Continue the paused retrievals of `specs` from the bytes they hold, and lift their hold. */
  resume(specs: Iterable<AssetRequest>): void {
    for (const spec of specs) {
      const key = requestKey(spec)
      this.holding.get(key)?.resolve()
      this.holding.delete(key)
      this.pending.get(key)?.resume()
    }
  }

  /**
   * Return the existing flight for `spec` or start one backed by Cache Storage then `fetch`. A
   * miss waits for `after`, or a prefetch without one, before fetching, already dispatched and
   * retrieving.
   */
  private flight(spec: AssetRequest, after?: Promise<unknown>): PendingLoad {
    const key = requestKey(spec)
    const existing = this.pending.get(key)
    if (existing) return existing
    const dispatched = Promise.withResolvers<AssetSource>()
    let stage: ReturnType<PendingLoad['stage']> = 'lookup'
    let read = 0
    let writing = Promise.resolve()
    const held = Promise.withResolvers<void>()
    let paused: PromiseWithResolvers<void> | undefined
    let running: AbortController | undefined
    let started: number | undefined
    const response = (async () => {
      const cacheKey = this.storageKey(spec)
      let cache: Cache | undefined
      try {
        cache = await this.openCache()
        const hit = await cachedResponse(cache, cacheKey, spec)
        if (hit) {
          dispatched.resolve('cache')
          return hit
        }
      } catch {
        /* Storage denial does not disable fetching. */
      }
      stage = 'retrieving'
      dispatched.resolve('network')
      if (after) await Promise.race([after, held.promise])
      const hold = this.holding.get(key)
      // Awaited only when held: `dispatched` means the fetch is already invoked.
      if (hold) await hold.promise
      const source = spec.mirror ?? spec.url
      const into = resumable(spec, this.origin)
      let body: Awaited<ReturnType<typeof fetchedBody>> | undefined
      let retries = 0
      while (!body) {
        while (paused) await paused.promise
        const controller = new AbortController()
        running = controller
        read = into ? read : 0
        if (into) into.from = read
        const range = rangeFrom(spec, read)
        started ??= performance.now()
        try {
          const received = await fetch(source, {
            credentials: 'omit',
            mode: 'cors',
            redirect: 'error',
            headers: range ? { Range: range } : {},
            cache: 'force-cache',
            signal: controller.signal,
          })
          body = await fetchedBody(received, spec, (length) => (read = length), into)
        } catch (error) {
          if (error instanceof ResumeRefused) read = 0
          // A pause aborted it: wait for the resume, then continue from the bytes held.
          else if (controller.signal.aborted) continue
          // The network dropping it (a TypeError) is tried again, from the bytes held where its
          // source answers ranges; a response the build refuses is not.
          else if (error instanceof TypeError && retries < NETWORK_RETRIES)
            await new Promise((resolve) => setTimeout(resolve, ++retries * RETRY_DELAY_MS))
          else throw error
        }
      }
      this.fetched.set(key, { started: started ?? 0, settled: performance.now() })
      const { bytes, headers } = body
      const stored = new Response(bytes, { headers })
      // A valid response remains usable when storage is full.
      if (cache) writing = cache.put(cacheKey, stored.clone()).catch(() => {})
      return spec.range ? new Response(bytes, { status: 206, headers }) : stored
    })().finally(() => {
      stage = 'settled'
      dispatched.resolve('network')
    })
    const complete = response
      .catch(() => {})
      .then(() => writing)
      .finally(() => {
        this.pending.delete(key)
      })
    const load: PendingLoad = {
      dispatched: dispatched.promise,
      response,
      complete,
      stage: () => stage,
      release: () => held.resolve(),
      pause: () => {
        if (stage === 'settled' || paused) return
        paused = Promise.withResolvers<void>()
        running?.abort()
      },
      resume: () => {
        paused?.resolve()
        paused = undefined
      },
      read: () => read,
      started: () => started,
    }
    this.pending.set(key, load)
    return load
  }

  private share({ dispatched, response, complete, stage }: PendingLoad) {
    return {
      dispatched: stage() === 'settled' ? Promise.resolve<AssetSource>('cache') : dispatched,
      response: response.then((r) => r.clone()),
      complete,
    }
  }
}
