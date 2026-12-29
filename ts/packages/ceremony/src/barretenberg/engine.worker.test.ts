import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { posted, stubWorkerScope } from '../testing/workers.js'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  initialize: vi.fn(),
  acvm: vi.fn(),
  abi: vi.fn(),
  load: vi.fn(),
  execute: vi.fn(),
  prove: vi.fn(),
  destroy: vi.fn(),
  stored: vi.fn(),
  store: vi.fn(),
  forget: vi.fn(),
  /** The pins of decompressed points, by count. */
  pins: {} as Record<number, string>,
  srsInit: vi.fn(),
}))

vi.mock('@noir-lang/acvm_js', () => ({ default: mocks.acvm, executeProgram: mocks.load }))

vi.mock('@noir-lang/noirc_abi', () => ({ default: mocks.abi }))

vi.mock('@noir-lang/noir_js', () => ({
  Noir: class {
    execute = mocks.execute
  },
}))

vi.mock('@aztec-foundation/bb.js', () => ({
  BackendType: { Wasm: 'Wasm' },
  Barretenberg: { new: mocks.create },
}))

vi.mock('idb-keyval', () => ({ get: mocks.stored, set: mocks.store, del: mocks.forget }))

vi.mock('./parameters.js', async (original) => ({
  ...(await original<typeof import('./parameters.js')>()),
  DECOMPRESSED_G1_SHA256: mocks.pins,
}))

const g1 = Uint8Array.of(1)
const g2 = Uint8Array.of(2)

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Decompressed points of twice the preload's size, whose leading half is pinned. */
const points = new Uint8Array(2 ** 18 * 64).map((_, i) => i % 251)
mocks.pins[2 ** 17] = sha256(points.subarray(0, 2 ** 17 * 64))

/** Requests that fail: with a network error to throw, or a refused response. */
const failing = new Map<string, Error | Response>()

beforeEach(() => {
  vi.stubGlobal('navigator', { hardwareConcurrency: 4 })
})

afterEach(() => {
  failing.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.resetModules()
})

const preload = {
  type: 'preload',
  circuitUrl: 'https://ccdp.test/circuit.json',
  verificationKeyUrl: 'https://ccdp.test/vk',
  threads: 4,
  acvmUrl: '/acvm.wasm',
  abiUrl: '/abi.wasm',
  wasmPath: '/bb.wasm',
  srsPoints: 2 ** 17,
  g1Url: `https://ccdp.test/ccdp/assets/crs/${sha256(g1)}/g1_compressed.dat`,
  g2Url: `https://ccdp.test/ccdp/assets/crs/${sha256(g2)}/g2.dat`,
}

/** Whether `url` was fetched. */
const fetched = (request: { mock: { calls: unknown[][] } }, url: string) =>
  request.mock.calls.some(([requested]) => requested === url)

const witness = () => ({ witness: gzipSync(Uint8Array.of(4, 5, 6)) })

/**
 * Boot the proof worker and deliver its preload. `isolated` is the scope's cross-origin
 * isolation; `threads` the requested proof threads.
 */
async function worker(
  key: Response | Promise<Response> = new Response(Uint8Array.of(11, 12)),
  // `threads` absent sends the preload's request; present, even undefined, replaces it.
  {
    isolated = true,
    waitsForRelease,
    ...requested
  }: { isolated?: boolean; threads?: number; waitsForRelease?: boolean } = {},
) {
  const threads = 'threads' in requested ? requested.threads : preload.threads
  const request = vi.fn(async (url: string) => {
    const failure = failing.get(url)
    if (failure instanceof Error) throw failure
    if (failure) return failure.clone()
    if (url === preload.g1Url) return new Response(g1)
    if (url === preload.g2Url) return new Response(g2)
    if (url.endsWith('/vk')) return key
    return new Response(
      JSON.stringify({ bytecode: gzipSync(Uint8Array.of(1, 2, 3)).toString('base64') }),
    )
  })
  const scope = stubWorkerScope({
    crossOriginIsolated: isolated,
    location: { origin: 'https://ccdp.test' },
  })
  vi.stubGlobal('fetch', request)
  mocks.create.mockImplementation(async () => {
    await mocks.initialize()
    return { circuitProve: mocks.prove, destroy: mocks.destroy, srsInitSrs: mocks.srsInit }
  })
  mocks.load.mockRejectedValue(new Error('missing assignment for witness index 0'))
  mocks.stored.mockResolvedValue(undefined)
  mocks.store.mockResolvedValue(undefined)
  mocks.forget.mockResolvedValue(undefined)
  mocks.srsInit.mockResolvedValue({ pointsBuf: new Uint8Array() })
  mocks.execute.mockResolvedValue(witness())
  mocks.destroy.mockResolvedValue(undefined)
  mocks.prove.mockResolvedValue({
    proof: [new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)],
    publicInputs: [new Uint8Array(32), new Uint8Array(32).fill(255)],
  })
  await import('./engine.worker.js')
  scope.deliver({ ...preload, threads, ...(waitsForRelease && { waitsForRelease }) })
  const { postMessage } = scope
  return {
    send: scope.deliver,
    close: scope.close,
    prove: (inputs: Record<string, unknown>) => scope.deliver({ type: 'prove', inputs }),
    request,
    postMessage,
    has: (type: string) => posted(postMessage, type),
    /** Whether the worker has reported `event` finished. */
    finished: (event: string) =>
      postMessage.mock.calls.some(
        ([m]) => m.event?.event === event && m.event?.phase === 'finished',
      ),
    /** Whether both resource spans have finished, so the worker can execute a witness. */
    loaded: () =>
      ['proof-circuit-load', 'proof-wasm-load'].every((event) =>
        postMessage.mock.calls.some(
          ([m]) => m.event?.event === event && m.event?.phase === 'finished',
        ),
      ),
    errors: () => postMessage.mock.calls.filter(([m]) => m.type === 'error').map(([m]) => m),
  }
}

