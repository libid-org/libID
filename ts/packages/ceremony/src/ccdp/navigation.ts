import { CCDP_VERSION } from '../assets/keys.js'
import { isOrigin, isSlug, isUint } from '../primitives.js'
import { MAX_CEREMONY_VERSION, MAX_NAVIGATION_FRAGMENT_CHARS } from './limits.js'

/** A lowercase UUIDv4, also the popup connection ID. */
export type CeremonyId = ReturnType<Crypto['randomUUID']>

export const isCeremonyId = (value: string): value is CeremonyId =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)

export interface OAuthReturn {
  query: string
  fragment: string
}

export const oauthState = (ceremonyId: string) => `v${CCDP_VERSION}.${ceremonyId}`

/** Any CCDP version parses, so Callback can reject unbundled ones distinctly from malformed state. */
export function readOAuthState(state: string): { ccdpVersion: string; ceremonyId: string } | null {
  const match = /^v([1-9][0-9]*)\.(.+)$/.exec(state)
  return match && isCeremonyId(match[2]) ? { ccdpVersion: match[1], ceremonyId: match[2] } : null
}

/** The state of a renewed authorization: a value of its own that names no ceremony. */
export const renewalState = (value: string) => `v${CCDP_VERSION}.renew.${value}`

/** The value of a renewed authorization's state, or null for any other state. */
export function readRenewalState(state: string): string | null {
  const prefix = renewalState('')
  const value = state.slice(prefix.length)
  return state.startsWith(prefix) && isCeremonyId(value) ? value : null
}

function fields<K extends string, O extends string = never>(
  fragment: string,
  keys: readonly K[],
  optional: readonly O[] = [],
): Record<K, string> & Partial<Record<O, string>> {
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment
  // The bound counts the `#`, as the document's capture and Callback's outgoing check do.
  if (raw.length + 1 > MAX_NAVIGATION_FRAGMENT_CHARS)
    throw new TypeError('Navigation input too large')
  // URLSearchParams accepts malformed escapes; reject them, and malformed UTF-8, first.
  decodeURIComponent(raw.replace(/\+/g, ' '))
  const p = new URLSearchParams(raw)
  const present = [...keys, ...optional.filter((k) => p.has(k))]
  if (p.size !== present.length || present.some((k) => p.getAll(k).length !== 1))
    throw new TypeError('Invalid navigation fields')
  return Object.fromEntries(p) as Record<K, string> & Partial<Record<O, string>>
}

export function prefetchFragment(
  ceremonyId: string,
  platformId: string,
  version: number,
): URLSearchParams {
  return new URLSearchParams({ ceremonyId, platformId, ceremonyVersion: String(version) })
}

export function readPrefetch(fragment: string) {
  const {
    ceremonyId,
    platformId,
    ceremonyVersion: version,
  } = fields(fragment, ['ceremonyId', 'platformId', 'ceremonyVersion'])
  if (
    !isCeremonyId(ceremonyId) ||
    !isSlug(platformId) ||
    !/^(0|[1-9][0-9]*)$/.test(version) ||
    !isUint(Number(version), MAX_CEREMONY_VERSION)
  )
    throw new TypeError('Invalid Prefetch input')
  return { ceremonyId, platformId, platformCeremonyVersion: Number(version) }
}

const isTime = (value: string) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))

const isReturn = ({ query, fragment }: OAuthReturn) =>
  (query === '' || query.startsWith('?')) && (fragment === '' || fragment.startsWith('#'))

export function proverFragment(
  ceremonyId: string,
  applicationOrigin: string,
  input: OAuthReturn,
  returnedAt: number,
): URLSearchParams {
  return new URLSearchParams({
    ceremonyId,
    applicationOrigin,
    oauthQuery: input.query,
    oauthFragment: input.fragment,
    returnedAt: String(returnedAt),
  })
}

export function readProver(fragment: string) {
  const {
    ceremonyId,
    applicationOrigin,
    oauthQuery: query,
    oauthFragment,
    returnedAt,
  } = fields(
    fragment,
    ['ceremonyId', 'applicationOrigin', 'oauthQuery', 'oauthFragment'],
    ['returnedAt'],
  )
  const oauthReturn = { query, fragment: oauthFragment }
  if (
    !isCeremonyId(ceremonyId) ||
    !isOrigin(applicationOrigin) ||
    !isReturn(oauthReturn) ||
    (returnedAt !== undefined && !isTime(returnedAt))
  )
    throw new TypeError('Invalid Prover input')
  return {
    ceremonyId,
    applicationOrigin,
    oauthReturn,
    /** When Callback began, in Unix milliseconds; only a Callback that handles a renewed return says. */
    ...(returnedAt !== undefined && { returnedAt: Number(returnedAt) }),
  }
}

export function renewalFragment(input: OAuthReturn, returnedAt: number): URLSearchParams {
  return new URLSearchParams({
    oauthQuery: input.query,
    oauthFragment: input.fragment,
    returnedAt: String(returnedAt),
  })
}

export function readRenewal(fragment: string) {
  const {
    oauthQuery: query,
    oauthFragment,
    returnedAt,
  } = fields(fragment, ['oauthQuery', 'oauthFragment', 'returnedAt'])
  const oauthReturn = { query, fragment: oauthFragment }
  if (!isReturn(oauthReturn) || !isTime(returnedAt)) throw new TypeError('Invalid renewal input')
  return { oauthReturn, returnedAt: Number(returnedAt) }
}
