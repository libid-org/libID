import { hasExactKeys } from '../primitives.js'
import type { AssetRequest } from './index.js'
import { ASSETS_PREFIX } from './keys.js'

/** G1 observations contain only bounded scalars, never a URL or cache key. */
export type CrsReport = {
  'crs-source': 'exact' | 'prefix' | 'suffix' | 'full' | 'fallback' | 'failed'
  'crs-size': number
  'crs-reused-bytes': number
  'crs-fetch-bytes': number
  'crs-attempts': number
  'crs-transfer-bytes'?: number
}

const PINNED = new RegExp(`^${ASSETS_PREFIX}crs/([0-9a-f]{64})/[^/]+$`)

/** The hex SHA-256 a CRS file is published under, `/ccdp/assets/crs/<sha256>/<name>`. */
export const crsPin = (spec: AssetRequest): string | undefined =>
  PINNED.exec(new URL(spec.url, 'https://ccdp.invalid').pathname)?.[1]

/** Compressed G1 points: every published size is a prefix of the same points. */
export const isG1 = (spec: AssetRequest): spec is AssetRequest & { bytes: number } =>
  !!spec.bytes && !!crsPin(spec) && spec.url.endsWith('/g1_compressed.dat')

/** The report for a G1 file already stored at exactly the requested size. */
export const storedCrs = (bytes: number): CrsReport => ({
  'crs-source': 'exact',
  'crs-size': bytes,
  'crs-reused-bytes': bytes,
  'crs-fetch-bytes': 0,
  'crs-attempts': 0,
  'crs-transfer-bytes': 0,
})

export function isCrsReport(value: unknown): value is CrsReport {
  return (
    hasExactKeys(
      value,
      ['crs-source', 'crs-size', 'crs-reused-bytes', 'crs-fetch-bytes', 'crs-attempts'],
      ['crs-transfer-bytes'],
    ) &&
    typeof value['crs-source'] === 'string' &&
    ['exact', 'prefix', 'suffix', 'full', 'fallback', 'failed'].includes(value['crs-source']) &&
    Object.entries(value).every(
      ([k, n]) =>
        k === 'crs-source' || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0),
    )
  )
}

/** One small shared record per G1 flight. Joined profiles consume the measurement only once. */
export type CrsObservation = {
  report?: CrsReport
  timing?: { url: string; start: number; end: number }
}

export function takeCrs(observation?: CrsObservation): CrsReport | undefined {
  if (!observation?.report) return
  const { report, timing } = observation
  delete observation.report
  if (!timing) return report
  // A browser HTTP cache hit can have a full body but zero transfer. Missing or ambiguous
  // timing entries must not turn into zeroes, even after a retry or a full timing buffer.
  try {
    const entries = (
      performance.getEntriesByName(timing.url, 'resource') as PerformanceResourceTiming[]
    ).filter((entry) => entry.startTime >= timing.start && entry.startTime <= timing.end)
    if (
      entries.length === report['crs-attempts'] &&
      entries.every(
        (entry) => entry.decodedBodySize > 0 && Number.isSafeInteger(entry.transferSize),
      ) &&
      entries.reduce((sum, entry) => sum + entry.decodedBodySize, 0) === report['crs-fetch-bytes']
    )
      report['crs-transfer-bytes'] = entries.reduce((sum, entry) => sum + entry.transferSize, 0)
  } catch {
    // Resource Timing is optional in workers.
  }
  return report
}
