import { readBody } from '../response.js'
import type { AssetRequest } from './index.js'
import { ASSETS_PREFIX, FIRST_WAVE_SILENCE_MS } from './keys.js'

export type PartialBody = {
  bytes: Uint8Array<ArrayBuffer>
  from: number
  /** Part of the buffer came from a different cached range and needs a pin check. */
  cached?: boolean
}

/** Reconstructed bytes must match the requested mirror's build-time pin. */
export async function matchesMirror(spec: AssetRequest, bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return spec.mirror?.startsWith(`${ASSETS_PREFIX}mirror/${hex}/`)
}

export class Stalled extends Error {}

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
  into?: PartialBody,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; headers: Headers }> {
  // Some mirrors ignore Range. Accept a valid whole reply without downloading it twice.
  if (into?.cached && received.status === 200) {
    into.from = 0
    onRead(0)
  }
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
  if (into?.cached && !(await matchesMirror(spec, bytes).catch(() => false)))
    throw new ResumeRefused()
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
function resumable(spec: AssetRequest, origin: string): PartialBody | undefined {
  if (spec.bytes === undefined || !spec.mirror) return
  if (new URL(spec.mirror, origin).origin !== origin) return
  return { bytes: new Uint8Array(spec.bytes), from: 0 }
}

/** The Range a retrieval asks for: the rest of its copy after `from` bytes, else its own range. */
function rangeFrom(spec: AssetRequest, from: number): string | undefined {
  if (from) return `bytes=${from}-${spec.bytes! - 1}`
  return spec.mirror ? undefined : spec.range
}

/** One network retrieval, including the attempts that follow a pause or a dropped response. */
export class Download {
  read = 0
  started?: number
  private paused?: PromiseWithResolvers<void>
  private running?: AbortController
  private watched = false
  private timer?: ReturnType<typeof setTimeout>
  private lastProgress = 0
  private readonly expired = Promise.withResolvers<never>()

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
      const left = FIRST_WAVE_SILENCE_MS - (performance.now() - this.lastProgress)
      if (left > 0) {
        this.timer = setTimeout(check, left)
        return
      }
      const error = new Stalled('Asset download stalled')
      this.expired.reject(error)
      this.running?.abort(error)
    }
    this.timer = setTimeout(check, FIRST_WAVE_SILENCE_MS)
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

  run(spec: AssetRequest, origin: string, into?: PartialBody) {
    // Retire the flight even if the browser delivers the abort to the body reader late.
    return Promise.race([this.retrieve(spec, origin, into), this.expired.promise])
  }

  private async retrieve(spec: AssetRequest, origin: string, into?: PartialBody) {
    const source = spec.mirror ?? spec.url
    this.read = into?.from ?? 0
    let retries = 0
    for (;;) {
      while (this.paused) await this.paused.promise
      if (this.started === undefined && !into) into = resumable(spec, origin)
      if (into) into.from = this.read
      else this.read = 0
      const range = rangeFrom(spec, this.read)
      const controller = new AbortController()
      this.running = controller
      this.arm()
      this.started ??= performance.now()
      try {
        const received = await fetch(source, {
          credentials: 'omit',
          mode: 'cors',
          redirect: 'error',
          headers: range ? { Range: range } : {},
          cache: 'force-cache',
          signal: controller.signal,
        })
        controller.signal.throwIfAborted()
        return await fetchedBody(
          received,
          spec,
          (length) => {
            controller.signal.throwIfAborted()
            if (this.watched && length > this.read) this.lastProgress = performance.now()
            this.read = length
          },
          into,
        )
      } catch (error) {
        if (controller.signal.reason instanceof Stalled) throw controller.signal.reason
        // A pause does not spend a retry. A bad cached prefix gets one full fetch.
        if (controller.signal.aborted && !(error instanceof ResumeRefused)) continue
        if (!(error instanceof TypeError) || retries >= NETWORK_RETRIES) {
          if (!into?.cached && !(error instanceof ResumeRefused)) throw error
          if (into) into.cached = false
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
