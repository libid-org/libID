import { errorMessage } from '../errors.js'
import { workerThreads } from '../threads.js'
import type { DecodedAttestedData, DecodedDirection } from './decode.js'
import { responseSizes } from './http.js'
import { MAX_RECV_BYTES, MAX_SENT_BYTES } from './limits.js'
import {
  correlateReveal,
  type HashOpening,
  matchAttestedData,
  planNotarization,
} from './notarize.js'
import type {
  CommitmentOpening,
  ExactHttpRequest,
  FromWorker,
  Prepare,
  Reveals,
  ToWorker,
  Transcript,
} from './protocol.js'
import type { Io, TlsnModule, TlsnOpening, TlsnProver } from './tlsn.js'
import {
  decodeAttestationFrame,
  deriveNotaryWebSocketUrl,
  readFinalFrame,
  type SocketIo,
  socketIo,
  waitForOpen,
} from './transport.js'
import { SetupTurns } from './turns.js'

const copy = (openings: readonly TlsnOpening[]): HashOpening[] =>
  openings.map((o) => ({ hash: Uint8Array.from(o.hash), blinder: Uint8Array.from(o.blinder) }))

/** How often a no-op timer turns this worker's event loop while the SDK computes. */
const HEARTBEAT_MS = 10

let heartbeatHolders = 0
let heartbeat: ReturnType<typeof setInterval> | undefined

/**
 * Run an SDK call while a no-op timer turns this worker's event loop. WebKit can leave a
 * cross-thread `Atomics.waitAsync` wake undelivered until something else turns the loop, and
 * the SDK awaits exactly such wakes from its thread pool; with no timer and no network traffic,
 * a session would hang for good. The timer releases a stranded wake within 10 ms. Remove it
 * once https://bugs.webkit.org/show_bug.cgi?id=325822 is fixed in the supported engines.
 */
async function withHeartbeat<T>(call: () => Promise<T>): Promise<T> {
  if (heartbeatHolders++ === 0) heartbeat = setInterval(() => {}, HEARTBEAT_MS)
  try {
    return await call()
  } finally {
    if (--heartbeatHolders === 0) clearInterval(heartbeat)
  }
}

/**
 * Name the file a load failed on and how long it ran. A network failure names neither ("Failed
 * to fetch"), and the root Worker answers only once it holds the whole file, so a failure can
 * come minutes after the request. Seconds, since telemetry scrubs six-digit numbers.
 */
async function loading<T>(url: string, load: () => Promise<T>): Promise<T> {
  const started = performance.now()
  try {
    return await load()
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    const file = url.slice(url.lastIndexOf('/') + 1)
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    throw new TypeError(`${error.message} (${file} after ${seconds} s)`, { cause: error })
  }
}

// The module and its thread pool are initialized once for this ceremony's sessions.
let runtime: Promise<TlsnModule> | undefined

function initialize(data: Prepare): Promise<TlsnModule> {
  runtime ??= (async () => {
    const tlsn = await loading(
      data.moduleUrl,
      () => import(/* @vite-ignore */ data.moduleUrl) as Promise<TlsnModule>,
    )
    await loading(data.wasmUrl, () => tlsn.default({ module_or_path: data.wasmUrl }))
    await withHeartbeat(() => tlsn.initialize(null, workerThreads()))
    return tlsn
  })()
  return runtime
}

/** Diagnostic counts only; transcript contents never leave through attributes. */
function attestationAttributes(
  decoded: DecodedAttestedData,
  received: Uint8Array,
): Record<string, number> {
  const committed = ({ commitments }: DecodedDirection) =>
    commitments.reduce((sum, r) => sum + r.end - r.start, 0)
  return {
    'sent-bytes': decoded.sentTranscriptLength,
    'received-bytes': decoded.receivedTranscriptLength,
    ...responseSizes(received),
    'committed-sent-bytes': committed(decoded.sent),
    'committed-received-bytes': committed(decoded.received),
    'commitment-count': decoded.sent.commitments.length + decoded.received.commitments.length,
  }
}

interface Prepared {
  phase: 'prepared'
  url: URL
  io: Io
  prover: TlsnProver
}

interface Sent extends Omit<Prepared, 'phase'> {
  phase: 'sent'
  transcript: Transcript
}

/** Each phase holds exactly what its next message needs; `busy` rejects overlapping messages. */
type State = { phase: 'new' | 'busy' | 'ended' } | Prepared | Sent

/** One notarization session over its own channel, from `prepare` through the final attestation. */
class WorkerSession {
  #state: State = { phase: 'new' }
  /** Set once the socket exists, so any later failure closes it. */
  #io?: SocketIo

  constructor(
    private readonly port: MessagePort,
    private readonly target: string,
  ) {}

  start(prepare: Prepare): void {
    this.port.onmessage = (event: MessageEvent<ToWorker>) => this.#dispatch(event.data)
    this.#dispatch(prepare)
  }