it('uses the released VK with exact ZK Keccak settings and preserves proof encoding [LIBID-PROVER-001]', async () => {
  const w = await worker()
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({ fixture: 1 })
  await expect.poll(() => w.has('result')).toBe(true)
  expect(w.request).toHaveBeenCalledWith('https://ccdp.test/vk', {
    credentials: 'same-origin',
    redirect: 'error',
  })
  expect(mocks.prove).toHaveBeenCalledExactlyOnceWith({
    circuit: {
      name: 'circuit',
      bytecode: Uint8Array.of(1, 2, 3),
      verificationKey: Uint8Array.of(11, 12),
    },
    witness: Uint8Array.of(4, 5, 6),
    settings: {
      ipaAccumulation: false,
      oracleHashType: 'keccak',
      disableZk: false,
      optimizedSolidityVerifier: false,
    },
  })
  expect(w.postMessage.mock.calls.find(([m]) => m.type === 'result')![0].result).toEqual({
    proof: Uint8Array.from([...new Uint8Array(32).fill(7), ...new Uint8Array(32).fill(8)]),
    publicInputs: [`0x${'00'.repeat(32)}`, `0x${'ff'.repeat(32)}`],
  })
  expect(mocks.destroy).toHaveBeenCalledOnce()
  expect(w.close).toHaveBeenCalledOnce()
  expect(w.postMessage.mock.invocationCallOrder.at(-1)).toBeLessThan(
    w.close.mock.invocationCallOrder[0],
  )
})

it.each(['before', 'after'])(
  'loads the circuit into ACVM while idle, and not for a proof requested %s that',
  async (when) => {
    const w = await worker()
    // Short of memory, it can throw before it returns a promise.
    mocks.load.mockImplementationOnce(() => {
      throw new RangeError('out of memory')
    })
    if (when === 'after') await expect.poll(() => mocks.load.mock.calls.length).toBe(1)
    w.prove({ fixture: 1 })
    await expect.poll(() => w.has('result')).toBe(true)
    expect(w.errors()).toEqual([])
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith({ fixture: 1 })
    if (when === 'before') expect(mocks.load).not.toHaveBeenCalled()
    else
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
        Uint8Array.from(gzipSync(Uint8Array.of(1, 2, 3))),
        new Map(),
        expect.any(Function),
      )
  },
)

it('loads the same circuit on browsers without Uint8Array.fromBase64', async () => {
  const native = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64')
  try {
    if (native) Object.defineProperty(Uint8Array, 'fromBase64', { value: undefined })
    const w = await worker()
    await expect.poll(() => w.loaded()).toBe(true)
    w.prove({})
    await expect.poll(() => w.has('result')).toBe(true)
    expect(mocks.prove.mock.calls[0][0].circuit.bytecode).toEqual(Uint8Array.of(1, 2, 3))
  } finally {
    if (native) Object.defineProperty(Uint8Array, 'fromBase64', native)
  }
})

it('delivers a finished proof even when releasing the backend fails', async () => {
  const w = await worker()
  mocks.destroy.mockRejectedValue(new Error('destroy failed'))
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({ fixture: 1 })
  await expect.poll(() => w.has('result')).toBe(true)
  expect(w.errors()).toEqual([])
})

it.each(['missing', 'empty'])(
  'fails for a %s VK without falling back to recomputation [LIBID-PROVER-001]',
  async (kind) => {
    const w = await worker(new Response(null, { status: kind === 'missing' ? 404 : 200 }))
    await expect.poll(() => w.has('error')).toBe(true)
    expect(w.loaded()).toBe(false)
    expect(mocks.destroy).toHaveBeenCalledOnce()
    expect(mocks.prove).not.toHaveBeenCalled()
  },
)

