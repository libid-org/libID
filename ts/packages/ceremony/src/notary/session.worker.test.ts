import { afterEach, expect, it, vi } from 'vitest'
import { exactRequest, httpResponse, utf8 } from '../testing/index.js'
import { posted, stubWorkerScope } from '../testing/workers.js'
import { encodeAttestation, frameJson, opening } from './fixtures/attestation.js'
import { DATA, muxFrame } from './fixtures/setup-turns.js'
import { MAX_FRAME_BYTES } from './limits.js'
import { planNotarization } from './notarize.js'
import type { Io } from './tlsn.js'

class Socket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 1
  binaryType = ''

  send() {}

  close() {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

const target = 'https://api.x.com/2/users/me'

const request = exactRequest(target)

type Port = ReturnType<typeof replyPort>

/** The parent's end of one session channel: records replies and delivers parent messages. */
function replyPort() {
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: null as null | ((event: { data: unknown }) => void),
  }
  return Object.assign(port, {
    replied: (type: string) => posted(port.postMessage, type),
    send: (data: unknown) => port.onmessage!({ data }),
  })
}

/**
 * Load the session worker with `socket` as its WebSocket. `prepare(port)` then starts a session
 * whose TLSN module is `sdk`, source that reaches its test hooks through globals.
 */
async function loadWorker(sdk: string, socket: new (url: string) => Socket = Socket) {
  const scope = stubWorkerScope()
  vi.stubGlobal('navigator', { hardwareConcurrency: 4 })
  vi.stubGlobal('WebSocket', socket)
  await import('./session.worker.js')
  const moduleUrl = `data:text/javascript,${encodeURIComponent(sdk)}`
  return {
    scope,
    prepare: (port: Port, url = target, connectNext = false) =>
      scope.deliver({
        type: 'prepare',
        port,
        url,
        moduleUrl,
        wasmUrl: 'unused',
        notaryAddress: 'https://notary.test',
        connectNext,
      }),
  }
}

async function worker(sent: number, recv: number) {
  const port = replyPort()
  const { scope, prepare } = await loadWorker(
    `export default async()=>{};export async function initialize(){};export class Prover {async setup(){}async send_request(){}transcript(){return{sent:new Uint8Array(${sent}),recv:new Uint8Array(${recv})}}async reveal(){return{sent:[],recv:[]}}async finish(){}}`,
  )
  prepare(port)
  await expect.poll(() => port.replied('prepared')).toBe(true)
  port.send({ type: 'send', request })
  return { port, scope }
}

it.each([
  [4096, 32768, true],
  [4097, 0, false],
  [0, 32769, false],
])(
  'checks actual SDK transcript lengths %i/%i before resolving send [LIBID-PROVER-008]',
  async (sent, recv, accepted) => {
    const { port, scope } = await worker(sent, recv)
    await expect.poll(() => port.replied(accepted ? 'sent' : 'error')).toBe(true)
    if (!accepted) {
      expect(port.replied('sent')).toBe(false)
      expect(port.close).toHaveBeenCalledOnce()
      expect(scope.close).not.toHaveBeenCalled()
    }
  },
)

it('ends a prepared session whose connection closes before its request', async () => {
  const sockets: Socket[] = []
  const port = replyPort()
  const { prepare } = await loadWorker(
    'export default async()=>{};export async function initialize(){};export class Prover {async setup(){}}',
    class extends Socket {
      constructor() {
        super()
        sockets.push(this)
      }
    },
  )
  prepare(port)
  await expect.poll(() => port.replied('prepared')).toBe(true)
  expect(port.replied('error')).toBe(false)
  sockets[0].dispatchEvent(new CloseEvent('close', { code: 1006, wasClean: false }))
  await expect.poll(() => port.replied('error')).toBe(true)
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: 'error',
    message: expect.stringMatching(
      /^Notary WebSocket closed \(notary connection closed: 1006 silent [\d.]+ s\)$/,
    ),
  })
})

