/**
 * Bound bytes while reading, not after allocating an attacker-sized response. When `exact` is
 * true, `maximum` is a trusted declared length, so chunks write straight into one buffer instead
 * of retaining intermediate chunks and doubling peak memory. `into` continues an exact read
 * whose first `from` bytes an earlier response already wrote; `onRead` counts them too.
 */
export async function readBody(
  response: Response,
  maximum: number,
  exact = false,
  onRead?: (length: number) => void,
  into?: { bytes: Uint8Array<ArrayBuffer>; from: number },
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing response body')
  const target = into?.bytes ?? (exact ? new Uint8Array(maximum) : undefined)
  const chunks = target ? undefined : ([] as Uint8Array[])
  let length = into?.from ?? 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      // A timed-out reader may finish late, after its buffer passed to the next request.
      signal?.throwIfAborted()
      if (done) break
      const next = length + value.length
      if (next > maximum) throw new Error('Response exceeds limit')
      if (target) target.set(value, length)
      else chunks!.push(value)
      length = next
      onRead?.(length)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  if (target) return length === maximum ? target : target.slice(0, length)
  // A copy loop rather than a spread: large assets arrive in thousands of chunks.
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks!) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/** Strict UTF-8 JSON under the same read bound; native parsing keeps a duplicate key's last value. */
export async function readJson(response: Response, maximum: number): Promise<unknown> {
  return JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(await readBody(response, maximum)),
  )
}

/** One request's budget, above the Bridge's own upstream timeout. */
export const REQUEST_TIMEOUT_MS = 15000

/** Run `request` under `signal` and a deadline; a missed deadline throws `late()`. */
export async function withDeadline<T>(
  signal: AbortSignal,
  late: () => Error,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  try {
    return await request(AbortSignal.any([signal, deadline]))
  } catch (error) {
    throw deadline.aborted && !signal.aborted ? late() : error
  }
}

/**
 * Public JSON fetched without cookies or redirects, read under `maximum`. It bypasses the
 * browser's HTTP cache unless `cache` says otherwise.
 */
export async function fetchPublicJson(
  url: string,
  maximum: number,
  failure: string,
  signal?: AbortSignal,
  cache: RequestCache = 'no-store',
) {
  const response = await fetch(url, {
    mode: 'cors',
    credentials: 'omit',
    cache,
    redirect: 'error',
    ...(signal && { signal }),
  }).catch((error: unknown) => {
    // A network failure names no address, and a setup reads more than one host: name it. An abort
    // is the caller's own signal's reason, which passes unchanged.
    if (signal?.aborted || !(error instanceof TypeError)) throw error
    throw new TypeError(`${error.message} (${new URL(url).host})`, { cause: error })
  })
  if (!response.ok) throw new Error(`${failure}: HTTP ${response.status}`)
  return readJson(response, maximum)
}

/**
 * Name the file a load failed on and how long it ran. A network failure names neither ("Failed
 * to fetch", "Load failed"), and the root Worker answers only once it holds the whole file, so a
 * failure can come minutes after the request. Whole seconds: telemetry scrubs six-digit numbers, and
 * an app may scrub decimals as amounts.
 */
export async function loading<T>(url: string, load: () => Promise<T>): Promise<T> {
  const started = performance.now()
  try {
    return await load()
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    const file = url.slice(url.lastIndexOf('/') + 1)
    const seconds = Math.round((performance.now() - started) / 1000)
    throw new TypeError(`${error.message} (${file} after ${seconds} s)`, { cause: error })
  }
}
