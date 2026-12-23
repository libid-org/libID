import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { executionWorker } from '../src/assets/headers.ts'
import { G1_POINT_BYTES } from '../src/barretenberg/parameters.ts'
import {
  assetHeaders,
  checkDeclaredHeaders,
  installedAsset,
  loadAssetCatalog,
  rangeLength,
  resolveAssets,
  resolveDeclarations,
  uniqueDeclarations,
} from './assets.ts'
import { cache, hash } from './sources.ts'

test('shared resources resolve once across priorities without hiding conflicting declarations', () => {
  const file = { source: 'proof.wasm', mount: 'proof.wasm', headers: {} }
  const differentPolicy = { ...file, headers: { 'Cache-Control': 'no-store' } }
  const points = { source: 'https://cdn.test/g1', mount: 'g1', headers: {}, range: 'bytes=0-31' }
  const larger = { ...points, range: 'bytes=0-63' }
  const pinned = { ...points, sha256: `sha256:${'a'.repeat(64)}` }
  assert.deepEqual(
    uniqueDeclarations([
      file,
      { ...file, first: true },
      differentPolicy,
      points,
      { ...points },
      larger,
      pinned,
    ]),
    [file, differentPolicy, points, larger, pinned],
  )
})

test('downloads overlap across origins, share identical reads and publish in declaration order', async (t) => {
  const source = `https://release.test/${randomUUID()}.dat`
  const range = 'bytes=0-2'
  const file = { source, mount: 'first.dat', headers: {}, sha256: `sha256:${hash('abcdef')}` }
  const part = { ...file, mount: 'part.dat', range, sha256: `sha256:${hash('abc')}` }
  const other = { ...file, source: `https://cdn.test/${randomUUID()}.dat`, mount: 'other.dat' }
  t.after(() => {
    for (const key of [source, `${source} ${range}`, other.source])
      rmSync(join(cache, 'downloads', encodeURIComponent(key)), { force: true })
  })
  const body = Promise.withResolvers<Uint8Array>()
  const started: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    started.push(url)
    if (url === other.source) return new Response('abcdef')
    if (new Headers(init.headers).has('Range')) return new Response('abc', { status: 206 })
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(await body.promise)
          controller.close()
        },
      }),
    )
  })
  const pending = resolveDeclarations([file, part, other, { ...file, mount: 'last.dat' }])
  await setImmediate()
  // The full response has headers but its body still occupies this origin.
  assert.deepEqual(started, [source, other.source])
  body.resolve(Buffer.from('abcdef'))
  const { local, urls } = await pending
  assert.deepEqual(started, [source, other.source, source])
  assert.deepEqual(
    [...local.keys()],
    [urls['first.dat/'], urls['part.dat/'], urls['other.dat/'], urls['last.dat/']],
  )
})

test('a pinned shorter G1 range reuses a verified prefix and keeps its own file and cache entry', async (t) => {
  const source = `https://crs.test/${randomUUID()}/g1_compressed.dat`
  const points = (range: string, body: string) => ({
    source,
    mount: `crs/${hash(body)}/g1_compressed.dat`,
    headers: {},
    range,
    sha256: `sha256:${hash(body)}`,
  })
  const large = points('bytes=0-5', 'abcdef')
  const small = points('bytes=0-2', 'abc')
  const tail = points('bytes=3-5', 'def')
  const cached = (range: string) =>
    join(cache, 'downloads', encodeURIComponent(`${source} ${range}`))
  t.after(() => {
    for (const { range } of [large, small, tail]) rmSync(cached(range), { force: true })
  })
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get('Range')!
    requests.push(range)
    const bytes = range === large.range ? 'abcdef' : range === tail.range ? 'def' : 'xyz'
    return new Response(bytes, { status: 206 })
  })
  const { local, urls } = await resolveDeclarations([large, small, tail])
  assert.deepEqual(requests, [large.range, tail.range])
  for (const [asset, body] of [
    [large, 'abcdef'],
    [small, 'abc'],
    [tail, 'def'],
  ] as const) {
    const path = urls[`${asset.mount}/`]
    assert.equal(path, `/ccdp/assets/${asset.mount}`)
    assert.equal(local.get(path)?.bytes.toString(), body)
    assert.equal(readFileSync(cached(asset.range), 'utf8'), body)
  }
  // A changed pin rules out both the cached bytes and the larger range's prefix.
  await resolveDeclarations([large, points(small.range, 'xyz')])
  assert.deepEqual(requests, [large.range, tail.range, small.range])
  assert.equal(readFileSync(cached(small.range), 'utf8'), 'xyz')
})