it.each([
  [
    'from the socket',
    (socket: Socket, _io: Io, frame: Uint8Array) =>
      socket.dispatchEvent(new MessageEvent('message', { data: frame.slice(0, 9).buffer })),
  ],
  [
    'handed back by the SDK after over-reading',
    (_socket: Socket, io: Io, frame: Uint8Array) => io.unread(frame.slice(0, 9)),
  ],
])(
  'correlates plain-array SDK openings, then verifies the final frame before delivery, its head %s',
  async (_, deliverHead) => {
    const transcript = { sent: utf8('GET /2/users/me'), received: httpResponse('{}') }
    const reveals = {
      sent: [{ start: 0, end: 3 }],
      received: [
        { start: 0, end: 8 },
        { start: 12, end: 14 },
      ],
    }
    const plan = planNotarization(transcript, reveals)
    const raw = {
      sent: plan.commit.sent.map((range) => opening(transcript.sent, range, 1)),
      recv: plan.commit.received.map((range, i) => opening(transcript.received, range, 2 + i)),
    }
    const attestedData = encodeAttestation(transcript, plan, {
      sent: raw.sent.map((o) => o.hash),
      received: raw.recv.map((o) => o.hash),
    })
    const frame = frameJson({
      attested_data: [...attestedData],
      notary_signature: Array(65).fill(9),
    })
    let socket!: Socket
    let sdkIo!: Io
    vi.stubGlobal('tlsnReveal', {
      transcript: { sent: transcript.sent, recv: transcript.received },
      // The SDK hands back plain arrays in its own order.
      reveal: () => ({
        sent: raw.sent.map((o) => ({ hash: [...o.hash], blinder: [...o.blinder] })),
        recv: raw.recv.map((o) => ({ hash: [...o.hash], blinder: [...o.blinder] })).reverse(),
      }),
      finish() {
        deliverHead(socket, sdkIo, frame)
        socket.dispatchEvent(new MessageEvent('message', { data: frame.slice(9).buffer }))
        socket.close()
      },
      setup(io: Io) {
        sdkIo = io
      },
    })
    const { prepare } = await loadWorker(
      `export default async()=>{};export async function initialize(){};export class Prover {async setup(io){globalThis.tlsnReveal.setup(io)}async send_request(){}transcript(){return globalThis.tlsnReveal.transcript}async reveal(){return globalThis.tlsnReveal.reveal()}async finish(){globalThis.tlsnReveal.finish()}free(){}}`,
      class extends Socket {
        constructor() {
          super()
          socket = this // oxlint-disable-line typescript/no-this-alias -- capture the instance under test
        }
      },
    )
    const port = replyPort()
    prepare(port)
    await expect.poll(() => port.replied('prepared')).toBe(true)
    port.send({ type: 'send', request })
    await expect.poll(() => port.replied('sent')).toBe(true)
    port.send({ type: 'reveal', reveals })
    await expect.poll(() => port.close.mock.calls.length).toBe(1)
    expect(port.postMessage.mock.calls.map(([m]) => m.type)).toEqual([
      'initialized',
      'prepared',
      'sent',
      'revealed',
      'attestation',
    ])
    const [, , , [revealed], [final]] = port.postMessage.mock.calls
    expect(revealed.openings).toEqual([
      { direction: 'sent', start: 3, end: 15, ...raw.sent[0] },
      { direction: 'received', start: 8, end: 12, ...raw.recv[0] },
      { direction: 'received', start: 14, end: 21, ...raw.recv[1] },
    ])
    expect(final).toEqual({
      type: 'attestation',
      attestation: { attestedData, signature: new Uint8Array(65).fill(9) },
      attributes: {
        'sent-bytes': transcript.sent.length,
        'received-bytes': transcript.received.length,
        'response-header-bytes': 19,
        'response-body-bytes': 2,
        'committed-sent-bytes': 12,
        'committed-received-bytes': 11,
        'commitment-count': 3,
      },
    })
  },
)

it('initializes one WASM pool and overlaps setup while keeping per-session transcripts', async () => {
  const setup = Promise.withResolvers<void>()
  const hooks = { init: vi.fn(), initialize: vi.fn(), setup: vi.fn(() => setup.promise) }
  vi.stubGlobal('tlsnTest', hooks)
  const { scope, prepare } = await loadWorker(
    `export default async()=>globalThis.tlsnTest.init();export async function initialize(){globalThis.tlsnTest.initialize()}let id=0;export class Prover {constructor(){this.id=++id}async setup(){await globalThis.tlsnTest.setup()}async send_request(){}transcript(){return{sent:[this.id],recv:[]}}}`,
  )
  const ports = [replyPort(), replyPort()]
  for (const port of ports) prepare(port)
  // Both setups enter before either is allowed to finish; no global session lock.
  await expect.poll(() => hooks.setup.mock.calls.length).toBe(2)
  expect(hooks.init).toHaveBeenCalledOnce()
  expect(hooks.initialize).toHaveBeenCalledOnce()
  expect(ports.every((port) => port.replied('initialized') && !port.replied('prepared'))).toBe(true)
  setup.resolve()
  await expect.poll(() => ports.every((port) => port.replied('prepared'))).toBe(true)
  for (const port of ports) port.send({ type: 'send', request })
  await expect.poll(() => ports.every((port) => port.replied('sent'))).toBe(true)
  expect(ports.map((port) => port.postMessage.mock.calls[2][0].transcript.sent[0])).toEqual([1, 2])
  expect(scope.close).not.toHaveBeenCalled()
})