it('preserves cleanup when bb rejects the supplied key [LIBID-PROVER-001]', async () => {
  const w = await worker()
  await expect.poll(() => w.loaded()).toBe(true)
  mocks.prove.mockRejectedValueOnce(new Error('Invalid verification key'))
  w.prove({})
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.has('result')).toBe(false)
  expect(mocks.prove).toHaveBeenCalledOnce()
  expect(mocks.destroy).toHaveBeenCalledOnce()
})

it.each(['backend', 'resources'])(
  'starts all preload branches before %s finishes [LIBID-PROVER-012]',
  async (first) => {
    const backend = Promise.withResolvers<void>()
    const acvm = Promise.withResolvers<void>()
    const abi = Promise.withResolvers<void>()
    const key = Promise.withResolvers<Response>()
    mocks.initialize.mockReturnValueOnce(backend.promise)
    mocks.acvm.mockReturnValueOnce(acvm.promise)
    mocks.abi.mockReturnValueOnce(abi.promise)
    const w = await worker(key.promise)
    // Each branch starts with its explicit emitted location.
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      backend: 'Wasm',
      threads: 4,
      wasmPath: '/bb.wasm',
      skipSrsInit: true,
    })
    expect(mocks.acvm).toHaveBeenCalledExactlyOnceWith({ module_or_path: '/acvm.wasm' })
    expect(mocks.abi).toHaveBeenCalledExactlyOnceWith({ module_or_path: '/abi.wasm' })
    for (const url of [preload.circuitUrl, preload.verificationKeyUrl, preload.g2Url])
      expect(fetched(w.request, url)).toBe(true)
    expect(w.loaded()).toBe(false)
    const resources = () => {
      acvm.resolve()
      abi.resolve()
      key.resolve(new Response(Uint8Array.of(11, 12)))
    }
    if (first === 'backend') {
      backend.resolve()
      await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
      expect(w.loaded()).toBe(false)
      resources()
    } else {
      resources()
      await expect.poll(() => w.finished('proof-circuit-load')).toBe(true)
      await expect.poll(() => w.loaded()).toBe(true)
      expect(mocks.load).not.toHaveBeenCalled()
      backend.resolve()
    }
    await expect.poll(() => w.loaded()).toBe(true)
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(w.finished('proof-worker-bootstrap')).toBe(true)
    // Loading the circuit into ACVM ahead reports nothing.
    await expect.poll(() => mocks.load.mock.calls.length).toBe(1)
    expect(new Set(w.postMessage.mock.calls.map(([m]) => m.event?.event))).toEqual(
      new Set([
        'proof-worker-bootstrap',
        'proof-backend-initialization',
        'proof-circuit-load',
        'proof-wasm-load',
      ]),
    )
    // Preparation still waits for the inputs.
    expect(w.finished('zk-proof-preparation')).toBe(false)
    expect(mocks.destroy).not.toHaveBeenCalled()
    expect(mocks.execute).not.toHaveBeenCalled()
    w.prove({})
    await expect.poll(() => w.has('result')).toBe(true)
    // With everything ready, preparation ends before generation starts.
    const marks = w.postMessage.mock.calls.map(([m]) => `${m.event?.event}/${m.event?.phase}`)
    const prepared = marks.indexOf('zk-proof-preparation/finished')
    expect(prepared).toBeGreaterThan(-1)
    expect(marks[prepared + 1]).toBe('zk-proof-generation/started')
  },
)

it.each(['cross-origin isolation', 'shared memory'])(
  'fails without %s before starting any preload branch [CSP-016] [LIBID-PROVER-015] [LIBID-OAUTH-010]',
  async (missing) => {
    if (missing === 'shared memory') vi.stubGlobal('SharedArrayBuffer', undefined)
    const w = await worker(undefined, { isolated: missing !== 'cross-origin isolation' })
    await expect.poll(() => w.has('error')).toBe(true)
    expect(w.errors()).toEqual([
      {
        type: 'error',
        event: 'zk-proof-preparation',
        message: 'Proof worker requires cross-origin isolation',
      },
    ])
    expect(mocks.create).not.toHaveBeenCalled()
    expect(w.request).not.toHaveBeenCalled()
    expect(mocks.acvm).not.toHaveBeenCalled()
  },
)

it.each([
  { threads: 1, hardwareConcurrency: 4 },
  { threads: 4, hardwareConcurrency: 1 },
  { threads: 4, hardwareConcurrency: undefined },
  { threads: Number.NaN, hardwareConcurrency: 4 },
])(
  'rejects $threads threads with worker hardware concurrency $hardwareConcurrency before preload [LIBID-PROVER-015] [LIBID-OAUTH-010]',
  async ({ threads, hardwareConcurrency }) => {
    vi.stubGlobal('navigator', { hardwareConcurrency })
    const w = await worker(undefined, { threads })
    await expect.poll(() => w.has('error')).toBe(true)
    expect(w.errors()).toEqual([
      {
        type: 'error',
        event: 'zk-proof-preparation',
        message: 'Multithreaded backend unavailable',
      },
    ])
    expect(mocks.create).not.toHaveBeenCalled()
    expect(w.request).not.toHaveBeenCalled()
  },
)

