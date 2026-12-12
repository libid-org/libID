import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { test } from 'node:test'
import { executionWorker } from '../src/assets/headers.ts'
import {
  assetHeaders,
  checkDeclaredHeaders,
  externalRequest,
  loadAssetCatalog,
  resolveAssets,
  uniqueDeclarations,
} from './assets.ts'
import { hash } from './sources.ts'

test('shared resources resolve once across priorities without hiding conflicting declarations', () => {
  const file = { source: 'proof.wasm', mount: 'proof.wasm', headers: {} }
  const differentPolicy = { ...file, headers: { 'Cache-Control': 'no-store' } }
  const points = { source: 'https://cdn.test/g1', isExternal: true as const, range: 'bytes=0-31' }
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

test('asset resolution publishes only declared files and archive members and strips circuit debug tables by default [LIBID-ASSET-024]', async () => {
  const { local, urls, mirrors } = await resolveAssets()
  assert.deepEqual(
    new Set(local.keys()),
    new Set([...Object.values(urls), ...Object.values(mirrors)]),
  )
  // A pinned external request publishes its pinned bytes at a path named by the pin.
  assert.ok(Object.keys(mirrors).length > 0)
  for (const path of Object.values(mirrors)) {
    const [, pin] = /\/ccdp\/assets\/mirror\/([0-9a-f]{64})\/[^/]+\.dat$/.exec(path) ?? []
    assert.equal(hash(local.get(path)!.bytes), pin, path)
  }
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

test('an installed file lives under its installed package version', async () => {
  const { urls } = await resolveAssets()
  const version = (pkg: string): string =>
    JSON.parse(readFileSync(findPackageJSON(pkg, import.meta.url)!, 'utf8')).version
  assert.equal(
    urls['noir/{version}/acvm_js_bg.wasm/'],
    `/ccdp/assets/noir/${version('@noir-lang/acvm_js')}/acvm_js_bg.wasm`,
  )
  assert.equal(
    urls['bb/{version}/wasm/barretenberg-threads.wasm/'],
    `/ccdp/assets/bb/${version('@aztec-foundation/bb.js')}/wasm/barretenberg-threads.wasm`,
  )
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

test('external declarations retain exact URL/range and derive size without downloading [LIBID-ASSET-022]', async () => {
  const fetch = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error('Unexpected download')
  }
  try {
    assert.deepEqual(
      externalRequest({ source: 'https://cdn.test/g1', isExternal: true, range: 'bytes=0-31' }),
      { url: 'https://cdn.test/g1', range: 'bytes=0-31', bytes: 32 },
    )
    assert.throws(() => externalRequest({ source: 'http://cdn.test/x', isExternal: true }))
    assert.throws(() =>
      externalRequest({ source: 'https://cdn.test/x', isExternal: true, range: 'bytes=9-3' }),
    )
    const catalog = await loadAssetCatalog()
    assert.deepEqual(Object.keys(catalog.assetsByPlatform), ['google', 'x', 'github'])
  } finally {
    globalThis.fetch = fetch
  }
})
