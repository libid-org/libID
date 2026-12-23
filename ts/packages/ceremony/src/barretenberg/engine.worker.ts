import { BackendType, Barretenberg, Crs } from '@aztec-foundation/bb.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import initACVM, { executeProgram } from '@noir-lang/acvm_js'
import { Noir } from '@noir-lang/noir_js'
import initAbi from '@noir-lang/noirc_abi'
import { errorMessage, toCeremonyError } from '../errors.js'
import { now, type OperationEvent, operation } from '../events.js'
import { loading } from '../response.js'
import { MIN_PROOF_THREADS, workerThreads } from '../threads.js'
import { FIELD_BYTES, PROVING_SETTINGS } from './parameters.js'
import type { FromWorker, Preload, RawProof, ToWorker } from './protocol.js'

type Circuit = ConstructorParameters<typeof Noir>[0]

type Api = Awaited<ReturnType<typeof Barretenberg.new>>

type ProvingCircuit = Parameters<Api['circuitProve']>[0]['circuit']

const send = (message: FromWorker): void => self.postMessage(message)

const emit = (event: OperationEvent) => send({ type: 'event', event })

const span = <T>(event: string, work: () => Promise<T>) => operation(emit, event, work)

/** bb.js's iOS maximum: 2^14 WebAssembly pages, 1 GiB. */
const IOS_MAX_MEMORY_PAGES = 2 ** 14

/** The write has already had the duration of proving. Give it one last second after delivery. */
const CACHE_GRACE_MS = 1000

/**
 * A backend holding only the BN254 SRS. bb.js's own setup also fetches 4 MiB of Grumpkin points,
 * which ZK-Honk/Keccak proofs never read; this mirrors the rest of that setup, overlapping WASM
 * thread-pool startup with CRS loading and keeping decompressed-point caching off the proving
 * critical path. A failed setup releases the backend, including one that resolves afterwards.
 */
async function bn254Backend(
  threads: number,
  { wasmPath, crsPath, srsPoints }: Preload,
): Promise<{ api: Api; caching: Promise<void> }> {
  const options = { backend: BackendType.Wasm, threads, wasmPath, crsPath, skipSrsInit: true }
  // bb.js reserves 4 GiB of shared memory unless the user agent names an iPhone or iPad. Safari on
  // an iPad asking for desktop sites names a Mac, and WebKit throws RangeError "Out of memory" at
  // that reservation. Retry with the 1 GiB bb.js gives iOS, where every circuit proves.
  const creating = loading(wasmPath, () =>
    Barretenberg.new(options).catch((error: unknown) => {
      if (!(error instanceof RangeError)) throw error
      return Barretenberg.new({ ...options, memory: { maximum: IOS_MAX_MEMORY_PAGES } })
    }),
  )
  const points = loading(new URL('g1_compressed.dat', crsPath).href, () =>
    Crs.new(srsPoints, crsPath),
  )
  let api: Api
  let crs: Crs
  try {
    ;[api, crs] = await Promise.all([creating, points])
  } catch (error) {
    void creating.then(
      (late) => late.destroy().catch(() => {}),
      () => {},
    )
    throw error
  }
  try {
    const { pointsBuf } = await api.srsInitSrs({
      pointsBuf: crs.getG1Data(),
      numPoints: crs.numPoints,
      g2Point: crs.getG2Data(),
    })
    // Writing decompressed points to IndexedDB only warms future ceremonies; do not hold proving.
    const caching =
      pointsBuf.length > 0
        ? Promise.resolve()
            .then(() => crs.cacheUncompressed(pointsBuf))
            .catch(() => {})
        : Promise.resolve()
    return { api, caching }
  } catch (error) {
    await api.destroy().catch(() => {})
    throw error
  }
}

/** Decode the circuit in one allocation where supported, without iterating a large string. */
function decodeBytecode(encoded: string): Uint8Array {
  const bytes = Uint8Array as typeof Uint8Array & { fromBase64?(text: string): Uint8Array }
  if (bytes.fromBase64) return bytes.fromBase64(encoded)
  const binary = atob(encoded)
  const result = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i)
  return result
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  // Response rejects SharedArrayBuffer views; copy only when backed by shared memory.
  const input =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : Uint8Array.from(bytes)
  const stream = new Response(input).body!.pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

interface Resources {
  noir: Noir
  compiled: Circuit
  circuit: ProvingCircuit
}

/** One circuit's backend, resources and single proof, from preload to result. */
class EngineWorker {
  #event = 'zk-proof-preparation'
  #done = false
  #proving = false
  #resources: Promise<Resources> | null = null
  #backend: Promise<{ api: Api; caching: Promise<void> }> | null = null

  receive(message: ToWorker): void {
    const work = message.type === 'preload' ? this.#preload(message) : this.#prove(message)
    void work.catch((error) => this.#fail(error))
  }

  #destroyBackend(): Promise<void> {
    const pending = this.#backend
    this.#backend = null
    return pending ? pending.then(({ api }) => api.destroy()) : Promise.resolve()
  }