it.each([
  { threads: 4, hardwareConcurrency: 2, capped: 2 },
  { threads: 8, hardwareConcurrency: 16, capped: 4 },
  // Production sends no request; the worker's default of four is capped the same way.
  { threads: undefined, hardwareConcurrency: 2, capped: 2 },
  { threads: undefined, hardwareConcurrency: 16, capped: 4 },
])(
  'caps $threads requested bb threads at $capped with hardware concurrency $hardwareConcurrency [LIBID-PROVER-015]',
  async ({ threads, hardwareConcurrency, capped }) => {
    vi.stubGlobal('navigator', { hardwareConcurrency })
    const w = await worker(undefined, { threads })
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threads: capped }),
    )
  },
)

it('a duplicate preload fails once and releases the started backend', async () => {
  const w = await worker()
  w.send(preload)
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()).toEqual([
    { type: 'error', event: 'zk-proof-preparation', message: 'Duplicate engine initialization' },
  ])
  await expect
    .poll(() => w.finished('proof-circuit-load') && w.finished('proof-wasm-load'))
    .toBe(true)
  await expect.poll(() => mocks.destroy.mock.calls.length).toBe(1)
  expect(mocks.create).toHaveBeenCalledOnce()
  expect(mocks.load).not.toHaveBeenCalled()
})

it.each(['circuit', 'wasm'])(
  'fails promptly on %s loading and releases a late backend [LIBID-PROVER-014]',
  async (failure) => {
    const backend = Promise.withResolvers<void>()
    mocks.initialize.mockReturnValueOnce(backend.promise)
    if (failure === 'wasm') mocks.acvm.mockRejectedValueOnce(new Error('WASM load failed'))
    const w = await worker(
      failure === 'circuit'
        ? new Response(null, { status: 404 })
        : new Response(Uint8Array.of(11, 12)),
    )
    await expect.poll(() => w.has('error')).toBe(true)
    expect(mocks.destroy).not.toHaveBeenCalled()
    backend.resolve()
    await expect.poll(() => mocks.destroy.mock.calls.length).toBe(1)
    expect(w.loaded()).toBe(false)
    expect(mocks.prove).not.toHaveBeenCalled()
  },
)

it('releases an initialized backend when Noir loading fails [LIBID-PROVER-014]', async () => {
  const acvm = Promise.withResolvers<void>()
  mocks.acvm.mockReturnValueOnce(acvm.promise)
  const w = await worker()
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  acvm.reject(new Error('WASM load failed'))
  await expect.poll(() => w.has('error')).toBe(true)
  expect(mocks.destroy).toHaveBeenCalledOnce()
  expect(w.loaded()).toBe(false)
})

it.each([
  ['compressed', new Uint8Array(), false],
  ['decompressed', Uint8Array.of(9, 9), true],
])(
  'loads only the BN254 SRS the preload sizes, from %s points, from the CCDP copies, keeping any it decompresses [LIBID-ASSET-022]',
  async (_, pointsBuf, cached) => {
    mocks.srsInit.mockResolvedValueOnce({ pointsBuf })
    const w = await worker()
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    for (const url of [preload.g1Url, preload.g2Url])
      expect(w.request).toHaveBeenCalledWith(url, { credentials: 'same-origin', redirect: 'error' })
    expect(mocks.srsInit).toHaveBeenCalledExactlyOnceWith({
      pointsBuf: g1,
      numPoints: 2 ** 17,
      g2Point: g2,
    })
    if (cached) expect(mocks.store).toHaveBeenCalledExactlyOnceWith('g1Data', pointsBuf)
    else expect(mocks.store).not.toHaveBeenCalled()
  },
)

it.each([
  ['exactly', 2 ** 17 * 64, 2 ** 17 * 64],
  ['more than', 2 ** 18 * 64, 2 ** 17 * 64],
])(
  'proves from decompressed points stored at %s its size without downloading G1',
  async (_, size, expected) => {
    mocks.stored.mockResolvedValueOnce(points.slice(0, size))
    const w = await worker()
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(mocks.stored).toHaveBeenCalledExactlyOnceWith('g1Data')
    expect(fetched(w.request, preload.g1Url)).toBe(false)
    expect(fetched(w.request, preload.g2Url)).toBe(true)
    const { pointsBuf, numPoints } = mocks.srsInit.mock.calls[0][0]
    expect(numPoints).toBe(2 ** 17)
    // Compared as buffers: a diff of megabytes of points would take minutes.
    expect(pointsBuf.length).toBe(expected)
    expect(Buffer.from(points.buffer, 0, expected).equals(pointsBuf)).toBe(true)
  },
)