/** An SDK recording its configuration and requests; `finish` runs `tlsnSessionTest.finish`. */
const RECORDING_SDK = `export default async()=>{};export async function initialize(){};export class Prover {constructor(config){globalThis.tlsnSessionTest.configs.push(config)}async setup(){}async send_request(_,request){globalThis.tlsnSessionTest.requests.push(request)}transcript(){return{sent:new Uint8Array([1,2]),recv:new Uint8Array([3,4])}}async reveal(){return{sent:[],recv:[]}}async finish(){globalThis.tlsnSessionTest.finish()}free(){}}`

/** A prepared session on the recording SDK, with its socket and recorded SDK calls. */
async function recording(url = target, finish = () => {}) {
  const hooks = { configs: [] as unknown[], requests: [] as unknown[], finish }
  vi.stubGlobal('tlsnSessionTest', hooks)
  const sockets: { url: string; socket: Socket }[] = []
  const { prepare } = await loadWorker(
    RECORDING_SDK,
    class extends Socket {
      constructor(url: string) {
        super()
        sockets.push({ url, socket: this })
      }
    },
  )
  const port = replyPort()
  prepare(port, url)
  await expect.poll(() => port.replied('prepared') || port.replied('error')).toBe(true)
  return { hooks, port, sockets }
}

it('reports a target it cannot parse and closes without a socket', async () => {
  const { port, sockets } = await recording('not a url')
  await expect.poll(() => port.close.mock.calls.length).toBe(1)
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: 'error',
    message: expect.stringContaining('URL'),
  })
  expect(sockets).toEqual([])
})

it.each([
  [
    'a bodiless GET',
    exactRequest(`${target}?user.fields=id`, { headers: { Authorization: utf8('Bearer token') } }),
    { Authorization: Array.from(utf8('Bearer token')) },
    null,
  ],
  [
    'a form POST',
    exactRequest('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Length': utf8('7') },
      body: utf8('code=é'),
    }),
    { 'Content-Length': Array.from(utf8('7')) },
    'code=é',
  ],
])(
  'hands the SDK %s on the target and notary it was prepared for [LIBID-PROVER-008]',
  async (_, request, headers, body) => {
    const { hooks, port, sockets } = await recording(request.url)
    const url = new URL(request.url)
    expect(sockets.map((s) => s.url)).toEqual(['wss://notary.test/notarize-proxy'])
    expect(hooks.configs).toEqual([
      {
        server_name: 'api.x.com',
        mode: 'Proxy',
        max_sent_data: 4096,
        max_recv_data: 32768,
        network: 'Bandwidth',
      },
    ])
    port.send({ type: 'send', request })
    await expect.poll(() => port.replied('sent')).toBe(true)
    expect(hooks.requests).toEqual([
      { uri: url.pathname + url.search, method: request.method, headers, body },
    ])
  },
)

it.each([
  [
    'a send to another target',
    { type: 'send', request: exactRequest(`${target}?x=1`) },
    'Request target changed',
  ],
  [
    'a reveal before send',
    { type: 'reveal', reveals: { sent: [], received: [] } },
    'Invalid notarization sequence',
  ],
  ['a second prepare', { type: 'prepare' }, 'Invalid notarization sequence'],
])('fails the session on %s and closes its socket', async (_, message, reason) => {
  const { hooks, port, sockets } = await recording()
  port.send(message)
  await expect.poll(() => port.close.mock.calls.length).toBe(1)
  expect(port.postMessage.mock.calls.map(([m]) => m)).toEqual([
    { type: 'initialized' },
    { type: 'prepared', attributes: { 'connect-ms': expect.any(Number) } },
    { type: 'error', message: reason },
  ])
  expect(hooks.requests).toEqual([])
  expect(sockets[0].socket.readyState).toBe(3)
})