test('a rate-limited origin finishes its retry before starting another file', async (t) => {
  const files = ['a.dat', 'b.dat'].map((mount) => ({
    source: `https://release.test/${randomUUID()}/${mount}`,
    mount,
    headers: {},
    sha256: `sha256:${hash('ok')}`,
  }))
  t.after(() => {
    for (const { source } of files)
      rmSync(join(cache, 'downloads', encodeURIComponent(source)), { force: true })
  })
  const started: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    started.push(url)
    return started.length === 1 ? new Response(null, { status: 429 }) : new Response('ok')
  })
  await resolveDeclarations(files)
  assert.deepEqual(started, [files[0].source, files[0].source, files[1].source])
})

test('a later declaration failure cannot mask an earlier failed pin or collision', async (t) => {
  const file = {
    source: 'https://release.test/mismatch',
    mount: 'a.dat',
    headers: {},
    sha256: `sha256:${hash('expected')}`,
  }
  t.mock.method(globalThis, 'fetch', async () => new Response('changed'))
  const invalid = { ...file, mount: '../invalid' }
  await assert.rejects(resolveDeclarations([file, invalid]), /does not match its pin/)

  const local = { source: 'package.json', mount: 'a.json', headers: {} }
  await assert.rejects(
    resolveDeclarations([local, { ...local, source: 'tsconfig.json' }, invalid]),
    /Conflicting asset body/,
  )
  await assert.rejects(
    resolveDeclarations([local, { ...local, headers: { 'X-Test': '1' } }, invalid]),
    /Conflicting asset policy/,
  )
  // Installed files name their paths by their bytes, so two at one mount publish apart.
  const acvm = { source: 'npm:@noir-lang/acvm_js/package.json', mount: 'a.json', headers: {} }
  await assert.rejects(
    resolveDeclarations([
      acvm,
      { ...acvm, source: 'npm:@noir-lang/noirc_abi/package.json' },
      invalid,
    ]),
    /Conflicting asset mount: a\.json\//,
  )
})

test('asset resolution publishes only declared files and archive members and strips circuit debug tables by default [LIBID-ASSET-024]', async () => {
  const { local, urls, profiles } = await resolveAssets()
  assert.deepEqual(new Set(local.keys()), new Set(Object.values(urls)))
  // Each CRS download publishes its pinned bytes at a path named by the pin, and the G1 sizes
  // are prefixes of one another, as the root worker's reuse between them assumes.
  const crs = uniqueDeclarations(Object.values(profiles).flat()).filter((a) =>
    a.mount.startsWith('crs/'),
  )
  assert.deepEqual(crs.map((a) => a.source.slice(a.source.lastIndexOf('/') + 1)).sort(), [
    'g1_compressed.dat',
    'g1_compressed.dat',
    'g2.dat',
  ])
  const g1: Buffer[] = []
  for (const asset of crs) {
    const name = asset.source.slice(asset.source.lastIndexOf('/') + 1)
    const path = urls[`${asset.mount}/`]
    assert.equal(path, `/ccdp/assets/crs/${asset.sha256!.slice('sha256:'.length)}/${name}`)
    assert.equal(`sha256:${hash(local.get(path)!.bytes)}`, asset.sha256, path)
    if (asset.range) {
      assert.equal(local.get(path)!.bytes.length, rangeLength(asset.range))
      g1.push(local.get(path)!.bytes)
    }
  }
  g1.sort((a, b) => a.length - b.length)
  assert.deepEqual(
    g1.map((bytes) => bytes.length / G1_POINT_BYTES),
    [2 ** 17, 2 ** 18],
  )
  assert.ok(g1[1].subarray(0, g1[0].length).equals(g1[0]))
  for (const [key, url] of Object.entries(urls)) {
    if (!key.endsWith('.json')) continue
    assert.match(url, /\/[0-9a-f]{12}\/[^/]+\.json$/, url)
    const parsed = JSON.parse(local.get(url)!.bytes.toString('utf8')) as Record<string, unknown>
    assert.equal(Object.hasOwn(parsed, 'debug_symbols'), false, url)
    assert.equal(Object.hasOwn(parsed, 'file_map'), false, url)
    assert.equal(typeof parsed.bytecode, 'string', url)
    assert.ok(parsed.abi && typeof parsed.abi === 'object', url)
  }
  const withDebug = await resolveAssets({ keepCircuitDebugSymbols: true })
  for (const [key, url] of Object.entries(withDebug.urls)) {
    if (!key.endsWith('.json')) continue
    assert.notEqual(url, urls[key], url)
    const parsed = JSON.parse(withDebug.local.get(url)!.bytes.toString('utf8')) as Record<
      string,
      unknown
    >
    assert.equal(typeof parsed.debug_symbols, 'string', url)
    assert.ok(parsed.file_map && typeof parsed.file_map === 'object', url)
  }
})

