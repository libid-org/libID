import { MAX_ATTRIBUTE_TEXT_BYTES, MAX_OPERATION_ID_BYTES } from '../ccdp/limits.js'
import { isCoreEvent, now, type OperationEvent } from '../events.js'
import { hasExactKeys, isSlug, isText } from '../primitives.js'
import type { StallObserver } from './cache.js'

type StallAttributes = {
  file: string
  'bytes-held': number
  'silent-ms': number
  retry: 'none' | 'succeeded' | 'failed' | 'stalled'
  resumed: boolean
  'downlink-mbps'?: number
  'rtt-ms'?: number
}

/** One root Worker occurrence, forwarded later as an extension operation event. */
export interface Mark {
  event: string
  phase?: 'started' | 'finished'
  timestamp: number
  operationId: string
  attributes?: StallAttributes
}

export function journalEvent({
  event,
  phase,
  timestamp,
  operationId,
  attributes,
}: Mark): OperationEvent {
  return {
    event,
    ...(phase && { phase }),
    timestamp,
    instrumentation: { operationId, ...(attributes && { attributes }) },
  }
}

const measurement = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0

function validStall(a: unknown): boolean {
  return (
    hasExactKeys(
      a,
      ['file', 'bytes-held', 'silent-ms', 'retry', 'resumed'],
      ['downlink-mbps', 'rtt-ms'],
    ) &&
    isText(a.file, MAX_ATTRIBUTE_TEXT_BYTES) &&
    /^[A-Za-z0-9._-]+$/.test(a.file) &&
    measurement(a['bytes-held']) &&
    Number.isSafeInteger(a['bytes-held']) &&
    measurement(a['silent-ms']) &&
    typeof a.resumed === 'boolean' &&
    (a.retry === 'none' ||
      a.retry === 'succeeded' ||
      a.retry === 'failed' ||
      a.retry === 'stalled') &&
    (!('downlink-mbps' in a) || measurement(a['downlink-mbps'])) &&
    (!('rtt-ms' in a) || measurement(a['rtt-ms']))
  )
}

const CACHE = 'ceremony-journal'
/** The newest marks kept between forwards. */
export const JOURNAL_LIMIT = 64

/** Well-formed extension marks only: stored entries can never collide with core protocol events. */
export const isMark = (value: unknown): value is Mark =>
  hasExactKeys(value, ['event', 'timestamp', 'operationId'], ['phase', 'attributes']) &&
  (value.event === 'asset-download-stall'
    ? !('phase' in value) && validStall(value.attributes)
    : !('attributes' in value)) &&
  isSlug(value.event) &&
  !isCoreEvent(value.event) &&
  typeof value.timestamp === 'number' &&
  Number.isFinite(value.timestamp) &&
  value.timestamp >= 0 &&
  (!('phase' in value) || value.phase === 'started' || value.phase === 'finished') &&
  isText(value.operationId, MAX_OPERATION_ID_BYTES)

/**
 * The root Worker's own lifecycle marks, kept until a later document forwards them: a document
 * whose load stalls never runs to report, and a browser restart drops the Worker's memory.
 * ponytail: shares Cache Storage with the assets, so a stall inside Cache Storage itself goes
 * unrecorded; move to IndexedDB if that case needs evidence.
 */
export class Journal {
  private queue = Promise.resolve()
  private pending: Mark[] = []
  private flushing = false
  private readonly key: string

  constructor(origin: string) {
    this.key = `${origin}/ccdp/journal`
  }

  /** Snapshot the link at abandonment, then add the result of the single shared retry. */
  readonly stall: StallObserver = async (spec, error, retry) => {
    const timestamp = now()
    const file = new URL(spec.mirror ?? spec.url, this.key).pathname.split('/').at(-1)!
    const { downlink, rtt } =
      (navigator as { connection?: { downlink?: number; rtt?: number } }).connection ?? {}
    const result = retry && (await retry)
    await this.record({
      event: 'asset-download-stall',
      operationId: crypto.randomUUID(),
      timestamp,
      attributes: {
        file: file.slice(0, MAX_ATTRIBUTE_TEXT_BYTES),
        'bytes-held': error.held,
        'silent-ms': Math.round(error.silentMs),
        retry: result?.outcome === 'received' ? 'succeeded' : (result?.outcome ?? 'none'),
        resumed: result?.resumed ?? false,
        ...(measurement(downlink) && { 'downlink-mbps': downlink }),
        ...(measurement(rtt) && { 'rtt-ms': rtt }),
      },
    })
  }

  /** Appends in order, coalescing marks queued before the write runs; drops on storage failure. */
  record(mark: Mark): Promise<void> {
    this.pending.push(mark)
    if (this.pending.length > JOURNAL_LIMIT)
      this.pending.splice(0, this.pending.length - JOURNAL_LIMIT)
    if (!this.flushing) {
      this.flushing = true
      const batch = this.pending
      this.queue = this.queue
        .then(async () => {
          if (this.pending === batch) {
            this.pending = []
            this.flushing = false
          }
          if (!batch.length) return
          const cache = await caches.open(CACHE)
          const marks = await this.read(cache)
          await cache.put(this.key, Response.json([...marks, ...batch].slice(-JOURNAL_LIMIT)))
        })
        .catch(() => {})
    }
    return this.queue
  }

  /** Every kept mark, oldest first, removing them; returns buffered marks even when storage fails. */
  drain(): Promise<Mark[]> {
    const buffered = this.pending.splice(0)
    this.pending = []
    this.flushing = false
    const drained = this.queue.then(async () => {
      try {
        const cache = await caches.open(CACHE)
        const stored = await cache.match(this.key)
        const marks = stored ? await this.parse(stored) : []
        if (stored) await cache.delete(this.key)
        return [...marks, ...buffered].slice(-JOURNAL_LIMIT)
      } catch {
        return buffered.slice(-JOURNAL_LIMIT)
      }
    })
    this.queue = drained.then(() => {})
    return drained
  }

  private async read(cache: Cache): Promise<Mark[]> {
    const stored = await cache.match(this.key)
    return stored ? this.parse(stored) : []
  }

  private async parse(stored: Response): Promise<Mark[]> {
    const marks: unknown = await stored.json().catch(() => [])
    return Array.isArray(marks) ? marks.filter(isMark) : []
  }
}
