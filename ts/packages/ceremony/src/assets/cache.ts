import { type CrsObservation, type CrsReport, isG1 } from './crs.js'
import { Download, Stalled } from './download.js'
import type { AssetRequest } from './index.js'
import { requestKey } from './keys.js'
import { AssetStorage, forRequest } from './storage.js'

/** A pause is left out when the profile's remaining downloads would finish sooner than this. */
export const PAUSE_WORTH_MS = 1000

/** Where a load's bytes come from: stored bytes, or a network retrieval (possibly joined). */
export type AssetSource = 'cache' | 'network'

type Outcome = 'received' | 'failed' | 'stalled'
export type StallObserver = (
  spec: AssetRequest,
  error: Stalled,
  retry?: Promise<Outcome>,
) => Promise<void>

interface PendingLoad {
  spec: AssetRequest
  crs?: CrsObservation
  dispatched: Promise<AssetSource>
  received: Promise<Outcome>
  retry?: Promise<Outcome>
  replacement?: PendingLoad
  read: () => Promise<Response>
  complete: Promise<void>
  /**
   * A cache lookup, which can wait for another G1 size to be stored, a network retrieval, then a
   * settled response while persistence finishes.
   */
  stage: () => 'lookup' | 'retrieving' | 'settled'
  download: Download
}

/** Joiners can read settled bytes immediately, even while storage is still writing. */
function source(load: PendingLoad): Promise<AssetSource> {
  return load.stage() === 'settled' ? Promise.resolve('cache') : load.dispatched
}

/** When a network retrieval started and settled (`performance.now()`). */
type Span = { started: number; settled: number }
type Running = { spec: AssetRequest; download: Download }
type Done = { spec: AssetRequest; span: Span }

/**
 * Whether the wire bytes `running` still lack arrive within `PAUSE_WORTH_MS` at the rate the
 * wave has carried so far. Settled retrievals count when they overlapped the running ones.
 */