it.each([
  [
    'non-binary data',
    (socket: Socket) => socket.dispatchEvent(new MessageEvent('message', { data: 'frame' })),
    'Notary sent non-binary data',
  ],
  [
    'an oversize frame',
    (socket: Socket) =>
      socket.dispatchEvent(
        new MessageEvent('message', { data: new ArrayBuffer(MAX_FRAME_BYTES + 1) }),
      ),
    'Notary attestation frame exceeds size limit',
  ],
  [
    'a socket error',
    (socket: Socket) => socket.dispatchEvent(new Event('error')),
    'Notary WebSocket failed',
  ],
])(
  'fails the final attestation on %s arriving after openings [LIBID-PROVER-008]',
  async (_, deliver, reason) => {
    // Delivered after finish, while the frame reader waits.
    const { port, sockets } = await recording(target, () => {
      setTimeout(() => deliver(sockets[0].socket), 0)
    })
    port.send({ type: 'send', request })
    await expect.poll(() => port.replied('sent')).toBe(true)
    port.send({
      type: 'reveal',
      reveals: { sent: [{ start: 0, end: 2 }], received: [{ start: 0, end: 2 }] },
    })
    await expect.poll(() => port.close.mock.calls.length).toBe(1)
    expect(port.postMessage.mock.calls.map(([m]) => m)).toEqual([
      { type: 'initialized' },
      { type: 'prepared', attributes: { 'connect-ms': expect.any(Number) } },
      { type: 'sent', transcript: { sent: Uint8Array.of(1, 2), received: Uint8Array.of(3, 4) } },
      { type: 'revealed', openings: [] },
      { type: 'error', message: reason },
    ])
  },
)

it('reads nothing that arrives after the socket failed [LIBID-PROVER-008]', async () => {
  // Delivered during finish, before the frame reader starts.
  const { port, sockets } = await recording(target, () => {
    const { socket } = sockets[0]
    socket.dispatchEvent(new MessageEvent('message', { data: 'frame' }))
    socket.dispatchEvent(
      new MessageEvent('message', { data: new ArrayBuffer(MAX_FRAME_BYTES + 1) }),
    )
  })
  port.send({ type: 'send', request })
  await expect.poll(() => port.replied('sent')).toBe(true)
  port.send({
    type: 'reveal',
    reveals: { sent: [{ start: 0, end: 2 }], received: [{ start: 0, end: 2 }] },
  })
  await expect.poll(() => port.close.mock.calls.length).toBe(1)
  expect(port.postMessage.mock.calls.at(-1)?.[0]).toEqual({
    type: 'error',
    message: 'Notary sent non-binary data',
  })
})

it('keeps its event loop turning while the SDK computes, so a stranded wake still arrives', async () => {
  // WebKit can deliver a cross-thread wake only when something else turns the event loop.
  // Model it: an SDK call completes only once a timer callback runs.
  const stranded: (() => void)[] = []
  vi.stubGlobal('tlsnStranded', stranded)
  const interval = globalThis.setInterval
  const clear = vi.fn(globalThis.clearInterval)
  vi.stubGlobal('setInterval', (handler: () => void, ms: number) =>
    interval(() => {
      for (const wake of stranded.splice(0)) wake()
      handler()
    }, ms),
  )
  vi.stubGlobal('clearInterval', clear)
  const port = replyPort()
  const { prepare } = await loadWorker(
    `export default async()=>{};export async function initialize(){};export class Prover {async setup(){}send_request(){return new Promise((wake)=>globalThis.tlsnStranded.push(wake))}transcript(){return{sent:new Uint8Array(1),recv:new Uint8Array(1)}}async reveal(){return{sent:[],recv:[]}}async finish(){}free(){}}`,
  )
  prepare(port)
  await expect.poll(() => port.replied('prepared')).toBe(true)
  const cleared = clear.mock.calls.length
  port.send({ type: 'send', request })
  await expect.poll(() => port.replied('sent')).toBe(true)
  // The timer runs only while the SDK call does.
  expect(clear.mock.calls.length).toBeGreaterThan(cleared)
})

type Preparing = Awaited<ReturnType<typeof preparing>>