it.each([
  ['fewer points', async () => new Uint8Array(2 ** 16 * 64)],
  ['a refused IndexedDB', async () => Promise.reject(new DOMException('denied', 'SecurityError'))],
  [
    'no IndexedDB',
    () => {
      throw new ReferenceError('indexedDB is not defined')
    },
  ],
])('downloads compressed G1 with %s stored', async (_, stored) => {
  mocks.stored.mockImplementationOnce(stored)
  const w = await worker()
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  expect(fetched(w.request, preload.g1Url)).toBe(true)
  expect(mocks.srsInit.mock.calls[0][0].pointsBuf).toEqual(g1)
  expect(w.errors()).toEqual([])
})

it.each([
  ['exactly', 2 ** 17 * 64],
  ['more than', 2 ** 18 * 64],
])(
  'drops decompressed points stored at %s its size that do not match their pin, and downloads G1',
  async (_, size) => {
    const stored = points.slice(0, size)
    stored[2 ** 17 * 64 - 1] ^= 1
    mocks.stored.mockResolvedValueOnce(stored)
    // A refused deletion holds nothing back.
    mocks.forget.mockRejectedValueOnce(new DOMException('denied', 'InvalidStateError'))
    const w = await worker()
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(mocks.forget).toHaveBeenCalledExactlyOnceWith('g1Data')
    expect(fetched(w.request, preload.g1Url)).toBe(true)
    expect(mocks.srsInit.mock.calls[0][0].pointsBuf).toEqual(g1)
    expect(w.errors()).toEqual([])
  },
)

it('deletes wrong stored points, proves with fresh ones, and finds the good copy the next time', async () => {
  const size = 2 ** 17 * 64
  const store = new Map([['g1Data', new Uint8Array(size)]])
  const boot = async () => {
    mocks.stored.mockImplementationOnce(async (key) => store.get(key))
    mocks.forget.mockImplementationOnce(async (key) => void store.delete(key))
    mocks.store.mockImplementationOnce(async (key, value) => void store.set(key, value))
    const w = await worker()
    w.prove({ fixture: 1 })
    await expect.poll(() => w.has('result')).toBe(true)
    expect(w.errors()).toEqual([])
    return w
  }
  mocks.srsInit.mockResolvedValueOnce({ pointsBuf: points.slice(0, size) })
  const first = await boot()
  expect(mocks.forget).toHaveBeenCalledOnce()
  expect(fetched(first.request, preload.g1Url)).toBe(true)
  await expect.poll(() => store.has('g1Data')).toBe(true)
  vi.resetModules()
  const next = await boot()
  expect(fetched(next.request, preload.g1Url)).toBe(false)
  expect(mocks.forget).toHaveBeenCalledOnce()
})

it.each(['g1Url', 'g2Url'] as const)(
  'drops a stored %s copy that does not match its pin and loads it anew',
  async (file) => {
    const url = preload[file]
    const drop = vi.fn(async () => {
      failing.delete(url)
      return true
    })
    vi.stubGlobal('caches', { open: async () => ({ delete: drop }) })
    failing.set(url, new Response(Uint8Array.of(9)))
    const w = await worker()
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(drop).toHaveBeenCalledExactlyOnceWith(
      `https://ccdp.test/__libid_ceremony_cache__/${encodeURIComponent(`${url}\n`)}`,
    )
    expect(mocks.srsInit).toHaveBeenCalledExactlyOnceWith({
      pointsBuf: g1,
      numPoints: 2 ** 17,
      g2Point: g2,
    })
    expect(w.errors()).toEqual([])
  },
)

it('fails when a file loaded anew does not match its pin either', async () => {
  failing.set(preload.g1Url, new Response(Uint8Array.of(9)))
  const w = await worker()
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.request.mock.calls.filter(([url]) => url === preload.g1Url)).toHaveLength(2)
  expect(mocks.srsInit).not.toHaveBeenCalled()
  expect(mocks.prove).not.toHaveBeenCalled()
})

/** The instrumentation of the worker's `proof-backend-initialization` finish. */
const initialized = (w: Awaited<ReturnType<typeof worker>>) =>
  w.postMessage.mock.calls.find(
    ([m]) => m.event?.event === 'proof-backend-initialization' && m.event?.phase === 'finished',
  )?.[0].event.instrumentation

it.each([
  // WebKit refuses the reservation.
  ['RangeError', new RangeError('Out of memory')],
  // Chrome on Android reserves less, and bb's first allocation traps.
  ['RuntimeError', new WebAssembly.RuntimeError('unreachable')],
])(
  'retries a backend whose memory falls short, a %s, once with the iOS 1 GiB maximum, and reports it',
  async (name, error) => {
    mocks.initialize.mockRejectedValueOnce(error)
    const w = await worker()
    await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
    expect(mocks.create).toHaveBeenCalledTimes(2)
    expect(mocks.create.mock.calls[0][0].memory).toBeUndefined()
    expect(mocks.create.mock.calls[1][0]).toEqual({
      backend: 'Wasm',
      threads: 4,
      wasmPath: '/bb.wasm',
      skipSrsInit: true,
      memory: { maximum: 2 ** 14 },
    })
    expect(initialized(w)).toEqual({ attributes: { error: name } })
    // The failed attempt returned nothing to release; the retry's backend proves and is released.
    expect(mocks.destroy).not.toHaveBeenCalled()
    await expect.poll(() => w.loaded()).toBe(true)
    w.prove({})
    await expect.poll(() => w.has('result')).toBe(true)
    expect(mocks.prove).toHaveBeenCalledOnce()
    expect(mocks.destroy).toHaveBeenCalledOnce()
    expect(w.errors()).toEqual([])
  },
)