  #fail(error: unknown): void {
    if (this.#done) return
    this.#done = true
    // Also releases a backend that finishes initializing after a sibling failed.
    void this.#destroyBackend().catch(() => {})
    const failure = toCeremonyError(error, this.#event)
    send({ type: 'error', message: errorMessage(failure), event: failure.event })
  }

  /** Start bb, circuit/key and Noir loading together; any failure reports at once. */
  async #preload(message: Preload): Promise<void> {
    if (this.#resources || this.#done) throw new Error('Duplicate engine initialization')
    // bb.js shares its memory exactly when SharedArrayBuffer and isolation are present.
    if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
      throw new Error('Proof worker requires cross-origin isolation')
    }
    const threads = workerThreads(message.threads)
    if (!Number.isInteger(threads) || threads < MIN_PROOF_THREADS)
      throw new Error('Multithreaded backend unavailable')
    this.#backend = span('proof-backend-initialization', () => bn254Backend(threads, message))
    this.#resources = loadResources(message)
    const [, { compiled }] = await Promise.all([this.#backend, this.#resources])
    if (this.#proving || this.#done) return
    // A head start while the inputs are still to come: the first witness in a fresh browser is
    // slower than later ones. ACVM reads the whole program, then stops for want of inputs.
    try {
      await executeProgram(decodeBytecode(compiled.bytecode), new Map(), async () => [])
    } catch {
      /* The proof does its own run. */
    }
  }

  async #prove(message: Extract<ToWorker, { type: 'prove' }>): Promise<void> {
    const [backend, resources] = [this.#backend, this.#resources]
    if (!backend || !resources || this.#proving) throw new Error('Proof engine is not ready')
    this.#proving = true
    // Preparation ends once the inputs, the resources and the backend are all here.
    let waiting = 2
    const prepared = () => {
      if (--waiting === 0 && !this.#done)
        emit({ event: 'zk-proof-preparation', phase: 'finished', timestamp: now() })
    }
    void backend.then(prepared, () => {})
    const { noir, circuit } = await resources
    if (this.#done) return
    prepared()
    this.#event = 'zk-proof-generation'
    emit({ event: this.#event, phase: 'started', timestamp: now() })
    const [{ api, caching }, { witness }] = await Promise.all([
      backend,
      span('witness', () =>
        noir.execute(message.inputs as Parameters<typeof noir.execute>[0]).catch((error) => {
          // Only circuits built with --circuit-debug-symbols carry a source call stack.
          if (error?.noirCallStack) console.error('[ceremony] Noir call stack', error.noirCallStack)
          throw error
        }),
      ),
    ])
    if (this.#done) return
    const generated = await span('proof', async () =>
      api.circuitProve({ circuit, witness: await inflate(witness), settings: PROVING_SETTINGS }),
    )
    if (this.#done) return
    const proof = new Uint8Array(generated.proof.length * FIELD_BYTES)
    generated.proof.forEach((field, i) => {
      proof.set(field, i * FIELD_BYTES)
    })
    const result: RawProof = {
      proof,
      publicInputs: generated.publicInputs.map((field) => `0x${bytesToHex(field)}`),
    }
    emit({ event: this.#event, phase: 'finished', timestamp: now() })
    // The proof is finished; failing to release the backend cannot take it back.
    await span('proof-backend-destroy', () => this.#destroyBackend()).catch(() => {})
    if (this.#done) return
    this.#done = true
    send({ type: 'result', result })
    // Only the best-effort IndexedDB write can still need this worker.
    const timer = setTimeout(() => self.close(), CACHE_GRACE_MS)
    void caching.then(() => {
      clearTimeout(timer)
      self.close()
    })
  }
}

/** The circuit, its released key and the Noir runtime that executes its witness. */
async function loadResources(message: Preload): Promise<Resources> {
  const [{ compiled, circuit }] = await Promise.all([
    span('proof-circuit-load', async () => {
      const [response, keyResponse] = await Promise.all(
        [message.circuitUrl, message.verificationKeyUrl].map((url) =>
          fetch(url, { credentials: 'same-origin', redirect: 'error' }),
        ),
      )
      if (!response.ok || !keyResponse.ok) throw new Error('Circuit resource request failed')
      const [compiled, key] = await Promise.all([
        response.json() as Promise<Circuit>,
        keyResponse.arrayBuffer(),
      ])
      // An empty key asks bb to recompute it; a missing release artifact must fail instead.
      if (!key.byteLength) throw new Error('Empty verification key')
      return {
        compiled,
        circuit: {
          name: 'circuit',
          bytecode: await inflate(decodeBytecode(compiled.bytecode)),
          verificationKey: new Uint8Array(key),
        },
      }
    }),
    span('proof-wasm-load', async () => {
      // Bundled worker URLs cannot infer wasm-bindgen's original sibling WASM paths.
      // Noir must share these initialized ACVM/ABI modules, not load a second copy.
      await Promise.all([
        initACVM({ module_or_path: message.acvmUrl }),
        initAbi({ module_or_path: message.abiUrl }),
      ])
    }),
  ])
  return { noir: new Noir(compiled), compiled, circuit }
}

const engine = new EngineWorker()

emit({ event: 'proof-worker-bootstrap', phase: 'finished', timestamp: now() })

self.addEventListener('message', (event: MessageEvent<ToWorker>) => engine.receive(event.data))