/** A session whose runtime startup is gated and whose WebSocket starts out connecting. */
async function preparing() {
  const sockets: Socket[] = []
  const startup = Promise.withResolvers<void>()
  const hooks = {
    init: vi.fn(() => startup.promise),
    setup: vi.fn<(io: { write(data: Uint8Array): Promise<void> }) => void>(),
  }
  vi.stubGlobal('tlsnConnectTest', hooks)
  const { prepare } = await loadWorker(
    `export default async()=>globalThis.tlsnConnectTest.init();export async function initialize(){};export class Prover {async setup(io){globalThis.tlsnConnectTest.setup(io)}}`,
    class extends Socket {
      constructor() {
        super()
        this.readyState = Socket.CONNECTING
        sockets.push(this)
      }
    },
  )
  const port = replyPort()
  prepare(port)
  await expect.poll(() => hooks.init.mock.calls.length).toBe(1)
  return {
    hooks,
    port,
    sockets,
    get socket() {
      return sockets.at(-1)!
    },
    async resolve() {
      startup.resolve()
      await expect.poll(() => port.replied('initialized')).toBe(true)
    },
    reject: startup.reject,
    open() {
      this.socket.readyState = Socket.OPEN
      this.socket.dispatchEvent(new Event('open'))
    },
  }
}

it('opens the socket while the runtime starts, then waits for both [LIBID-PROVER-018]', async () => {
  const w = await preparing()
  expect(w.sockets).toHaveLength(1)
  await w.resolve()
  expect(w.hooks.setup).not.toHaveBeenCalled()
  // The runtime is loaded; the parent times setup only from now.
  expect(w.port.postMessage).toHaveBeenCalledWith({ type: 'initialized' })
  w.open()
  await expect.poll(() => w.port.postMessage.mock.calls.length).toBe(2)
  expect(w.port.postMessage).toHaveBeenLastCalledWith({
    type: 'prepared',
    attributes: { 'connect-ms': expect.any(Number) },
  })
  expect(w.hooks.setup).toHaveBeenCalledOnce()
  expect(w.sockets).toHaveLength(1)
})

it.each([
  [
    'the notary closed',
    (w: Preparing) => {
      w.open()
      w.socket.close()
    },
  ],
  [
    'failed to open',
    (w: Preparing) => {
      w.socket.readyState = Socket.CLOSED
      w.socket.dispatchEvent(new Event('error'))
    },
  ],
  [
    'stood silent for more than 10 s',
    (w: Preparing) => {
      w.open()
      const now = performance.now()
      vi.spyOn(performance, 'now').mockReturnValue(now + 10_001)
    },
  ],
])(
  'sets up on a new socket when the first one %s while the runtime started [LIBID-PROVER-018]',
  async (_, spoil) => {
    const w = await preparing()
    spoil(w)
    await w.resolve()
    await expect.poll(() => w.sockets.length).toBe(2)
    expect(w.sockets[0].readyState).toBe(3)
    expect(w.hooks.setup).not.toHaveBeenCalled()
    w.open()
    await expect.poll(() => w.port.replied('prepared')).toBe(true)
    expect(w.hooks.setup).toHaveBeenCalledOnce()
  },
)

it('reports the setup turns it saw on the socket beside connect-ms', async () => {
  let socket!: Socket & { sends: number }
  vi.stubGlobal('tlsnTurnsTest', {
    // The commit request, then the 1 KiB-plus upload; the notary answers each with Data.
    async setup(io: Io) {
      await io.write(muxFrame(DATA, 45))
      await io.read()
      await io.write(muxFrame(DATA, 4_000))
      await io.read()
    },
  })
  const { prepare } = await loadWorker(
    `export default async()=>{};export async function initialize(){};export class Prover {async setup(io){await globalThis.tlsnTurnsTest.setup(io)}}`,
    class extends Socket {
      sends = 0
      constructor() {
        super()
        socket = this // oxlint-disable-line typescript/no-this-alias -- capture the instance under test
      }
      override send() {
        this.sends++
      }
    },
  )
  const port = replyPort()
  prepare(port)
  const answer = (bytes: number) =>
    socket.dispatchEvent(new MessageEvent('message', { data: muxFrame(DATA, bytes).buffer }))
  await expect.poll(() => socket?.sends).toBe(1)
  answer(8)
  await expect.poll(() => socket.sends).toBe(2)
  answer(20)
  await expect.poll(() => port.postMessage.mock.calls.length).toBe(2)
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: 'prepared',
    attributes: {
      'connect-ms': expect.any(Number),
      'commit-rtt-ms': expect.any(Number),
      'up-turn-ms': expect.any(Number),
      'up-turn-bytes': 4_000,
      'notary-turn-ms': expect.any(Number),
    },
  })
})