it('fails backend initialization as before when the retry traps too', async () => {
  mocks.initialize
    .mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'))
    .mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'))
  const w = await worker()
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()).toEqual([
    { type: 'error', event: 'proof-backend-initialization', message: 'unreachable' },
  ])
  expect(mocks.create).toHaveBeenCalledTimes(2)
  expect(mocks.srsInit).not.toHaveBeenCalled()
  expect(mocks.destroy).not.toHaveBeenCalled()
  expect(w.finished('proof-backend-initialization')).toBe(false)
})

it('tries once more after the notary ends where both attempts trap beside it', async () => {
  mocks.initialize
    .mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'))
    .mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'))
  const w = await worker(undefined, { waitsForRelease: true })
  await expect.poll(() => mocks.create.mock.calls.length).toBe(2)
  await new Promise((resolve) => setTimeout(resolve, 10))
  // Waiting, not failed: the notary's WASM still runs.
  expect(w.errors()).toEqual([])
  expect(w.finished('proof-backend-initialization')).toBe(false)
  w.send({ type: 'released' })
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  expect(mocks.create).toHaveBeenCalledTimes(3)
  expect(mocks.create.mock.calls[2][0].memory).toEqual({ maximum: 2 ** 14 })
  expect(initialized(w)).toEqual({ attributes: { error: 'RuntimeError-deferred' } })
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  await expect.poll(() => w.has('result')).toBe(true)
  expect(w.errors()).toEqual([])
})

it('fails backend initialization when the attempt after the notary traps too', async () => {
  mocks.initialize.mockRejectedValue(new WebAssembly.RuntimeError('unreachable'))
  const w = await worker(undefined, { waitsForRelease: true })
  await expect.poll(() => mocks.create.mock.calls.length).toBe(2)
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(w.errors()).toEqual([])
  expect(mocks.create).toHaveBeenCalledTimes(2)
  w.send({ type: 'released' })
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()).toEqual([
    { type: 'error', event: 'proof-backend-initialization', message: 'unreachable' },
  ])
  expect(mocks.create).toHaveBeenCalledTimes(3)
})

it('does not wait for the notary after an error other than memory', async () => {
  mocks.initialize
    .mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'))
    .mockRejectedValueOnce(new Error('thread pool failed'))
  const w = await worker(undefined, { waitsForRelease: true })
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()[0].message).toBe('thread pool failed')
  expect(mocks.create).toHaveBeenCalledTimes(2)
})

it('reports no retry for a backend created at once', async () => {
  const w = await worker()
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  expect(mocks.create).toHaveBeenCalledOnce()
  expect(initialized(w)).toBeUndefined()
})

it.each([
  [
    'backend',
    'bb.wasm',
    () => mocks.initialize.mockRejectedValueOnce(new TypeError('Load failed')),
  ],
  ['G1', 'g1_compressed.dat', () => failing.set(preload.g1Url, new TypeError('Load failed'))],
  ['G2', 'g2.dat', () => failing.set(preload.g2Url, new TypeError('Load failed'))],
])('names the file a network failure loading the %s hit', async (_, file, fail) => {
  fail()
  const w = await worker()
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()[0].message).toMatch(new RegExp(`^Load failed \\(${file} after \\d+ s\\)`))
})

it.each([
  [
    'another failure creating it',
    () => mocks.initialize.mockRejectedValueOnce(new Error('wasm fetch failed')),
  ],
  // A short reservation traps at creation, at bb's first allocation; a later trap is not one.
  [
    'a trap loading its SRS',
    () => mocks.srsInit.mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable')),
  ],
])('does not retry the backend after %s', async (_, fail) => {
  fail()
  const w = await worker()
  await expect.poll(() => w.has('error')).toBe(true)
  expect(mocks.create).toHaveBeenCalledOnce()
})

it('releases the backend when its SRS cannot be loaded [LIBID-PROVER-014]', async () => {
  const backend = Promise.withResolvers<void>()
  mocks.initialize.mockReturnValueOnce(backend.promise)
  failing.set(preload.g1Url, new Response(null, { status: 404 }))
  const w = await worker()
  // CRS loading starts concurrently with Barretenberg.new, not after it.
  expect(mocks.create).toHaveBeenCalledOnce()
  expect(mocks.stored).toHaveBeenCalledOnce()
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()[0].message).toBe('SRS request failed')
  expect(mocks.destroy).not.toHaveBeenCalled()
  backend.resolve()
  await expect.poll(() => mocks.destroy.mock.calls.length).toBe(1)
  expect(w.finished('proof-backend-initialization')).toBe(false)
})

