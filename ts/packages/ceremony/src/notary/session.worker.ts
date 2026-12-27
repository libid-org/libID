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
import type { Io, TlsnModule, TlsnOpening } from './tlsn.js'
import {
  decodeAttestationFrame,
  deriveNotaryWebSocketUrl,
  readFinalFrame,
  type SocketIo,
  socketIo,
  waitForOpen,
} from './transport.js'
import { DATA, FrameReader, SetupTurns, SMALL_TURN_BYTES } from './turns.js'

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
 * The notary closes a socket that carries no session data 15 s after its upgrade (its default
 * setup deadline, deployed unchanged); the upgrade comes after the socket is made, at least two
 * round trips later. A socket made ahead of its session is used only while younger than this,
 * leaving seconds for setup's first frame; an older one is closed and replaced. Token setups
 * this slow happen on uplinks where X's code is at risk; they keep today's timing.
 */
const EARLY_SOCKET_MS = 10_000

/** A notary socket as the SDK's Io, its setup turns, and its open: how long that took, in ms. */
function connect(notaryAddress: string) {
  const made = performance.now()
  const ws = new WebSocket(deriveNotaryWebSocketUrl(notaryAddress))
  const turns = new SetupTurns()
  // Listening before the open is awaited lets a failure name the close.
  const io = socketIo(ws, turns)
  const opened = waitForOpen(ws).then(() => performance.now() - made)
  // An early socket may never be awaited.
  void opened.catch(() => {})
  return { ws, turns, io, opened, made }
}

/** The session that opened an early socket: its request once written, and its own connect. */
interface Ahead {
  request: Promise<void>
  connectMs: number
}

/**
 * Made while the runtime loads, for the session that waits for it, or by a session prepared with
 * `connectNext`, for the session prepared after it.
 */
let early: (ReturnType<typeof connect> & { ahead?: Ahead }) | undefined

/**
 * The early socket while it can still carry a session, else a new one. One that cannot is closed
 * once its replacement is made: the notary drops an idle socket the browser closes without
 * answering the close, and Firefox then delays the next connection to it by 200-400 ms. One still
 * connecting is waited for: behind a token upload that queued the uplink it may be a round trip
 * from open, where a replacement needs every round trip and, as a browser holds a second handshake
 * to one host until the first ends, its close first. One stalled by loss is waited for too.
 */
function socketFor(notaryAddress: string): ReturnType<typeof connect> & { ahead?: Ahead } {
  const spare = early
  early = undefined
  const state = spare?.ws.readyState
  if (
    spare &&
    (state === WebSocket.CONNECTING || state === WebSocket.OPEN) &&
    performance.now() - spare.made < EARLY_SOCKET_MS
  )
    return spare
  const socket = connect(notaryAddress)
  void spare?.io.close()
  return socket
}

/**
 * `io` for a session on the socket opened while `ahead` set up. Its first turns, about 150 bytes
 * up and 4 KB down, go at once; from its first Data frame of 1 KiB or more, its upload waits until `ahead`
 * has written its request, which would otherwise queue behind the upload on the uplink. It waits
 * at most the part of a connect this session skipped: no later than on a socket of its own.
 */
function behind(io: SocketIo, ahead: Ahead, waitedMs: number): Io {
  const maxMs = ahead.connectMs - waitedMs
  if (maxMs <= 0) return io
  const frames = new FrameReader()
  // Undefined until the upload starts, then its writes; null once they may go.
  let held: Uint8Array[] | null | undefined
  const release = () => {
    const chunks = held ?? []
    held = null
    try {
      for (const chunk of chunks) void io.write(chunk)
    } catch {
      // A closed socket ends the session through its reads, which name the close.
    }
  }
  void ahead.request.then(release)
  return {
    read: () => io.read(),
    close: () => io.close(),
    unread: (data) => io.unread(data),
    write(data) {
      if (
        held === undefined &&
        frames.frames(data).some(({ tag, length }) => tag === DATA && length >= SMALL_TURN_BYTES)
      ) {
        held = []
        setTimeout(release, maxMs)
      }
      if (!held) return io.write(data)
      held.push(data.slice())
      return Promise.resolve()
    },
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
    // The socket opens while the runtime loads: neither needs the other.
    if (!runtime) {
      early = connect(prepare.notaryAddress)
      io = early.io
    }
    const tlsn = await initialize(prepare)
    reply({ type: 'initialized' })
    const connecting = performance.now()
    const socket = socketFor(prepare.notaryAddress)
    const { ws, turns, opened } = socket
    io = socket.io
    const lost = new Promise<never>((_, reject) =>
      ws.addEventListener('close', () => reject(new Error('Notary WebSocket closed'))),
    )
    void lost.catch(() => {})
    const openedMs = await opened
    // The peer may close between the open event and this continuation.
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Notary WebSocket closed')
    const connectMs = performance.now() - connecting
    // Only now: a browser may hold a second handshake to one host until the first completes.
    if (prepare.connectNext)
      early = {
        ...connect(prepare.notaryAddress),
        ahead: { request: turns.request, connectMs: openedMs },
      }
    const channel = socket.ahead ? behind(socket.io, socket.ahead, connectMs) : socket.io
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

    // The wait for a new code can be long; a connection lost meanwhile ends it.
    const { request } = await Promise.race([sending, lost])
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