it.each(['runtime', 'socket-error', 'socket-close'])(
  '%s failure retires preparation [LIBID-PROVER-018]',
  async (failure) => {
    const w = await preparing()
    if (failure === 'runtime') w.reject(new Error('WASM failed'))
    else {
      await w.resolve()
      if (failure === 'socket-error') w.socket.dispatchEvent(new Event('error'))
      else w.socket.close()
    }
    await expect.poll(() => w.port.close.mock.calls.length).toBe(1)
    expect(w.port.postMessage.mock.calls.map(([m]) => m)).toEqual([
      ...(failure === 'runtime' ? [] : [{ type: 'initialized' }]),
      { type: 'error', message: expect.any(String) },
    ])
    expect(w.socket.readyState).toBe(3)
    expect(w.hooks.setup).not.toHaveBeenCalled()
  },
)

it('names the file a network failure loading the runtime hit, and how long it ran', async () => {
  const sdk = `export default async()=>{throw new TypeError('Failed to fetch')}`
  const { scope } = await loadWorker(sdk)
  const port = replyPort()
  scope.deliver({
    type: 'prepare',
    port,
    url: target,
    moduleUrl: `data:text/javascript,${encodeURIComponent(sdk)}`,
    wasmUrl: 'https://ccdp.test/ccdp/assets/tlsn/v0.7.0/tlsn_wasm_bg.wasm',
    notaryAddress: 'https://notary.test',
  })
  await expect.poll(() => port.replied('error')).toBe(true)
  expect(port.postMessage.mock.calls.map(([m]) => m)).toEqual([
    {
      type: 'error',
      message: expect.stringMatching(/^Failed to fetch \(tlsn_wasm_bg\.wasm after \d+\.\d s\)$/),
    },
  ])
})

it('rejects a socket closed immediately after opening [LIBID-PROVER-018]', async () => {
  const w = await preparing()
  await w.resolve()
  w.open()
  w.socket.close()
  await expect.poll(() => w.port.close.mock.calls.length).toBe(1)
  expect(w.port.postMessage.mock.calls.map(([m]) => m)).toEqual([
    { type: 'initialized' },
    { type: 'error', message: expect.any(String) },
  ])
  expect(w.hooks.setup).not.toHaveBeenCalled()
})

it.each(['closed', 'send throws'])(
  'surfaces %s socket writes to the SDK without awaiting its discarded Promise',
  async (failure) => {
    const w = await preparing()
    await w.resolve()
    w.open()
    await expect.poll(() => w.hooks.setup.mock.calls.length).toBe(1)
    const [io] = w.hooks.setup.mock.calls[0]
    const expected = new Error(
      failure === 'closed' ? 'Notary WebSocket is not open' : 'Socket send failed',
    )
    if (failure === 'closed') w.socket.readyState = 3
    else
      w.socket.send = () => {
        throw expected
      }
    let caught: unknown
    try {
      // The pinned SDK catches synchronous throws but does not await write promises.
      // Consume a rejected promise only to keep the failing regression test handled.
      void io.write(new Uint8Array([1])).catch(() => {})
    } catch (error) {
      caught = error
    }
    expect(caught).toEqual(expected)
  },
)

/**
 * Sessions as X runs them, on one worker: `b` is prepared once `a` is set up. Each setup writes
 * one frame and waits for the notary's answer; `send` stands in for the SDK's request. Every
 * socket starts out connecting and records what it is sent, and the readyState of each socket
 * made before it.
 */