it('starts CRS loading alongside Barretenberg initialization and keeps uncompressed caching off the proving path', async () => {
  const backend = Promise.withResolvers<void>()
  const cached = Promise.withResolvers<void>()
  mocks.initialize.mockReturnValueOnce(backend.promise)
  mocks.srsInit.mockResolvedValueOnce({ pointsBuf: Uint8Array.of(9, 9) })
  mocks.store.mockReturnValueOnce(cached.promise)
  const w = await worker()
  expect(mocks.create).toHaveBeenCalledOnce()
  expect(mocks.stored).toHaveBeenCalledOnce()
  expect(fetched(w.request, preload.g2Url)).toBe(true)
  await expect.poll(() => fetched(w.request, preload.g1Url)).toBe(true)
  expect(mocks.srsInit).not.toHaveBeenCalled()
  backend.resolve()
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  await expect.poll(() => w.loaded()).toBe(true)
  // Proving runs while uncompressed CRS caching is still in flight.
  w.prove({ fixture: 1 })
  await expect.poll(() => w.has('result')).toBe(true)
  expect(mocks.prove).toHaveBeenCalledOnce()
  expect(w.finished('zk-proof-generation')).toBe(true)
  expect(w.finished('proof-backend-destroy')).toBe(true)
  expect(w.close).not.toHaveBeenCalled()
  cached.reject(new Error('QuotaExceededError'))
  await expect.poll(() => w.close.mock.calls.length).toBe(1)
  expect(w.errors()).toEqual([])
  expect(mocks.destroy).toHaveBeenCalledOnce()
})

it.each(['finishes', 'stalls'])('closes after delivery when the CRS write %s', async (write) => {
  const cached = Promise.withResolvers<void>()
  mocks.srsInit.mockResolvedValueOnce({ pointsBuf: Uint8Array.of(9, 9) })
  mocks.store.mockReturnValueOnce(cached.promise)
  const w = await worker()
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  const delivered = Promise.withResolvers<void>()
  w.postMessage.mockImplementation(({ type }) => {
    if (type === 'result') delivered.resolve()
  })
  vi.useFakeTimers()
  w.prove({})
  await delivered.promise
  await vi.advanceTimersByTimeAsync(999)
  expect(w.close).not.toHaveBeenCalled()
  if (write === 'finishes') cached.resolve()
  await vi.advanceTimersByTimeAsync(write === 'finishes' ? 0 : 1)
  expect(w.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  expect(w.errors()).toEqual([])
  expect(mocks.destroy).toHaveBeenCalledOnce()
})

it('backend failure does not wait for pending resource loads [LIBID-PROVER-014]', async () => {
  const key = Promise.withResolvers<Response>()
  const backend = Promise.withResolvers<void>()
  mocks.initialize.mockReturnValueOnce(backend.promise)
  const w = await worker(key.promise)
  w.prove({ fixture: 1 })
  backend.reject(new Error('Backend unavailable'))
  await expect.poll(() => w.has('error')).toBe(true)
  expect(mocks.destroy).not.toHaveBeenCalled()
  // Nor do resources that load afterwards revive the inputs held for them.
  key.resolve(new Response(Uint8Array.of(11, 12)))
  await expect.poll(() => w.loaded()).toBe(true)
  await new Promise((resolve) => setTimeout(resolve))
  expect(mocks.execute).not.toHaveBeenCalled()
  expect(mocks.prove).not.toHaveBeenCalled()
  expect(w.finished('zk-proof-preparation')).toBe(false)
  expect(w.errors()).toHaveLength(1)
})

it.each(['witness', 'backend'])(
  'overlaps witness execution with backend initialization when %s finishes first [LIBID-PROVER-012]',
  async (first) => {
    const backend = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<{ witness: Uint8Array }>()
    mocks.initialize.mockReturnValueOnce(backend.promise)
    const w = await worker()
    mocks.execute.mockReturnValueOnce(pending.promise)
    await expect.poll(() => w.loaded()).toBe(true)
    w.prove({ fixture: 1 })
    await expect.poll(() => mocks.execute.mock.calls).toEqual([[{ fixture: 1 }]])
    expect(mocks.prove).not.toHaveBeenCalled()
    expect(w.finished('zk-proof-preparation')).toBe(false)
    const finishWitness = () => pending.resolve(witness())
    if (first === 'witness') finishWitness()
    else backend.resolve()
    await expect
      .poll(() => w.finished(first === 'witness' ? 'witness' : 'proof-backend-initialization'))
      .toBe(true)
    expect(mocks.prove).not.toHaveBeenCalled()
    expect(w.finished('zk-proof-preparation')).toBe(first === 'backend')
    if (first === 'witness') backend.resolve()
    else finishWitness()
    await expect.poll(() => w.has('result')).toBe(true)
    expect(mocks.prove).toHaveBeenCalledOnce()
    expect(mocks.destroy).toHaveBeenCalledOnce()
  },
)

it('reports witness failure promptly and destroys a late backend once [LIBID-PROVER-014]', async () => {
  const backend = Promise.withResolvers<void>()
  mocks.initialize.mockReturnValueOnce(backend.promise)
  const w = await worker()
  mocks.execute.mockRejectedValueOnce(new Error('Witness failed'))
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  await expect.poll(() => w.has('error')).toBe(true)
  expect(mocks.destroy).not.toHaveBeenCalled()
  backend.resolve()
  await expect.poll(() => mocks.destroy.mock.calls.length).toBe(1)
  expect(w.finished('zk-proof-preparation')).toBe(false)
  expect(mocks.prove).not.toHaveBeenCalled()
  expect(w.has('result')).toBe(false)
})

it('refuses a second preload while the finished proof releases its backend', async () => {
  const w = await worker()
  const destroyed = Promise.withResolvers<undefined>()
  mocks.destroy.mockReturnValueOnce(destroyed.promise)
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  await expect.poll(() => mocks.destroy.mock.calls.length).toBe(1)
  w.send(preload)
  await expect.poll(() => w.has('error')).toBe(true)
  expect(w.errors()[0].message).toBe('Duplicate engine initialization')
  destroyed.resolve(undefined)
  expect(mocks.create).toHaveBeenCalledOnce()
})

it('logs the Noir call stack of a witness failure from a debug-symbol circuit', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const w = await worker()
  const noirCallStack = ['main.nr:12:5']
  mocks.execute.mockRejectedValueOnce(Object.assign(new Error('Witness failed'), { noirCallStack }))
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  await expect.poll(() => w.has('error')).toBe(true)
  expect(log).toHaveBeenCalledExactlyOnceWith('[ceremony] Noir call stack', noirCallStack)
  log.mockRestore()
})

