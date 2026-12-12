import { readBody } from '../response.js'
import type { AssetRequest } from './index.js'
import { ASSETS_PREFIX } from './keys.js'

/** Allow packet loss or a mobile handover to outlast the document's wait for OAuth. */
const DOWNLOAD_SILENCE_MS = 30_000

export class Stalled extends Error {
  constructor(
    readonly held: number,
    readonly silentMs: number,
  ) {
    super('Asset download stalled')
  }
}

export type PartialBody = {
  bytes: Uint8Array<ArrayBuffer>
  from: number
  /** Part of the buffer came from a different cached range and needs a pin check. */
  cached?: boolean
  /** Upper bound on the cost of an unencoded suffix for a compressed response. */
  limit?: number
}

/** Reconstructed bytes must match the build pin for the complete decoded file. */
export async function matchesPin(spec: AssetRequest, bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return spec.mirror
    ? spec.mirror.startsWith(`${ASSETS_PREFIX}mirror/${hex}/`)
    : hex === spec.sha256
}

/** A retrieval the network drops is tried this many more times, the nth after n seconds. */
export const NETWORK_RETRIES = 2
const RETRY_DELAY_MS = 1000

/** Validate status and exposed metadata before accepting an asset response. */
export function validateResponse(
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

/** A resumed retrieval was answered with anything but the exact remaining bytes it asked for. */
class ResumeRefused extends Error {}

/** A resumed answer holds exactly the bytes from `from` to the end of a whole copy, unencoded. */
function remainder(response: Response, spec: AssetRequest, { from }: PartialBody): boolean {
  const length = response.headers.get('content-length')
  return (
    !response.redirected &&
    response.status === 206 &&
    (length === null || length === String(spec.bytes! - from)) &&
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
  signal: AbortSignal,
  into?: PartialBody,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; headers: Headers }> {
  const resumed = !!into?.from
  if (resumed && !remainder(received, spec, into!)) {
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
    signal,
  )
  if (spec.bytes !== undefined && bytes.length !== spec.bytes) {
    if (resumed) throw new ResumeRefused()
    throw new Error('Incomplete asset body')
  }
  if (
    (into?.cached || (resumed && spec.sha256)) &&
    !(await matchesPin(spec, bytes).catch(() => false))
  )
    throw new ResumeRefused()
  const headers = new Headers(received.headers)
  headers.delete('content-encoding')
  // The stored copy describes the whole bytes, as an unpaused retrieval's does.
  if (resumed) headers.delete('content-range')
  headers.set('content-length', String(bytes.length))
  return { bytes, headers }
}

/**
 * Fetch exposes decoded bytes. A Range request can retrieve an unencoded suffix at that
 * offset, even after a compressed first response. Require a build pin for the combined
 * bytes and accept only an exact, unencoded 206. Mirrors already have digest URLs.
 */
function resumable(
  spec: AssetRequest,
  origin: string,
  response: Response,
): PartialBody | undefined {
  if (
    !spec.bytes ||
    response.status !== 200 ||
    response.type === 'cors' ||
    new URL(spec.mirror ?? spec.url, origin).origin !== origin
  )
    return
  const encoded = response.headers.has('content-encoding')
  if (spec.mirror) {
    if (encoded) return
  } else if (spec.range || !spec.sha256 || response.headers.get('accept-ranges') !== 'bytes') {
    return
  }
  const limit = encoded ? spec.wire : spec.bytes
  if (limit) return { bytes: new Uint8Array(spec.bytes), from: 0, limit }
}

/** The Range a retrieval asks for: the rest of its copy after `from` bytes, else its own range. */
function rangeFrom(spec: AssetRequest, from: number): string | undefined {
  if (from) return `bytes=${from}-${spec.bytes! - 1}`
  return spec.mirror ? undefined : spec.range
}

/** One network retrieval, including the attempts that follow a pause or a dropped response. */
export class Download {
  read = 0
  // Unlike progress, body bytes include discarded attempts and exclude any cached seed.
  fetched = 0
  attempts = 0
  reused = 0
  started?: number
  /** True only when the completed response actually continued the original bytes. */
  resumed = false
  private paused?: PromiseWithResolvers<void>
  private running?: AbortController
  private watched = false
  private timer?: ReturnType<typeof setTimeout>
  private lastProgress = 0
  private readonly expired = Promise.withResolvers<never>()

  constructor(private prefix?: PartialBody) {
    this.read = prefix?.from ?? 0
  }

  /** Transfer only a strict prefix. A full-length body still awaiting EOF needs validation. */
  takePrefix(): PartialBody | undefined {
    const prefix = this.prefix
    this.prefix = undefined
    if (!prefix || !this.read) return
    const remaining = prefix.bytes.length - this.read
    if (remaining > 0 && remaining < (prefix.limit ?? prefix.bytes.length))
      return { ...prefix, from: this.read }
  }

  /** A first-wave joiner can start the clock, but cannot extend an existing deadline. */
  watch(): void {
    if (this.watched) return
    this.watched = true
    this.arm()
  }

  private arm(): void {
    if (!this.watched || !this.running || this.paused) return
    clearTimeout(this.timer)
    this.lastProgress = performance.now()
    const check = () => {
      const silent = performance.now() - this.lastProgress
      const left = DOWNLOAD_SILENCE_MS - silent
      if (left > 0) {
        this.timer = setTimeout(check, left)
        return
      }
      const error = new Stalled(this.read, silent)
      this.expired.reject(error)
      this.running?.abort(error)
    }
    this.timer = setTimeout(check, DOWNLOAD_SILENCE_MS)
  }

  pause(): void {
    if (this.paused) return
    this.paused = Promise.withResolvers<void>()
    clearTimeout(this.timer)
    this.running?.abort()
  }

  resume(): void {
    this.paused?.resolve()
    this.paused = undefined
  }

  run(spec: AssetRequest, origin: string, cached?: PartialBody) {
    // A stalled retrieval can already hold more bytes than the persistent cache.
    this.prefix ??= cached
    this.read = this.prefix?.from ?? 0
    if (this.prefix?.cached) this.reused = this.read
    // Retire the flight even if the browser delivers the abort to the body reader late.
    return Promise.race([this.retrieve(spec, origin), this.expired.promise])
  }

  /** Read and validate one response, continuing the existing buffer when possible. */
  private async attempt(spec: AssetRequest, origin: string, signal: AbortSignal) {
    if (this.prefix && this.read >= this.prefix.bytes.length) this.prefix = undefined
    if (this.prefix) this.prefix.from = this.read
    else this.read = 0
    const range = rangeFrom(spec, this.read)
    if (!this.read) this.reused = 0
    this.attempts++
    const received = await fetch(spec.mirror ?? spec.url, {
      credentials: 'omit',
      mode: 'cors',
      redirect: 'error',
      headers: range ? { Range: range } : {},
      cache: 'force-cache',
      signal,
    })
    signal.throwIfAborted()
    // A server can ignore Range. Consume a full response directly.
    if (received.status === 200 && (!spec.mirror || this.prefix?.cached)) {
      this.read = 0
      this.reused = 0
      if (this.prefix) this.prefix.from = 0
    }
    if (!this.read && !this.prefix?.cached) this.prefix = resumable(spec, origin, received)
    const resumed = this.read > 0
    const result = await fetchedBody(
      received,
      spec,
      (length) => {
        if (this.watched && length > this.read) this.lastProgress = performance.now()
        this.fetched += length - this.read
        this.read = length
      },
      signal,
      this.prefix,
    )
    this.resumed = resumed
    this.prefix = undefined
    return result
  }

  private async retrieve(spec: AssetRequest, origin: string) {
    let retries = 0
    for (;;) {
      while (this.paused) await this.paused.promise
      const controller = new AbortController()
      this.running = controller
      this.arm()
      this.started ??= performance.now()
      try {
        return await this.attempt(spec, origin, controller.signal)
      } catch (error) {
        if (controller.signal.reason instanceof Stalled) throw controller.signal.reason
        // Keep ordinary files' historical whole-file restart on pause or network drop.
        if (!spec.mirror) this.prefix = undefined
        // A pause does not spend a retry. A bad cached prefix gets one full fetch.
        if (controller.signal.aborted && !(error instanceof ResumeRefused)) continue
        if (!(error instanceof TypeError) || retries >= NETWORK_RETRIES) {
          if (!this.prefix?.cached && !(error instanceof ResumeRefused)) throw error
          this.prefix = undefined
          this.read = 0
          continue
        }
      } finally {
        clearTimeout(this.timer)
        this.running = undefined
      }
      await new Promise((resolve) => setTimeout(resolve, ++retries * RETRY_DELAY_MS))
    }
  }
}