async function serial() {
  const made: (Socket & { sent: unknown[]; before: number[] })[] = []
  const setup = vi.fn(async (io: Io) => {
    await io.write(muxFrame(DATA, 1))
    if ((await io.read()) === null) throw new Error('unexpected end of file')
  })
  const send = vi.fn(async (_io: Io) => {})
  vi.stubGlobal('tlsnSerialTest', { setup, send })
  const { prepare } = await loadWorker(
    `export default async()=>{};export async function initialize(){};export class Prover {async setup(io){this.io=io;await globalThis.tlsnSerialTest.setup(io)}async send_request(){await globalThis.tlsnSerialTest.send(this.io)}transcript(){return{sent:[],recv:[]}}}`,
    class extends Socket {
      sent: unknown[] = []
      before = made.map((socket) => socket.readyState)
      constructor() {
        super()
        this.readyState = Socket.CONNECTING
        made.push(this)
      }
      override send(data?: unknown) {
        this.sent.push(data)
      }
    },
  )
  // The worker's clock, frozen so connect-ms reads exactly.
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
  const a = replyPort()
  const b = replyPort()
  return {
    made,
    setup,
    send,
    clock,
    a,
    b,
    prepare,
    open(socket: Socket) {
      socket.readyState = Socket.OPEN
      socket.dispatchEvent(new Event('open'))
    },
    answer(socket: Socket) {
      socket.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(1) }))
    },
    close(socket: Socket, code: number, reason = '') {
      socket.readyState = 3
      socket.dispatchEvent(
        Object.assign(new Event('close'), { code, reason, wasClean: code !== 1006 }),
      )
    },
    /** Prepare `a`, open its socket after `connectMs` and wait until its setup has written. */
    async setUpA(connectNext: boolean, connectMs = 0) {
      prepare(a, target, connectNext)
      await expect.poll(() => made.length).toBe(1)
      expect(made[0].before).toEqual([])
      clock.mockReturnValue(1_000 + connectMs)
      this.open(made[0])
      await expect.poll(() => setup.mock.calls.length).toBe(1)
    },
  }
}

it.each([true, false])(
  "with connectNext %s, opens the next session's socket early only if set, once its own is open, and sends it nothing before that session sets up on it [LIBID-PROVER-018]",
  async (connectNext) => {
    const w = await serial()
    await w.setUpA(connectNext)
    expect(w.made).toHaveLength(connectNext ? 2 : 1)
    if (connectNext) w.open(w.made[1])
    w.answer(w.made[0])
    await expect.poll(() => w.a.replied('prepared')).toBe(true)
    // Setup traffic went only to the session's own socket.
    expect(w.made.map(({ sent }) => sent.length)).toEqual(connectNext ? [1, 0] : [1])
    w.prepare(w.b)
    if (!connectNext) {
      await expect.poll(() => w.made.length).toBe(2)
      w.clock.mockReturnValue(1_250)
      w.open(w.made[1])
    }
    await expect.poll(() => w.setup.mock.calls.length).toBe(2)
    expect(w.made).toHaveLength(2)
    expect(w.made[1].sent).toHaveLength(1)
    w.answer(w.made[1])
    await expect.poll(() => w.b.replied('prepared')).toBe(true)
    expect(w.b.postMessage).toHaveBeenLastCalledWith({
      type: 'prepared',
      attributes: { 'connect-ms': connectNext ? 0 : 250 },
    })
  },
)

it.each([
  ['made 10 s ago', (w: Awaited<ReturnType<typeof serial>>) => w.clock.mockReturnValue(11_000)],
  [
    'closed by the notary',
    (w: Awaited<ReturnType<typeof serial>>) =>
      w.close(w.made[1], 1008, 'no session data within the setup deadline'),
  ],
  [
    'that failed to open',
    (w: Awaited<ReturnType<typeof serial>>) => {
      w.made[1].dispatchEvent(new Event('error'))
      w.close(w.made[1], 1006)
    },
  ],
])(
  "replaces an early socket %s, and names only the replacement's close [LIBID-PROVER-018]",
  async (name, drop) => {
    const w = await serial()
    await w.setUpA(true)
    if (name !== 'that failed to open') w.open(w.made[1])
    w.answer(w.made[0])
    await expect.poll(() => w.a.replied('prepared')).toBe(true)
    drop(w)
    w.prepare(w.b)
    await expect.poll(() => w.made.length).toBe(3)
    // Closed only once its replacement was made, so Firefox does not hold the replacement back.
    expect(w.made[2].before).toEqual([1, name === 'made 10 s ago' ? 1 : 3])
    expect(w.made[1].readyState).toBe(3)
    w.open(w.made[2])
    await expect.poll(() => w.setup.mock.calls.length).toBe(2)
    expect(w.made.map(({ sent }) => sent.length)).toEqual([1, 0, 1])
    w.close(w.made[2], 1006)
    await expect.poll(() => w.b.replied('error')).toBe(true)
    expect(w.b.postMessage).toHaveBeenLastCalledWith({
      type: 'error',
      message: 'unexpected end of file (notary connection closed: 1006 silent 0.0 s)',
    })
  },
)