  #reply(value: FromWorker): void {
    this.port.postMessage(value)
  }

  #dispatch(data: Prepare | ToWorker): void {
    void this.#work(data).catch((error) => {
      // TLSN reads a lost connection as an early end ("bytes remaining on stream"): name the close.
      const closed = this.#io?.closed
      const message = errorMessage(error)
      this.#end({
        type: 'error',
        message: closed ? `${message} (notary connection closed: ${closed})` : message,
      })
    })
  }

  async #work(data: Prepare | ToWorker): Promise<void> {
    const current = this.#state
    this.#state = { phase: 'busy' }
    switch (data.type) {
      case 'prepare': {
        if (current.phase !== 'new') break
        const { attributes, ...prepared } = await this.#prepare(data)
        this.#state = prepared
        return this.#reply({ type: 'prepared', attributes })
      }
      case 'send':
        if (current.phase !== 'prepared') break
        this.#state = await this.#send(current, data.request)
        return this.#reply({ type: 'sent', transcript: this.#state.transcript })
      case 'reveal':
        if (current.phase !== 'sent') break
        return this.#reveal(current, data.reveals)
    }
    throw new Error('Invalid notarization sequence')
  }

  async #prepare(data: Prepare): Promise<Prepared & { attributes: Record<string, number> }> {
    const url = new URL(data.url)
    // The notary limits idle sockets; finish cold WASM startup before connecting.
    const tlsn = await initialize(data)
    this.#reply({ type: 'initialized' })
    const connecting = performance.now()
    const ws = new WebSocket(deriveNotaryWebSocketUrl(data.notaryAddress))
    const turns = new SetupTurns()
    const io = socketIo(ws, turns)
    this.#io = io
    await waitForOpen(ws)
    // The peer may close between the open event and this continuation.
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Notary WebSocket closed')
    const connectMs = performance.now() - connecting
    const prover = new tlsn.Prover({
      server_name: url.hostname,
      mode: 'Proxy',
      max_sent_data: MAX_SENT_BYTES,
      max_recv_data: MAX_RECV_BYTES,
      network: 'Bandwidth',
    })
    await withHeartbeat(() => prover.setup(io))
    const attributes = { 'connect-ms': connectMs, ...turns.attributes() }
    return { phase: 'prepared', url, io, prover, attributes }
  }

  async #send(prepared: Prepared, request: ExactHttpRequest): Promise<Sent> {
    if (request.url !== this.target) throw new Error('Request target changed')
    const { url, prover } = prepared
    await withHeartbeat(() =>
      prover.send_request(null, {
        uri: url.pathname + url.search,
        method: request.method,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([k, v]) => [k, Array.from(v)]),
        ),
        body: request.body.length
          ? new TextDecoder('utf-8', { fatal: true }).decode(request.body)
          : null,
      }),
    )
    const raw = prover.transcript()
    // Proxy setup limits are not enforced by the pinned SDK. This bounds acceptance
    // before parsing/reveal, not memory or traffic consumed while receiving.
    if (raw.sent.length > MAX_SENT_BYTES || raw.recv.length > MAX_RECV_BYTES)
      throw new Error('Transcript acceptance limit exceeded')
    const transcript = { sent: Uint8Array.from(raw.sent), received: Uint8Array.from(raw.recv) }
    return { ...prepared, phase: 'sent', transcript }
  }

  async #reveal({ url, io, prover, transcript }: Sent, reveals: Reveals): Promise<void> {
    const plan = planNotarization(transcript, reveals)
    const result = await withHeartbeat(() =>
      prover.reveal(
        // The SDK requires this flag; the signed authority binds the prepared host.
        { sent: plan.reveal.sent, recv: plan.reveal.received, server_identity: true },
        { sent: plan.commit.sent, recv: plan.commit.received },
      ),
    )
    const correlated = correlateReveal(transcript, plan, {
      sent: copy(result.sent),
      received: copy(result.recv),
    })
    const openings: CommitmentOpening[] = (['sent', 'received'] as const).flatMap((direction) =>
      correlated[direction].map((commitment) => ({ direction, ...commitment })),
    )
    this.#reply({ type: 'revealed', openings })
    await withHeartbeat(() => prover.finish())
    const wire = decodeAttestationFrame(await readFinalFrame(io))
    const decoded = matchAttestedData(url.hostname, transcript, plan, correlated, wire.attestedData)
    await this.#end(
      {
        type: 'attestation',
        attestation: wire,
        attributes: attestationAttributes(decoded, transcript.received),
      },
      prover,
    )
  }

  /**
   * The last step on either path: close the socket, free a prover that finished, then send the
   * final reply and close the channel. A failed session's worker is terminated by its parent.
   */
  async #end(final: FromWorker, prover?: TlsnProver): Promise<void> {
    this.#state = { phase: 'ended' }
    await this.#io?.close()
    prover?.free()
    this.#reply(final)
    this.port.close()
  }
}

self.addEventListener('message', (event: MessageEvent<Prepare>) => {
  new WorkerSession(event.data.port, event.data.url).start(event.data)
})