test('an installed file is named by the bytes it serves, not by its package version [LIBID-ASSET-014]', async () => {
  // bb.js 6.1.0 and 6.2.0 shipped the same WASM, gzipped with different header times.
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const older = gzipSync(wasm)
  const newer = Buffer.from(older)
  newer.writeUInt32LE(older.readUInt32LE(4) + 1, 4)
  assert.deepEqual(gunzipSync(newer), wasm)
  const mount = 'bb/wasm/barretenberg-threads.wasm'
  const published = installedAsset(mount, older)
  assert.deepEqual(published, {
    path: `/ccdp/assets/bb/wasm/${hash(wasm).slice(0, 12)}/barretenberg-threads.wasm`,
    bytes: wasm,
  })
  assert.deepEqual(installedAsset(mount, newer), published)
  const changed = Buffer.concat([wasm, Buffer.from([0x00])])
  assert.notEqual(installedAsset(mount, gzipSync(changed)).path, published.path)

  // The catalog's installed files publish at exactly those paths.
  const { urls, local } = await resolveAssets()
  for (const mount of [
    'noir/acvm_js_bg.wasm',
    'noir/noirc_abi_wasm_bg.wasm',
    'bb/wasm/barretenberg-threads.wasm',
  ]) {
    const url = urls[`${mount}/`]
    assert.equal(url, installedAsset(mount, local.get(url)!.bytes).path)
  }
})

test('policy cannot override server metadata or weaken immutable resources [LIBID-ASSET-026]', () => {
  for (const name of [
    'ETag',
    'Last-Modified',
    'Content-Length',
    'Content-Encoding',
    'Content-Range',
  ])
    assert.throws(() => assetHeaders('file.js', { [name]: 'x' }))
  assert.throws(() => assetHeaders('file.js', { 'Content-Type': 'a', 'content-type': 'b' }))
  assert.throws(() => assetHeaders('file.js', { 'Cache-Control': 'no-store' }))
  assert.throws(() => assetHeaders('file.wasm', { 'Content-Type': 'text/javascript' }))
  assert.throws(
    () =>
      assetHeaders('spawn.js', {
        ...executionWorker,
        'Content-Security-Policy': `SCRIPT-SRC *; ${executionWorker['Content-Security-Policy']}`,
      }),
    /Duplicate CSP directive/,
  )
  assert.equal(assetHeaders('file.wasm')['content-type'], 'application/wasm')
  assert.throws(() =>
    assetHeaders('spawn.js', {
      'Content-Security-Policy': 'default-src *; script-src *; worker-src *',
      'Cross-Origin-Embedder-Policy': 'unsafe-none',
    }),
  )
})

test('a weakened policy is refused, and declared headers are checked for form', () => {
  const published = { ...assetHeaders('file.js'), 'cache-control': 'public, max-age=60, immutable' }
  assert.throws(() => assetHeaders('file.js', published), /Asset policy weakened/)
  checkDeclaredHeaders(published)
  assert.throws(() => checkDeclaredHeaders({ ETag: 'x' }))
  assert.throws(() => checkDeclaredHeaders({ 'X-A': 'a\r\nX-B: b' }))
})

test('only a download takes a range, and the catalog loads without downloading [LIBID-ASSET-022]', async () => {
  assert.equal(rangeLength('bytes=0-31'), 32)
  assert.equal(rangeLength('bytes=4-4'), 1)
  for (const range of ['bytes=9-3', 'bytes=-3', 'bytes=0-', 'bytes=01-3', 'items=0-3'])
    assert.throws(() => rangeLength(range), /Invalid download range/)
  const fetch = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error('Unexpected download')
  }
  try {
    for (const source of ['package.json', 'npm:@noir-lang/acvm_js/package.json'])
      await assert.rejects(
        resolveDeclarations([{ source, mount: 'a.json', headers: {}, range: 'bytes=0-3' }]),
        /Only a download takes a range/,
      )
    const catalog = await loadAssetCatalog()
    assert.deepEqual(Object.keys(catalog.profiles), ['google/1', 'x/1', 'github/1', 'telegram/1'])
  } finally {
    globalThis.fetch = fetch
  }
})
