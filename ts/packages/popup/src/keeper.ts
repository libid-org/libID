// Document side of the continuity bridge (docs/message-port.md): hand an
// authenticated port to the same-origin Service Worker before replacing this
// document, and claim it back from the next one. The worker handler lives in
// ./worker.ts; this file owns the wire records both sides share.

import { PopupError } from './diagnostics.js'
import {
  CONNECTION_VERSION,
  DEPARTED,
  hasExactKeys,
  isAllowedOrigin,
  isConnectionId,
  isRecord,
} from './message.js'

export const CARRIER_CLAIM_TIMEOUT_MS = 5_000
export const KEEPER_REPLY_TIMEOUT_MS = 2_000

export const KEEP = 'libid-popup-keep'
export const CLAIM = 'libid-popup-claim'

/**
 * Reserved fragment prefix carrying a per-hop 256-bit continuity capability
 * across a same-origin replacement (`!libid-popup-claim=<64hex>[&<caller>]`).
 * `URLSearchParams` always percent-encodes `!` as `%21`, so caller parameters
 * never collide with this prefix.
 */
export const CLAIM_FRAGMENT_PREFIX = '!libid-popup-claim='
export const CLAIM_TOKEN_CHARS = 64

const CLAIM_TOKEN = /^[0-9a-f]{64}$/
const CLAIM_ENVELOPE = /^!libid-popup-claim=([0-9a-f]{64})(?:&(.*))?$/s

/** Exact canonical 64-character lowercase hex per-hop continuity capability. */
export function isClaimToken(value: unknown): value is string {
  return typeof value === 'string' && CLAIM_TOKEN.test(value)
}

/** Generates a fresh 256-bit cryptographically random continuity capability. */
export function createClaimToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let token = ''
  for (const byte of bytes) token += byte.toString(16).padStart(2, '0')
  return token
}

/** Constant-time equality over fixed-format capability strings. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * Wraps an opaque raw caller fragment (already without its URL `#` delimiter)
 * with a per-hop claim token.
 */
export function wrapClaimFragment(rawFragment: string, claimToken: string): string {
  return rawFragment === ''
    ? `${CLAIM_FRAGMENT_PREFIX}${claimToken}`
    : `${CLAIM_FRAGMENT_PREFIX}${claimToken}&${rawFragment}`
}

/**
 * Attaches a per-hop claim token to `url`'s fragment without re-serializing
 * the opaque caller fragment (`REQ-POPUP-CONT-08`).
 */
export function attachClaimToken(url: string, claimToken: string): string {
  const hashIndex = url.indexOf('#')
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex)
  const raw = hashIndex === -1 ? '' : url.slice(hashIndex + 1)
  return `${base}#${wrapClaimFragment(raw, claimToken)}`
}

/**
 * Unwraps at most one outermost continuity envelope from a captured fragment,
 * recovering the exact caller fragment bytes and optional per-hop claim token.
 */
export function unwrapClaimFragment(fragment: string): {
  fragment: string
  claimToken: string | null
} {
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment
  const match = CLAIM_ENVELOPE.exec(raw)
  if (!match) return { fragment: raw, claimToken: null }
  return { fragment: match[2] ?? '', claimToken: match[1] }
}

/**
 * A backlog holds the values a started port dispatched to the source after
 * it chose to leave. The worker holds it with the port, unread; it is
 * spelled only when nonempty.
 */
export type KeeperRequest = {
  connectionVersion: typeof CONNECTION_VERSION
  connectionId: string
  claimToken: string
} & ({ type: typeof KEEP; peerOrigin: string; backlog?: unknown[] } | { type: typeof CLAIM })

const isBacklog = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0

export function decodeKeeperRequest(value: unknown): KeeperRequest | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      value.type !== KEEP
        ? ['type', 'connectionVersion', 'connectionId', 'claimToken']
        : 'backlog' in value
          ? ['type', 'connectionVersion', 'connectionId', 'claimToken', 'peerOrigin', 'backlog']
          : ['type', 'connectionVersion', 'connectionId', 'claimToken', 'peerOrigin'],
    ) ||
    (value.type !== KEEP && value.type !== CLAIM) ||
    value.connectionVersion !== CONNECTION_VERSION ||
    !isConnectionId(value.connectionId) ||
    !isClaimToken(value.claimToken) ||
    (value.type === KEEP &&
      (typeof value.peerOrigin !== 'string' ||
        !isAllowedOrigin(value.peerOrigin, '*') ||
        ('backlog' in value && !isBacklog(value.backlog))))
  ) {
    return null
  }
  return value as KeeperRequest
}

/**
 * Matches pre-capability v1 keep/claim records (without `claimToken`) so an
 * upgraded worker can fail fast during a rolling deploy instead of hanging the
 * departing document and leaking its transferred port.
 */
export function isLegacyKeeperRequest(
  value: unknown,
): value is { type: typeof KEEP | typeof CLAIM } {
  if (!isRecord(value) || value.connectionVersion !== CONNECTION_VERSION) return false
  if (!isConnectionId(value.connectionId)) return false
  if (value.type === CLAIM) {
    return hasExactKeys(value, ['type', 'connectionVersion', 'connectionId'])
  }
  if (value.type !== KEEP) return false
  const keys =
    'backlog' in value
      ? ['type', 'connectionVersion', 'connectionId', 'peerOrigin', 'backlog']
      : ['type', 'connectionVersion', 'connectionId', 'peerOrigin']
  return (
    hasExactKeys(value, keys) &&
    typeof value.peerOrigin === 'string' &&
    isAllowedOrigin(value.peerOrigin, '*') &&
    (!('backlog' in value) || isBacklog(value.backlog))
  )
}