it('backend failure cannot wait for or revive a pending witness [LIBID-PROVER-014]', async () => {
  const backend = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<{ witness: Uint8Array }>()
  mocks.initialize.mockReturnValueOnce(backend.promise)
  const w = await worker()
  mocks.execute.mockReturnValueOnce(pending.promise)
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  backend.reject(new Error('Backend failed'))
  await expect.poll(() => w.has('error')).toBe(true)
  pending.resolve(witness())
  await expect.poll(() => w.finished('witness')).toBe(true)
  expect(w.errors()).toHaveLength(1)
  expect(mocks.prove).not.toHaveBeenCalled()
  expect(w.has('result')).toBe(false)
})

it('inflates a SharedArrayBuffer-backed witness without failing Response construction', async () => {
  const w = await worker()
  const gz = gzipSync(Uint8Array.of(4, 5, 6))
  const shared = new Uint8Array(new SharedArrayBuffer(gz.length))
  shared.set(gz)
  mocks.execute.mockResolvedValueOnce({ witness: shared })
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({ fixture: 1 })
  await expect.poll(() => w.has('result')).toBe(true)
  expect(mocks.prove).toHaveBeenCalledWith(
    expect.objectContaining({ witness: Uint8Array.of(4, 5, 6) }),
  )
})

it('a duplicate request fails once and cannot deliver a late proof [LIBID-PROVER-014]', async () => {
  const proof = Promise.withResolvers<unknown>()
  const w = await worker()
  mocks.prove.mockReturnValueOnce(proof.promise)
  await expect.poll(() => w.loaded()).toBe(true)
  w.prove({})
  await expect.poll(() => mocks.prove.mock.calls.length).toBe(1)
  w.prove({})
  await expect.poll(() => w.has('error')).toBe(true)
  proof.resolve({ proof: [new Uint8Array(32)], publicInputs: [] })
  await expect.poll(() => w.finished('proof')).toBe(true)
  expect(mocks.destroy).toHaveBeenCalledOnce()
  expect(w.errors()).toHaveLength(1)
  expect(w.has('result')).toBe(false)
})

it('holds inputs posted with the preload until its resources load, then finishes preparation', async () => {
  const key = Promise.withResolvers<Response>()
  const w = await worker(key.promise)
  w.prove({ fixture: 1 })
  await expect.poll(() => w.finished('proof-backend-initialization')).toBe(true)
  expect(w.finished('zk-proof-preparation')).toBe(false)
  expect(mocks.execute).not.toHaveBeenCalled()
  key.resolve(new Response(Uint8Array.of(11, 12)))
  await expect.poll(() => w.has('result')).toBe(true)
  expect(w.finished('zk-proof-preparation')).toBe(true)
  expect(mocks.execute).toHaveBeenCalledExactlyOnceWith({ fixture: 1 })
})
