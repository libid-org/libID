import type { CrsObservation, CrsReport } from './crs.js'
import { Download, Stalled } from './download.js'
import type { AssetRequest } from './index.js'
import { requestKey } from './keys.js'
import { AssetStorage, forRequest } from './storage.js'

/** A pause is left out when the profile's remaining downloads would finish sooner than this. */
export const PAUSE_WORTH_MS = 1000

/** Where a load's bytes come from: stored bytes, or a network retrieval (possibly joined). */
export type AssetSource = 'cache' | 'network'

type Outcome = 'received' | 'failed' | 'stalled'
type Recovery = Promise<{ outcome: Outcome; resumed: boolean }>
export type StallObserver = (spec: AssetRequest, error: Stalled, retry?: Recovery) => Promise<void>

interface PendingLoad {
  crs?: CrsObservation
  dispatched: Promise<AssetSource>
  received: Promise<Outcome>
  retry?: Recovery
  read: () => Promise<Response>
  complete: Promise<void>
  /** A cache lookup, a network retrieval, then a settled response while persistence finishes. */
  stage: () => 'lookup' | 'retrieving' | 'settled'
  /** Start a fetch still waiting for `after`. */
  release?: () => void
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
    const [missing, sources] = await Promise.all([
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
      missing: missing + outcomes.filter((outcome) => outcome !== 'received').length,
    }
  }

  /**
   * Ensure one URL/range entry is stored or fetching, without reading an exact hit.
   * Joins any running flight for the same URL/range; a miss starts the same single-flight fetch
   * that `load` can join.
   */
  prefetch(spec: AssetRequest, after?: Promise<unknown>) {
    const load = this.flight(spec, after)
    // An unordered prefetch, such as another profile's, needs the asset now.
    if (!after) this.startNow(spec, load)
    const { download } = load
    if (spec.mirror && spec.bytes && spec.url.endsWith('/g1_compressed.dat')) load.crs ??= {}
    return {
      crs: load.crs,
      dispatched: source(load),
      received: load.received,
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
    // A paused flight stays paused until release, expiry or another client's demand.
    const load = this.flight(spec)
    return {
      dispatched: source(load),
      response: load.read(),
      complete: load.complete,
      startNow: () => this.startNow(spec, load),
    }
  }

  /** A late client lookup can only release the flight that client actually joined. */
  private startNow(spec: AssetRequest, load: PendingLoad) {
    if (load.stage() === 'settled') return
    load.release?.()
    this.resume([spec])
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
   * miss waits for `after`, or a prefetch without one, before fetching, already dispatched and
   * retrieving.
   */
  private flight(spec: AssetRequest, after?: Promise<unknown>, retry?: Download): PendingLoad {
    const key = requestKey(spec)
    const existing = this.pending.get(key)
    if (existing) return existing
    const dispatched = Promise.withResolvers<AssetSource>()
    let stage: ReturnType<PendingLoad['stage']> = 'lookup'
    const download = retry ?? new Download()
    if (this.holding.has(key)) download.pause()
    const held = after && Promise.withResolvers<void>()
    let writing: Promise<void> | undefined
    let source: CrsReport['crs-source'] = 'full'
    const response = (async () => {
      const { hit, prefix, save } = await this.storage.lookup(spec)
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
        if (held) await Promise.race([after, held.promise])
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
        // Share one bounded recovery, including during consent if a prefix is worth keeping.
        const prefix = download.takePrefix()
        if (!retry && (readers || prefix)) {
          const recovery = this.flight(spec, undefined, new Download(prefix))
          replacement = recovery
          recovery.download.watch()
          load.retry = recovery.received.then((outcome) => ({
            outcome,
            resumed: recovery.download.resumed,
          }))
        }
        reported = this.onStall?.(spec, stall, load.retry).catch(() => {})
      }
      if (load.crs && spec.bytes && spec.mirror) {
        const { attempts, fetched, reused, started } = download
        load.crs.report = {
          'crs-source': outcome === 'received' ? source : 'failed',
          'crs-size': spec.bytes,
          'crs-reused-bytes': outcome !== 'received' ? 0 : attempts ? reused : spec.bytes,
          'crs-fetch-bytes': fetched,
          'crs-attempts': attempts,
          ...(!attempts && { 'crs-transfer-bytes': 0 }),
        }
        if (started !== undefined)
          load.crs.timing = {
            url: new URL(spec.mirror, this.origin).href,
            start: started,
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
      release: held?.resolve,
      download,
    }
    this.pending.set(key, load)
    return load
  }
}
