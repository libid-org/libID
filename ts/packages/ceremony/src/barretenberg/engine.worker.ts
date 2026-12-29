import { BackendType, Barretenberg } from '@aztec-foundation/bb.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import initACVM, { executeProgram } from '@noir-lang/acvm_js'
import { Noir } from '@noir-lang/noir_js'
import initAbi from '@noir-lang/noirc_abi'
import { del, get, set } from 'idb-keyval'
import { matchesPin, sha256Hex } from '../assets/download.js'
import { AssetStorage } from '../assets/storage.js'
import { errorMessage, toCeremonyError } from '../errors.js'
import { now, type OperationEvent, operation } from '../events.js'
import { loading } from '../response.js'
import { MIN_PROOF_THREADS, workerThreads } from '../threads.js'
import { DECOMPRESSED_G1_SHA256, FIELD_BYTES, PROVING_SETTINGS } from './parameters.js'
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
 * bb.js's IndexedDB key for decompressed G1 points, 64 bytes each, so the points an earlier
 * ceremony stored keep serving. build/loaders.test.ts fails when bb.js changes either.
 */
const DECOMPRESSED_G1 = 'g1Data'
const DECOMPRESSED_POINT_BYTES = 64

/**
 * One SRS file of the profile, which the root worker answers from its store. A stored copy that
 * does not match the pin in `url` is dropped and the file fetched anew.
 */
const download = (url: string) =>
  loading(url, async () => {
    const request = async (init?: RequestInit) => {
      const response = await fetch(url, { credentials: 'same-origin', redirect: 'error', ...init })
      if (!response.ok) throw new Error('SRS request failed')
      const bytes = new Uint8Array(await response.arrayBuffer())
      return (await matchesPin({ url }, bytes)) ? bytes : undefined
    }
    const kept = await request()
    if (kept) return kept
    await new AssetStorage(self.location.origin, []).drop({ url })
    const fetched = await request({ cache: 'reload' })
    if (!fetched) throw new Error('SRS file does not match its pin')
    return fetched
  })

/**
 * Stored decompressed points, a larger set's prefix included, if they match their pin; else the
 * compressed download.
 */
async function g1Points(points: number, url: string): Promise<Uint8Array> {
  const size = points * DECOMPRESSED_POINT_BYTES
  let stored: Uint8Array<ArrayBuffer> | undefined
  try {
    stored = await get(DECOMPRESSED_G1)
  } catch {
    // idb-keyval opens IndexedDB synchronously, so a missing or refused one can throw here too.
  }
  if (stored instanceof Uint8Array && stored.length >= size) {
    // bb tells the two forms apart by length, so it takes exactly this many points.
    const own = stored.length === size ? stored : stored.slice(0, size)
    if ((await sha256Hex(own)) === DECOMPRESSED_G1_SHA256[points]) return own
    await del(DECOMPRESSED_G1).catch(() => {})
  }
  return download(url)
}

/**
 * A backend holding only the BN254 SRS. bb.js's own setup also fetches 4 MiB of Grumpkin points,
 * which ZK-Honk/Keccak proofs never read, and requests Aztec's hosts; this repeats the rest of
 * that setup with the profile's SRS files, overlapping WASM thread-pool startup with loading them
 * and keeping decompressed-point caching off the proving critical path. A failed setup releases
 * the backend, including one that resolves afterwards. `retried` names the error of a first
 * attempt that only a retry recovered from, with `-deferred` when it was the one after `released`.
 */
async function bn254Backend(
  threads: number,
  { wasmPath, srsPoints, g1Url, g2Url }: Preload,
  released?: Promise<void>,
): Promise<{ api: Api; caching: Promise<void>; retried?: string }> {
  const options = { backend: BackendType.Wasm, threads, wasmPath, skipSrsInit: true }
  // bb.js reserves 4 GiB of shared memory unless the user agent names an iPhone or iPad. Safari on
  // an iPad asking for desktop sites names a Mac, and WebKit throws RangeError "Out of memory" at
  // that reservation. Chrome on Android never refuses it: it reserves less, down to the 2.5 MiB
  // bb.js starts with, and bb's first allocation traps, RuntimeError "unreachable". That trap
  // comes before bb starts its threads, so the failed attempt holds only memory the collector
  // frees. Retry once with the 1 GiB bb.js gives iOS, where every circuit proves. On 64-bit, V8
  // then steps down through 768, 513 and 258 MiB, which the 4 GiB request skips: X and GitHub
  // (145 MiB peak) prove at each, Google and Telegram need 513 and fail while proving at 258.
  // 32-bit Chrome already caps the first request at 1 GiB, so there the retry repeats it and
  // helps only if memory was freed meanwhile. On low-end Android phones both trap while the
  // notary's WASM runs beside bb, and bb alone proves there; with `released`, a last attempt
  // waits until that WASM has ended.
  let retried: string | undefined
  const short = (error: unknown) =>
    error instanceof RangeError || error instanceof WebAssembly.RuntimeError
  const small = { ...options, memory: { maximum: IOS_MAX_MEMORY_PAGES } }
  const creating = loading(wasmPath, () =>
    Barretenberg.new(options).catch(async (error: unknown) => {
      if (!short(error)) throw error
      retried = error instanceof RangeError ? 'RangeError' : 'RuntimeError'
      try {
        return await Barretenberg.new(small)
      } catch (again) {
        if (!released || !short(again)) throw again
        await released
        retried += '-deferred'
        return Barretenberg.new(small)
      }
    }),
  )
  const points = Promise.all([g1Points(srsPoints, g1Url), download(g2Url)])
  let api: Api
  let g1: Uint8Array
  let g2: Uint8Array
  try {
    ;[api, [g1, g2]] = await Promise.all([creating, points])
  } catch (error) {
    void creating.then(
      (late) => late.destroy().catch(() => {}),
      () => {},
    )
    throw error
  }
  try {
    const { pointsBuf } = await api.srsInitSrs({ pointsBuf: g1, numPoints: srsPoints, g2Point: g2 })
    // Writing decompressed points to IndexedDB only warms future ceremonies; do not hold proving.
    const caching =
      pointsBuf.length > 0
        ? Promise.resolve()
            .then(() => set(DECOMPRESSED_G1, pointsBuf))
            .catch(() => {})
        : Promise.resolve()
    return { api, caching, retried }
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
  /** Resolves once the WASM beside this engine has ended. */
  readonly #released = Promise.withResolvers<void>()

  receive(message: ToWorker): void {
    if (message.type === 'released') {
      this.#released.resolve()
      return
    }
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
    // An operation() span whose finish names the error a retried backend recovered from.
    const event = 'proof-backend-initialization'
    emit({ event, phase: 'started', timestamp: now() })
    const released = message.waitsForRelease ? this.#released.promise : undefined
    this.#backend = bn254Backend(threads, message, released).then(
      ({ retried, ...backend }) => {
        const recovered = retried !== undefined && {
          instrumentation: { attributes: { error: retried } },
        }
        emit({ event, phase: 'finished', timestamp: now(), ...recovered })
        return backend
      },
      (error: unknown) => {
        throw toCeremonyError(error, event)
      },
    )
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