/** Closes a port, telling the application first: a closed port alone tells it nothing. */
export function depart(port: MessagePort): void {
  try {
    port.postMessage(DEPARTED)
  } catch {
    // Nothing more can reach the application.
  }
  port.close()
}

/** The subset of ServiceWorker the keeper needs; injectable for tests. */
export interface KeeperWorker {
  postMessage(message: unknown, transfer: Transferable[]): void
}

/**
 * The registration's active worker, waiting up to `timeoutMs` for one still
 * installing (the host registers in the first participating document).
 */
function activeWorker(
  registration: ServiceWorkerRegistration,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ServiceWorker | null> {
  if (signal?.aborted) return Promise.resolve(null)
  if (registration.active) return Promise.resolve(registration.active)
  const worker = registration.installing ?? registration.waiting
  if (!worker) return Promise.resolve(null)
  return new Promise((resolve) => {
    const finish = (value: ServiceWorker | null): void => {
      clearTimeout(timer)
      worker.removeEventListener('statechange', onChange)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onChange = (): void => {
      if (worker.state === 'activated') finish(worker)
      else if (worker.state === 'redundant') finish(null)
    }
    const onAbort = (): void => finish(null)
    const timer = setTimeout(() => finish(null), timeoutMs)
    worker.addEventListener('statechange', onChange)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The registration `lookup` names once it exists and is active, or undefined
 * past the one keeper reply deadline covering both waits. The host may register in this very
 * document, so an absent registration, or one the engine already exposes
 * before attaching its installing worker, is polled for rather than refused.
 */
export async function activeRegistration(
  lookup: () => Promise<ServiceWorkerRegistration | undefined>,
  signal?: AbortSignal,
): Promise<ServiceWorkerRegistration | undefined> {
  if (signal?.aborted) return undefined
  const deadline = Date.now() + KEEPER_REPLY_TIMEOUT_MS
  const remaining = (): number => Math.max(0, deadline - Date.now())
  const attached = (r?: ServiceWorkerRegistration): boolean =>
    !!r && (r.active ?? r.installing ?? r.waiting) !== null
  let registration = await lookup()
  while (!signal?.aborted && !attached(registration) && remaining() > 0) {
    // ponytail: nothing announces a new registration; poll until the deadline.
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, 50)
      signal?.addEventListener('abort', done, { once: true })
    })
    if (signal?.aborted) return undefined
    registration = await lookup()
  }
  if (signal?.aborted || !registration) return undefined
  return (await activeWorker(registration, remaining(), signal)) ? registration : undefined
}

export class PortKeeper {
  constructor(private readonly worker: KeeperWorker) {}

  /** Resolves only after the worker owns the port and its backlog. */
  async keep(
    connectionId: string,
    port: MessagePort,
    peerOrigin: string,
    claimToken: string,
    backlog: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    const reply = await this.exchange(
      {
        type: KEEP,
        connectionVersion: CONNECTION_VERSION,
        connectionId,
        claimToken,
        peerOrigin,
        ...(backlog.length > 0 && { backlog }),
      },
      [port],
      'keep-failed',
      signal,
    )
    if (!reply || !isRecord(reply.data) || reply.data.ok !== true || reply.ports.length !== 0) {
      throw new PopupError('keep-failed')
    }
  }

  /**
   * The preserved port, or null when the worker holds no matching entry. A
   * worker that does not answer is treated as holding nothing, so an unrelated
   * worker on the origin never blocks a fresh handshake; a malformed answer is
   * a failure.
   */
  async claim(
    connectionId: string,
    claimToken: string,
  ): Promise<{ port: MessagePort; peerOrigin: string; backlog: unknown[] } | null> {
    const reply = await this.exchange(
      { type: CLAIM, connectionVersion: CONNECTION_VERSION, connectionId, claimToken },
      [],
      'claim-failed',
    )
    if (!reply) return null
    const { data, ports } = reply
    if (isRecord(data)) {
      if (hasExactKeys(data, ['port']) && data.port === false && ports.length === 0) return null
      const backlog = 'backlog' in data
      if (
        hasExactKeys(data, backlog ? ['port', 'peerOrigin', 'backlog'] : ['port', 'peerOrigin']) &&
        data.port === true &&
        ports.length === 1 &&
        typeof data.peerOrigin === 'string' &&
        isAllowedOrigin(data.peerOrigin, '*') &&
        (!backlog || isBacklog(data.backlog))
      )
        return {
          port: ports[0],
          peerOrigin: data.peerOrigin,
          backlog: backlog ? (data.backlog as unknown[]) : [],
        }
    }
    for (const port of ports) port.close()
    throw new PopupError('claim-failed')
  }

  /** One request with its own reply port; null when the worker stays silent or `signal` aborts. */
  private exchange(
    message: KeeperRequest,
    transfer: MessagePort[],
    code: 'keep-failed' | 'claim-failed',
    signal?: AbortSignal,
  ): Promise<MessageEvent | null> {
    if (signal?.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const reply = new MessageChannel()
      const finish = (error: Error | null, event: MessageEvent | null = null): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reply.port1.onmessage = null
        reply.port1.close()
        if (error) reject(error)
        else resolve(event)
      }
      const onAbort = (): void => finish(null)
      const timer = setTimeout(() => finish(null), KEEPER_REPLY_TIMEOUT_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      reply.port1.onmessage = (event: MessageEvent): void => finish(null, event)
      try {
        this.worker.postMessage(message, [...transfer, reply.port2])
      } catch {
        finish(new PopupError(code))
      }
    })
  }
}
