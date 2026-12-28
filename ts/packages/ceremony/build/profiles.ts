export type ResponseProfile =
  | 'prefetch'
  | 'prover'
  | 'proverFallback'
  | 'callback'
  | 'worker'
  | 'notaryWorker'
  | 'proofWorker'
  | 'leafWorker'
  | 'asset'
  | 'versions'
  | 'openerCause'
  | 'renewal'
  | 'warm'

import { createHash } from 'node:crypto'
import * as shared from '../src/assets/headers.ts'
import { documentStyles } from './styles.ts'

/** Hex characters of the policy directory under `/ccdp/assets/` that worker entries live in. */
const POLICY_HASH_HEX_CHARS = 12

export const cspHash = (code: string) =>
  `'sha256-${createHash('sha256').update(code).digest('base64')}'`

/** CCDP serves its own documents with their artifact, so their stylesheet is pinned by hash. */
export const documentStyleSources = `style-src ${cspHash(documentStyles)}; font-src 'self'`

/** Directive name (lowercase) to its sources; a repeated directive is rejected, not ignored. */
export function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const clause of policy.split(';')) {
    const [name, ...sources] = clause.trim().split(/\s+/)
    if (!name) continue
    if (directives.has(name.toLowerCase())) throw new Error('Duplicate CSP directive')
    directives.set(name.toLowerCase(), sources)
  }
  return directives
}

const base = shared.csp.base

const documents: readonly ResponseProfile[] = [
  'callback',
  'prefetch',
  'prover',
  'proverFallback',
  'openerCause',
  'renewal',
]

/** Revalidated scripts; documents already declare both in `shared.documentHeaders`. */
const revalidated = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': shared.documentHeaders['Cache-Control'],
}

/** Bundled workers under COEP; the notary session worker alone connects to notaries. */
const isolatedWorkers: readonly ResponseProfile[] = ['notaryWorker', 'proofWorker', 'leafWorker']

export function responseHeaders(
  profile: ResponseProfile,
  { inline = [] }: { inline?: string[] } = {},
): Record<string, string> {
  // The warm page: a document any Application may frame, with nothing to run, load or send.
  if (profile === 'warm')
    return {
      ...shared.documentHeaders,
      'Content-Security-Policy': shared.csp.frameable,
      'Cross-Origin-Resource-Policy': 'same-origin',
    }
  const html = documents.includes(profile)
  const immutable = profile === 'asset' || profile === 'worker' || isolatedWorkers.includes(profile)
  const headers: Record<string, string> = {
    ...(html ? shared.documentHeaders : shared.javascript),
    ...(immutable ? shared.immutable : revalidated),
  }
  // Bridges compose Callback's policy: styles stay unpinned, so UI changes need no new hash, and
  // no font source is admitted.
  if (profile === 'callback')
    return {
      ...headers,
      'Content-Security-Policy': `${base}; script-src ${inline.map(cspHash).join(' ')}; style-src 'unsafe-inline'`,
    }
  // The Application reads the version list cross-origin; the wildcard needs no Vary. It may also
  // time the read: DNS, connection and TLS to this host, which a slow setup can then tell apart.
  if (profile === 'versions')
    return {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Timing-Allow-Origin': '*',
    }
  headers['Cross-Origin-Resource-Policy'] = 'same-origin'
  if (profile === 'asset') return headers
  // Self-contained pages: their own inline code and stylesheet, nothing to fetch, spawn or frame.
  if (profile === 'openerCause' || profile === 'renewal') {
    headers['Content-Security-Policy'] =
      `${base}; script-src ${inline.map(cspHash).join(' ')}; ${documentStyleSources}`
    return headers
  }
  headers['Content-Security-Policy'] = executableCsp(profile, inline)
  if (profile === 'worker') headers['Service-Worker-Allowed'] = '/'
  if (isolatedWorkers.includes(profile)) headers['Cross-Origin-Embedder-Policy'] = 'require-corp'
  if (profile === 'prover') Object.assign(headers, shared.dip)
  if (profile === 'proverFallback') Object.assign(headers, shared.isolated)
  return headers
}

/** Script, worker and connection sources for every executable profile except Callback. */
function executableCsp(profile: ResponseProfile, inline: string[]): string {
  const execution =
    profile === 'prover' || profile === 'proverFallback' || isolatedWorkers.includes(profile)
  const scripts = `'self' ${inline.map(cspHash).join(' ')}${execution ? " 'wasm-unsafe-eval'" : ''}`
  // The root Service Worker and leaf workers spawn none.
  // Prefetch keeps 'self' to register the root Service Worker.
  const workers =
    profile === 'worker' || profile === 'leafWorker'
      ? "'none'"
      : `'self'${execution ? ' blob:' : ''}`
  // Proving fetches only this origin, so a bb.js setup that asks Aztec's CRS hosts fails here.
  const connects =
    profile === 'proofWorker' || profile === 'leafWorker'
      ? "'self' blob:"
      : execution
        ? `${shared.csp.fetch} ${shared.csp.websocket}`
        : "'self'"
  const connectBlob = profile === 'notaryWorker' ? ' blob:' : ''
  const styles = documents.includes(profile) ? `; ${documentStyleSources}` : ''
  return `${base}; script-src ${scripts}; worker-src ${workers}; connect-src ${connects}${connectBlob}${styles}`
}

/** Worker entry scripts change URL when any worker execution policy changes, even if code does not. */
export const policyId = createHash('sha256')
  .update(JSON.stringify(isolatedWorkers.map((profile) => responseHeaders(profile))))
  .digest('hex')
  .slice(0, POLICY_HASH_HEX_CHARS)

/** Vite's worker-URL import query; graph modules carry it as their id suffix. */
export const workerUrl = '?worker&url'

/** The response profile a bundled worker file needs, from the modules its graph node holds. */
function workerProfile(modules: readonly string[]): ResponseProfile {
  if (modules.some((m) => m.endsWith('/notary/session.worker.ts'))) return 'notaryWorker'
  // A worker that spawns workers imports their URLs; a leaf imports none.
  return modules.some((m) => m.endsWith(workerUrl)) ? 'proofWorker' : 'leafWorker'
}

/** A bundle's emitted file: a worker script gets its worker profile, anything else is an asset. */
export function emittedProfile(
  file: string,
  bundle: { graph: ReadonlyMap<string, { modules: string[] }>; workerFiles: ReadonlySet<string> },
): ResponseProfile {
  return bundle.workerFiles.has(file) && file.endsWith('.js')
    ? workerProfile(bundle.graph.get(file)?.modules ?? [])
    : 'asset'
}