function shortTail(running: readonly Running[], done: readonly Done[]): boolean {
  let first = Math.min(...running.map(({ download }) => download.started ?? Infinity))
  if (!Number.isFinite(first)) return false
  const overlapping = done.filter(({ span }) => span.settled >= first)
  first = Math.min(first, ...overlapping.map(({ span }) => span.started))
  let remaining = 0
  let carried = 0
  for (const { spec, download } of running) {
    if (spec.wire === undefined || !spec.bytes) return false
    const part = Math.min(download.read / spec.bytes, 1)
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
  private readonly holding = new Set<string>()
  private readonly storage: AssetStorage

  constructor(
    private readonly origin: string,
    allowed: readonly AssetRequest[] = [],
    private readonly onStall?: StallObserver,
  ) {
    this.storage = new AssetStorage(origin, allowed)
  }

  reconcile(required: Iterable<AssetRequest>): Promise<void> {
    return this.storage.reconcile(required)
  }

  /**
   * Settle the running network retrievals of `specs`. `pending` counts them; `missing` counts
   * failed retrievals and specs neither loading nor stored, including work lost on Worker stop.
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
    const [unstored, sources] = await Promise.all([
      this.storage.unstored(idle),
      Promise.all(lookups.map((load) => load.dispatched)),
    ])
    for (let i = 0; i < lookups.length; i++)
      if (sources[i] === 'network') retrieving.push(lookups[i])
    const outcomes = await Promise.all(retrieving.map((load) => load.received))
    // Observe any bounded recovery too, without holding the first-wave gate or waiting for storage.
    if (outcomes.includes('stalled')) await Promise.all(retrieving.map((load) => load.retry))
    return {
      pending: retrieving.length,
      missing: unstored.length + outcomes.filter((outcome) => outcome !== 'received').length,
    }
  }

  /** The `specs` without a stored copy, told without opening any. */
  unstored(specs: AssetRequest[]): Promise<AssetRequest[]> {
    return this.storage.unstored(specs)
  }

  /**
   * Ensure one URL/range entry is stored or fetching, without reading an exact hit.
   * Joins any running flight for the same URL/range; a miss starts the same single-flight fetch
   * that `load` can join.
   */
  prefetch(spec: AssetRequest, later = false) {
    // A prefetch of anything but a later request, such as another profile's, needs the asset now.
    if (!later) this.resume([spec])
    const load = this.flight(spec)
    const { download } = load
    if (isG1(spec)) load.crs ??= {}
    return {
      crs: load.crs,
      dispatched: source(load),
      received: load.received,
      retry: () => load.retry,
      watch: () => download.watch(),
      progress: () => download.read,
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
    // A paused flight stays paused until release, expiry or another profile's prefetch.
    const load = this.flight(spec)
    return {
      dispatched: source(load),
      response: load.read(),
      complete: load.complete,
    }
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
      if (load && load.stage() !== 'settled') running.push({ spec, download: load.download })
      else if (span) done.push({ spec, span })
    }
    if (shortTail(running, done)) return false
    for (const spec of all) this.holding.add(requestKey(spec))
    for (const { download } of running) download.pause()
    return true
  }

  /** Continue the paused retrievals of `specs` from the bytes they hold, and lift their hold. */
  resume(specs: Iterable<AssetRequest>): void {
    for (const spec of specs) {
      const key = requestKey(spec)
      this.holding.delete(key)
      this.pending.get(key)?.download.resume()
    }
  }

  /**
   * Return the existing flight for `spec` or start one backed by Cache Storage then `fetch`. A
   * miss held by a pause is already dispatched and retrieving. A G1 miss looks again once another
   * size arriving meanwhile is stored, unless a pause holds that one.
   */
  private flight(spec: AssetRequest, retry = false): PendingLoad {
    const key = requestKey(spec)
    const existing = this.pending.get(key)
    if (existing) return existing
    const dispatched = Promise.withResolvers<AssetSource>()
    let stage: ReturnType<PendingLoad['stage']> = 'lookup'
    const download = new Download()
    if (this.holding.has(key)) download.pause()
    let writing: Promise<void> | undefined
    let source: CrsReport['crs-source'] = 'full'
    const response = (async () => {
      let found = await this.storage.lookup(spec)
      let other = !found.hit && found.prefix === undefined && found.save && this.arriving(spec)
      if (other) {
        dispatched.resolve('network')
        other.download.watch()
        // Follow its own stall retry; stop at a pause of whichever download runs.
        let outcome: Outcome | 'held' = 'stalled'
        while (outcome === 'stalled' && other) {
          const held = other.download.held().then(() => 'held' as const)
          outcome = await Promise.race([other.received, held])
          if (outcome === 'stalled') other = other.replacement
        }
        if (outcome === 'received') {
          await other!.complete
          found = await this.storage.lookup(spec)
        }
      }
      const { hit, prefix, save } = found
      if (hit) {
        source = 'exact'
        dispatched.resolve('cache')
        return hit
      }
      let stored: Response
      if (prefix && prefix.from === spec.bytes) {
        source = 'prefix'
        dispatched.resolve('cache')
        stored = new Response(prefix.bytes, {
          headers: {
            'Content-Length': String(prefix.from),
            'Content-Type': spec.mime ?? 'application/octet-stream',
          },
        })
      } else {
        stage = 'retrieving'
        dispatched.resolve('network')
        const { bytes, headers } = await download.run(spec, this.origin, prefix ?? undefined)
        if (prefix !== undefined) source = download.reused ? 'suffix' : 'fallback'
        this.fetched.set(key, { started: download.started!, settled: performance.now() })
        stored = new Response(bytes, { headers })
      }
      // Save clones synchronously before a ranged reply takes the remaining stream.
      writing = save?.(stored)
      return forRequest(stored, spec)
    })()
    const remove = () => {
      if (this.pending.get(key) === load) this.pending.delete(key)
    }
    // Stop admitting readers before handing out the original body. Only a pending write
    // keeps this entry open for late joiners, who also need an independent clone.
    let replacement: PendingLoad | undefined
    let readers = 0
    let reported: Promise<void> | undefined
    const settle = (outcome: Outcome, stall?: Stalled) => {
      stage = 'settled'
      dispatched.resolve('network')
      if (!writing) remove()
      if (stall) {
        // Retry once, also during consent; waiting and later readers share the retry.
        if (!retry) {
          replacement = this.flight(spec, true)
          replacement.download.watch()
          replacement.crs = load.crs
          load.replacement = replacement
          load.retry = replacement.received
        }
        reported = this.onStall?.(spec, stall, load.retry).catch(() => {})
      }
      if (load.crs && spec.bytes) {
        const { reused, started } = download
        // A stall retry's report adds the stalled flight's attempts and bytes.
        const stalled = load.crs.report
        const attempts = download.attempts + (stalled?.['crs-attempts'] ?? 0)
        load.crs.report = {
          'crs-source': outcome === 'received' ? source : 'failed',
          'crs-size': spec.bytes,
          'crs-reused-bytes': outcome !== 'received' ? 0 : download.attempts ? reused : spec.bytes,
          'crs-fetch-bytes': download.fetched + (stalled?.['crs-fetch-bytes'] ?? 0),
          'crs-attempts': attempts,
          ...(!attempts && { 'crs-transfer-bytes': 0 }),
        }
        if (started !== undefined)
          load.crs.timing = {
            url: new URL(spec.url, this.origin).href,
            // A stall retry keeps the stalled attempt in the Resource Timing window.
            start: load.crs.timing?.start ?? started,
            end: performance.now(),
          }
      }
      download.read = outcome === 'received' ? (spec.bytes ?? download.read) : 0
      return outcome
    }
    const received = response.then(
      () => settle('received'),
      (error) => (error instanceof Stalled ? settle('stalled', error) : settle('failed')),
    )
    const load: PendingLoad = {
      spec,
      dispatched: dispatched.promise,
      received,
      complete: received.then(async () => {
        await (replacement?.complete ?? writing?.finally(remove))
        await reported
      }),
      read: () => {
        readers++
        return response.then(
          (r) => {
            readers--
            return readers === 0 && !writing ? r : r.clone()
          },
          (error) => {
            if (replacement) return replacement.read()
            throw error
          },
        )
      },
      stage: () => stage,
      download,
    }
    this.pending.set(key, load)
    return load
  }

  /**
   * A retrieval of the other G1 size, which storage can reuse, past its own lookup, so never one
   * waiting on `spec`. A paused one is skipped, as watching it would arm its clock on resume with
   * nothing waiting.
   */
  private arriving(spec: AssetRequest): PendingLoad | undefined {
    if (!isG1(spec)) return
    for (const load of this.pending.values()) {
      if (load.stage() === 'lookup' || load.download.isPaused) continue
      if (isG1(load.spec) && load.spec.bytes !== spec.bytes) return load
    }
  }
}
