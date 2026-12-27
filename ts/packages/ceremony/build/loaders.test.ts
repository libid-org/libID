import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { DECOMPRESSED_G1_SHA256, G1_POINT_BYTES } from '../src/barretenberg/parameters.ts'
import type { DistributionMetadata } from './distribution.ts'
import { builtArtifacts } from './testing.ts'

const require = createRequire(new URL('../package.json', import.meta.url))

const out = builtArtifacts

const metadata: DistributionMetadata = JSON.parse(
  readFileSync(join(out, 'distribution-graph.json'), 'utf8'),
)

const requests = metadata.requestsByProfile['google/1']

const originalFetch = globalThis.fetch

const select = (name: string) => {
  const request = requests.find((r) => r.url.endsWith(`/${name}`))
  assert.ok(request, `Missing ${name}`)
  return request
}

test('the decompressed points of each published G1 file match their pin', async () => {
  const { Barretenberg, BackendType }: typeof import('@aztec-foundation/bb.js') = await import(
    pathToFileURL(require.resolve('@aztec-foundation/bb.js')).href
  )
  const published = new Set(
    Object.values(metadata.requestsByProfile)
      .flat()
      .map(({ url }) => url),
  )
  const file = (url: string) => new Uint8Array(readFileSync(join(out, 'public', url)))
  const g2Point = file(select('g2.dat').url)
  const pins: Record<number, string> = {}
  for (const url of published) {
    if (!url.endsWith('/g1_compressed.dat')) continue
    const g1 = file(url)
    const numPoints = g1.length / G1_POINT_BYTES
    const api = await Barretenberg.new({ backend: BackendType.Wasm, skipSrsInit: true })
    try {
      const { pointsBuf } = await api.srsInitSrs({ pointsBuf: g1, numPoints, g2Point })
      pins[numPoints] = createHash('sha256').update(pointsBuf).digest('hex')
    } finally {
      await api.destroy()
    }
  }
  assert.deepEqual(DECOMPRESSED_G1_SHA256, pins)
})

// These observing stubs never contact external hosts. They test the dependency loaders, not
// proving: the engine's own SRS loading has its unit tests, and real proofs run in browsers.
test('real dependency loaders obey emitted URLs [LIBID-ASSET-018] [TEST-DIST-04] [LIBID-ASSET-011]', async () => {
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const range = new Headers(init?.headers).get('range') ?? undefined
    assert.equal(init?.method ?? 'GET', 'GET')
    assert.equal(init?.cache ?? 'default', 'default')
    const spec = requests.find((r) => r.url === url && r.range === range)
    assert.ok(spec, `undeclared dependency request: ${url} ${range}`)
    return new Response(readFileSync(join(out, 'public', url)), {
      status: 200,
      headers: { 'Content-Type': spec.mime ?? 'application/octet-stream' },
    })
  }
  try {
    for (const [pkg, file, wasm] of [
      ['@noir-lang/acvm_js', 'acvm_js.js', 'acvm_js_bg.wasm'],
      ['@noir-lang/noirc_abi', 'noirc_abi_wasm.js', 'noirc_abi_wasm_bg.wasm'],
    ]) {
      const module: typeof import('@noir-lang/acvm_js') | typeof import('@noir-lang/noirc_abi') =
        await import(pathToFileURL(resolve(dirname(require.resolve(pkg)), '../web', file)).href)
      await module.default({ module_or_path: select(wasm).url })
    }
    const bb = resolve(dirname(require.resolve('@aztec-foundation/bb.js')), '../browser')
    const { fetchCode } = await import(
      pathToFileURL(join(bb, 'barretenberg_wasm/fetch_code/browser/index.js')).href
    )
    const wasm = select('barretenberg-threads.wasm').url
    // The emitted body is already decoded; bb must not need its JS gzip branch.
    assert.deepEqual(
      readFileSync(join(out, 'public', wasm)),
      gunzipSync(readFileSync(join(bb, '../node/barretenberg_wasm/barretenberg-threads.wasm.gz'))),
    )
    assert.equal(
      WebAssembly.validate(await fetchCode(true, wasm.replace('-threads.wasm', '.wasm'))),
      true,
    )
    // The engine repeats bb.js's BN254 SRS setup without its Grumpkin half; when this fails,
    // bb.js changed that setup: carry the change into the engine's bn254Backend. Its rounding to
    // whole BN254 chunks is a no-op there: validateCircuitCapacity requires whole-chunk srsPoints.
    const { Barretenberg } = await import(pathToFileURL(join(bb, 'barretenberg/index.js')).href)
    assert.match(
      String(Barretenberg.prototype.initSRSChonk).replace(/\s+/g, ' '),
      /const bn254Points = Math\.ceil\(srsSize \/ BN254_SRS_CHUNK_POINTS\) \* BN254_SRS_CHUNK_POINTS; const crs = await Crs\.new\(bn254Points, this\.options\.crsPath, this\.options\.logger\);.*await this\.srsInitSrs\(\{ pointsBuf: crs\.getG1Data\(\), numPoints: crs\.numPoints, g2Point: crs\.getG2Data\(\), \}\); if \(response\.pointsBuf\.length > 0\) \{ await crs\.cacheUncompressed\(response\.pointsBuf\); \}/,
    )
    // The engine reads and writes bb.js's IndexedDB copy of decompressed G1 points itself. A new
    // key or layout there would leave a returning browser's old copy unreadable to the new WASM.
    const { CachedNetCrs } = await import(
      pathToFileURL(join(bb, 'crs/browser/cached_net_crs.js')).href
    )
    const decompressed =
      'bb.js changed its decompressed G1 copy: carry the change into DECOMPRESSED_G1 and g1Points in src/barretenberg/engine.worker.ts'
    assert.match(
      String(CachedNetCrs.prototype.init).replace(/\s+/g, ' '),
      /const g1Uncompressed = await get\('g1Data'\); const uncompressedLength = this\.numPoints \* 64; if \(g1Uncompressed && g1Uncompressed\.length >= uncompressedLength\) \{.*this\.g1Data = g1Uncompressed\.length === uncompressedLength \? g1Uncompressed : g1Uncompressed\.slice\(0, uncompressedLength\); \}/,
      decompressed,
    )
    assert.match(
      String(CachedNetCrs.prototype.cacheUncompressed).replace(/\s+/g, ' '),
      /^async cacheUncompressed\(data\) \{ await set\('g1Data', data\); \}$/,
      decompressed,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})