it('takes an early socket still connecting and waits for its open [LIBID-PROVER-018]', async () => {
  const w = await serial()
  await w.setUpA(true)
  w.answer(w.made[0])
  await expect.poll(() => w.a.replied('prepared')).toBe(true)
  w.clock.mockReturnValue(2_000)
  w.prepare(w.b)
  await expect.poll(() => w.b.replied('initialized')).toBe(true)
  expect(w.made).toHaveLength(2)
  expect(w.setup).toHaveBeenCalledOnce()
  w.clock.mockReturnValue(2_400)
  w.open(w.made[1])
  await expect.poll(() => w.setup.mock.calls.length).toBe(2)
  w.answer(w.made[1])
  await expect.poll(() => w.b.replied('prepared')).toBe(true)
  expect(w.made).toHaveLength(2)
  expect(w.b.postMessage).toHaveBeenLastCalledWith({
    type: 'prepared',
    attributes: { 'connect-ms': 400 },
  })
})

/** A Data frame opening a TLS record of `type`, as the mux writes one: header, then payload. */
function tlsRecord(type: number) {
  const frame = muxFrame(DATA, 6).fill(type, 14, 15)
  return [frame.subarray(0, 14), frame.subarray(14)]
}

/** Lets every pending continuation run; the worker's timeouts are fake from `upload` on. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Set `b` up on the early socket after `a` took `connectMs` to connect, and `b` waited `waitedMs`
 * for it to open: a first turn of 45 bytes, then, once the notary answers, an upload whose header
 * and payload are written apart.
 */
async function upload(connectMs: number, waitedMs = 0) {
  const w = await serial()
  await w.setUpA(true, connectMs)
  if (!waitedMs) w.open(w.made[1])
  w.answer(w.made[0])
  await expect.poll(() => w.a.replied('prepared')).toBe(true)
  const first = muxFrame(DATA, 45)
  const bulk = muxFrame(DATA, 4108)
  let written = false
  w.setup.mockImplementationOnce(async (io: Io) => {
    await io.write(first)
    await io.read()
    await io.write(bulk.subarray(0, 14))
    await io.write(bulk.subarray(14))
    written = true
    await io.read()
  })
  w.prepare(w.b)
  if (waitedMs) {
    await expect.poll(() => w.b.replied('initialized')).toBe(true)
    w.clock.mockReturnValue(1_000 + connectMs + waitedMs)
    w.open(w.made[1])
  }
  await expect.poll(() => w.made[1].sent).toEqual([first])
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  w.answer(w.made[1])
  await settle()
  expect(written).toBe(true)
  return { ...w, uploaded: [first, bulk.subarray(0, 14), bulk.subarray(14)] }
}

it("holds the next session's upload until the first session has written its request [LIBID-PROVER-018]", async () => {
  const w = await upload(600)
  // A TLS 1.2 request: ClientHello, then the key exchange, each answered, then the request.
  w.send.mockImplementationOnce(async (io: Io) => {
    for (const type of [22, 22]) {
      for (const part of tlsRecord(type)) await io.write(part)
      await io.read()
    }
    for (const part of tlsRecord(23)) await io.write(part)
  })
  w.a.send({ type: 'send', request })
  for (const handshake of [3, 5]) {
    await settle()
    expect(w.made[0].sent).toHaveLength(handshake)
    expect(w.made[1].sent).toHaveLength(1)
    w.answer(w.made[0])
  }
  await settle()
  expect(w.made[0].sent).toHaveLength(7)
  expect(w.made[1].sent).toEqual(w.uploaded)
})

it("holds the next session's upload at most as long as the first session's connect [LIBID-PROVER-018]", async () => {
  const w = await upload(600)
  expect(w.made[1].sent).toHaveLength(1)
  vi.advanceTimersByTime(599)
  expect(w.made[1].sent).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(w.made[1].sent).toEqual(w.uploaded)
})

it("holds the next session's upload no longer than the part of the connect it skipped [LIBID-PROVER-018]", async () => {
  const w = await upload(600, 400)
  expect(w.made[1].sent).toHaveLength(1)
  vi.advanceTimersByTime(199)
  expect(w.made[1].sent).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(w.made[1].sent).toEqual(w.uploaded)
})

it("does not hold the next session's upload when it waited a whole connect for its socket [LIBID-PROVER-018]", async () => {
  const w = await upload(600, 600)
  expect(w.made[1].sent).toEqual(w.uploaded)
})
