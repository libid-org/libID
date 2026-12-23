import { errorMessage } from '../errors.js'
import { loading } from '../response.js'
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
import type { CommitmentOpening, FromWorker, Prepare, ToWorker } from './protocol.js'
import type { TlsnModule, TlsnOpening } from './tlsn.js'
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

/**
 * How old an open socket may be when the runtime is ready. The notary closes one that brings no
 * session data within 15 s of its upgrade; the margin covers the way of the first bytes. Counted
 * from the connection's start, as a busy worker hears late that the socket opened.
 */
const MAX_SILENT_MS = 10_000

/** A new notary socket and how long it took to open. */
function connect(notaryAddress: string) {
  const started = performance.now()
  const ws = new WebSocket(deriveNotaryWebSocketUrl(notaryAddress))
  const turns = new SetupTurns()
  const channel = socketIo(ws, turns)
  const opened = waitForOpen(ws).then(() => performance.now() - started)
  // A failure while the runtime still starts is `stale`, not an unhandled rejection.
  void opened.catch(() => {})
  return {
    ws,
    channel,
    turns,
    opened,
    /** Closed already, or about to be closed by the notary: a session needs another socket. */
    stale: () =>
      ws.readyState === WebSocket.CLOSING ||
      ws.readyState === WebSocket.CLOSED ||
      (ws.readyState === WebSocket.OPEN && performance.now() - started > MAX_SILENT_MS),
  }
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

/** One notarization session over its own channel, from `prepare` through the final attestation. */
async function notarize(prepare: Prepare): Promise<void> {
  const { port } = prepare
  const reply = (value: FromWorker) => port.postMessage(value)
  // A message the session is not waiting for ends it.
  const { promise: unexpected, reject } = Promise.withResolvers<never>()
  void unexpected.catch(() => {})
  const refuse = () => reject(new Error('Invalid notarization sequence'))
  port.onmessage = refuse
  const next = <T extends ToWorker['type']>(type: T) =>
    new Promise<Extract<ToWorker, { type: T }>>((resolve) => {
      port.onmessage = ({ data }: MessageEvent<ToWorker>) => {
        port.onmessage = refuse
        if (data.type === type) resolve(data as Extract<ToWorker, { type: T }>)
        else refuse()
      }
    })
  /** Set once the socket exists, so any later failure closes it. */
  let io: SocketIo | undefined

  async function run(): Promise<FromWorker> {
    const url = new URL(prepare.url)
    // The socket opens while the runtime starts; neither needs the other.
    let connection = connect(prepare.notaryAddress)
    io = connection.channel
    const tlsn = await initialize(prepare)
    reply({ type: 'initialized' })
    if (connection.stale()) {
      await connection.channel.close()
      connection = connect(prepare.notaryAddress)
      io = connection.channel
    }
    const { ws, channel, turns } = connection
    const connectMs = await connection.opened
    // The peer may close between the open event and this continuation.
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Notary WebSocket closed')
    const prover = new tlsn.Prover({
      server_name: url.hostname,
      mode: 'Proxy',
      max_sent_data: MAX_SENT_BYTES,
      max_recv_data: MAX_RECV_BYTES,
      network: 'Bandwidth',
    })
    await withHeartbeat(() => prover.setup(channel))
    const sending = next('send')
    reply({ type: 'prepared', attributes: { 'connect-ms': connectMs, ...turns.attributes() } })

    const { request } = await sending
    if (request.url !== prepare.url) throw new Error('Request target changed')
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
    const revealing = next('reveal')
    reply({ type: 'sent', transcript })

    const plan = planNotarization(transcript, (await revealing).reveals)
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
    reply({ type: 'revealed', openings })
    await withHeartbeat(() => prover.finish())
    const attestation = decodeAttestationFrame(await readFinalFrame(channel))
    const decoded = matchAttestedData(
      url.hostname,
      transcript,
      plan,
      correlated,
      attestation.attestedData,
    )
    await channel.close()
    prover.free()
    return {
      type: 'attestation',
      attestation,
      attributes: attestationAttributes(decoded, transcript.received),
    }
  }

  const final = await Promise.race([run(), unexpected]).catch(
    async (error): Promise<FromWorker> => {
      // TLSN reads a lost connection as an early end ("bytes remaining on stream"): name the close.
      const closed = io?.closed
      const message = errorMessage(error)
      // A failed session's worker is terminated by its parent.
      await io?.close()
      return {
        type: 'error',
        message: closed ? `${message} (notary connection closed: ${closed})` : message,
      }
    },
  )
  reply(final)
  port.close()
}

self.addEventListener('message', (event: MessageEvent<Prepare>) => void notarize(event.data))
