// Served CCDP routes, the asset Service Worker and its caches, and mounted TLSN assets.
import { readFileSync } from 'node:fs'
import {
  artifactRequests,
  expect,
  expectApplicationContinues,
  refuseClose,
  rootWorkerPath,
  test,
} from './fixtures.js'

test('emitted route policies and inert missing paths [CSP-001]', async ({ request, ccdp }) => {
  for (const path of [
    '/ccdp/v1/prefetch',
    '/ccdp/v1/prover',
    '/ccdp/v1/prover/fallback',
    '/ccdp/callback.html',
    '/ccdp/warm.html',
  ]) {
    const a = await request.get(ccdp + path)
    const b = await request.get(`${ccdp + path}?not-a-config=1`)
    expect(a.status()).toBe(200)
    expect(await a.body()).toEqual(await b.body())
    expect(a.headers()['x-content-type-options']).toBe('nosniff')
    expect(a.headers()['cache-control']).toBe('no-cache, no-transform')
  }
  // The one page any application may frame, with nothing in it to run or load.
  const warm = await request.get(`${ccdp}/ccdp/warm.html`)
  expect(warm.headers()['content-security-policy']).toBe(
    "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  )
  const fallback = await request.get(`${ccdp}/ccdp/v1/prover/fallback`)
  expect(fallback.headers()['cross-origin-embedder-policy']).toBe('require-corp')
  const worker = await request.get(ccdp + rootWorkerPath())
  expect(worker.headers()['service-worker-allowed']).toBe('/')
  expect(worker.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  expect((await request.get(`${ccdp}/ccdp/v99/prover`)).status()).toBe(404)
})

test('activation reconciles the full managed graph without touching other storage [TEST-DIST-07]', async ({
  page,
  ccdp,
}) => {
  await page.goto(`${ccdp}/ccdp/v1/seed`)
  const required = ['google/1', 'x/1', 'github/1', 'telegram/1'].flatMap(artifactRequests)
  const expected = await page.evaluate(
    async ({ required, script }) => {
      const cache = await caches.open('libid-ceremony-assets-v1')
      const key = (url: string, range = '') =>
        `${location.origin}/__libid_ceremony_cache__/${encodeURIComponent(`${url}\n${range}`)}`
      const keep = [
        ...new Set(required.map((r) => key(new URL(r.url, location.origin).href, r.range))),
      ]
      for (const url of keep) await cache.put(url, new Response('retained'))
      await cache.put(key(`${location.origin}/ccdp/assets/obsolete.wasm`), new Response('obsolete'))
      // An earlier release stored the CRS under the Aztec request bb.js made.
      await cache.put(
        key('https://crs.aztec-cdn.foundation/g1_compressed.dat', 'bytes=0-4194303'),
        new Response('obsolete range'),
      )
      const unrelated = `${location.origin}/unrelated-cache-entry`
      await cache.put(unrelated, new Response('unrelated'))
      const other = await caches.open('another-application')
      await other.put(unrelated, new Response('other application'))
      await navigator.serviceWorker.register(script, { scope: '/', type: 'module' })
      return [...keep, unrelated].sort()
    },
    { required, script: rootWorkerPath() },
  )
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const cache = await caches.open('libid-ceremony-assets-v1')
        return (await cache.keys()).map((key) => key.url).sort()
      }),
    )
    .toEqual(expected)
  expect(
    await page.evaluate(async () => {
      const cache = await caches.open('another-application')
      return (await cache.match(`${location.origin}/unrelated-cache-entry`))?.text()
    }),
  ).toBe('other application')
})

test("moves a returning browser to the next release's worker and joins a pending prefetch [LIBID-ASSET-014] [LIBID-ASSET-020] [TEST-DIST-03] [TEST-DIST-08] [LIBID-MOD-002] [LIBID-ASSET-012] [LIBID-PROVER-016]", async ({
  ccdp,
  page,
  context,
  request,
  assetControl,
  assetCount,
  googleProvider,
  launch,
}) => {
  const asset = artifactRequests('google/1').find((r) => r.url.endsWith('/oidc_google.json'))!.url
  const control = assetControl(asset)
  const before = await assetCount(asset)
  await request.get(`${control}&hold=1`)
  const seed = await context.newPage()
  await seed.goto(`${ccdp}/ccdp/v1/seed`)
  await seed.evaluate(async () => {
    // An earlier release's Worker answers nothing, so the run below completes only if Prefetch
    // dispatches to the Worker it pins.
    const r = await navigator.serviceWorker.register(`/ccdp/worker.${'0'.repeat(64)}.js`, {
      scope: '/',
      type: 'module',
    })
    await new Promise<void>((resolve) => {
      const poll = () => (r.active?.state === 'activated' ? resolve() : setTimeout(poll, 20))
      poll()
    })
  })
  await seed.close()
  // The denied popup closes itself; refusing the close keeps it to read its Worker and fetch.
  await refuseClose(context)
  await googleProvider()
  const popup = await launch()
  // A failure shows its reason: once in CI, Firefox failed this run fast, before OAuth.
  await expect
    .poll(() => page.evaluate(() => ({ result: window.result, failure: window.failureMessage })))
    .toEqual({ result: { status: 'denied' } })
  await expect.poll(() => popup.evaluate(() => window.closeCalls)).toBe(1)
  expect(
    await popup.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname),
    ),
  ).toEqual(['/'])
  const fetched = popup.evaluate(
    async (asset) => (await fetch(asset)).arrayBuffer().then((b) => b.byteLength),
    asset,
  )
  // Observe rejection if an assertion fails and teardown closes the popup.
  void fetched.catch(() => {})
  await expect.poll(() => assetCount(asset)).toBe(before + 1)
  await request.get(`${control}&release=1`)
  expect(await fetched).toBeGreaterThan(0)
  expect(await assetCount(asset)).toBe(before + 1)
  await expectApplicationContinues(page)
})

test('the Worker serves both Prover documents from its own script [CSP-018]', async ({
  page,
  context,
  ccdp,
  request,
  assetControl,
  googleProvider,
  launch,
  browserName,
}) => {
  // The run reaches the Prover only if these documents never come from the network.
  for (const path of ['/ccdp/v1/prover', '/ccdp/v1/prover/fallback'])
    await request.get(`${assetControl(path)}&fail=1`)
  await googleProvider()
  await launch()
  await expect
    .poll(() => page.evaluate(() => ({ result: window.result, failure: window.failureMessage })))
    .toEqual({ result: { status: 'denied' } })
  const events = await page.evaluate(() =>
    window.events.flatMap((event) => ('event' in event ? [event.event] : [])),
  )
  expect(events).toContain('prover')
  // Chromium isolates the served /prover itself; other engines take the served fallback.
  expect(events.includes('prover-fallback')).toBe(browserName !== 'chromium')
  if (browserName !== 'chromium') return
  // Chromium sends the fallback to the Worker only by its static route; the run above never loads it.
  await refuseClose(context)
  const fallback = await context.newPage()
  expect((await fallback.goto(`${ccdp}/ccdp/v1/prover/fallback`))?.status()).toBe(200)
  expect(
    await fallback.evaluate(() => ({
      isolated: crossOriginIsolated,
      worker:
        (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).workerStart >
        0,
    })),
  ).toEqual({ isolated: true, worker: true })
})

test("holds X's authorization until its notary client arrives, showing the download [LIBID-BROWSER-029]", async ({
  page,
  request,
  assetControl,
  authorize,
  launch,
}) => {
  const wasm = artifactRequests('x/1').find((r) => r.url.endsWith('/tlsn_wasm_bg.wasm'))!.url
  const control = assetControl(wasm)
  await request.get(`${control}&hold=1`)
  const authorizations = await authorize('x', { error: 'access_denied' })
  const popup = await launch('?platform=x')
  // Past 300 ms the bar counts the first wave's bytes, while X's authorization waits.
  await expect(popup.locator('progress[value]')).toBeAttached()
  expect(authorizations).toHaveLength(0)
  await request.get(`${control}&release=1`)
  await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'denied' })
  expect(authorizations).toHaveLength(1)
})

test('Prefetch leaves before the Worker abandons a silent download and reports its retry [LIBID-BROWSER-029]', async ({
  ccdp,
  context,
  page,
  request,
  assetControl,
  assetCount,
  authorize,
  launch,
}) => {
  const profile = artifactRequests('x/1')
  const first = profile.find((r) => r.url.endsWith('/tlsn_wasm_bg.wasm'))!
  const later = profile.find((r) => r.later && r.url.endsWith('.wasm'))!
  const before = await assetCount(first.url)
  const queued = await assetCount(later.url)
  const control = assetControl(first.url)
  // Keep the Worker alive through consent. Otherwise WebKit can discard its in-flight fetches.
  const keepalive = await context.newPage()
  await keepalive.goto(`${ccdp}/ccdp/v1/seed`)
  await request.get(`${control}&hold=prefix`)
  await refuseClose(context)
  const authorizations = await authorize('x', { error: 'access_denied' })
  const popup = await launch('?platform=x')
  await expect(popup.locator('progress[value]')).toBeAttached()
  expect(authorizations).toHaveLength(0)
  await expect
    .poll(() => page.evaluate(() => window.result), { timeout: 30_000 })
    .toEqual({ status: 'denied' })
  // Prefetch left after ten quiet seconds. Neither the retrieval nor its gate ended then.
  expect(await assetCount(later.url)).toBe(queued)
  expect(await assetCount(first.url)).toBe(before + 1)
  // An execution reader joins before the thirty-second network deadline.
  const read = popup.evaluate(
    async (url) => (await (await fetch(url)).arrayBuffer()).byteLength,
    first.url,
  )
  void read.catch(() => {})
  await expect.poll(() => assetCount(first.url), { timeout: 35_000 }).toBe(before + 2)
  await expect.poll(() => assetCount(later.url)).toBeGreaterThan(queued)
  await request.get(`${control}&release=1`)
  expect(await read).toBe(first.bytes)

  // This Prover denied before the stall. The next Prefetch forwards the observation.
  await launch('?platform=x')
  const stalls = () =>
    page.evaluate(() =>
      window.events.flatMap((event) =>
        event.status === 'active' && event.event === 'asset-download-stall'
          ? [event.instrumentation?.attributes]
          : [],
      ),
    )
  await expect.poll(stalls).toHaveLength(1)
  const [stall] = await stalls()
  expect(stall).toMatchObject({ file: 'tlsn_wasm_bg.wasm', retry: 'succeeded' })
  expect(stall?.['silent-ms']).toBeGreaterThanOrEqual(30_000)
  const held = Number(stall?.['bytes-held'])
  expect(held).toBeGreaterThan(0)
  expect(held).toBeLessThan(first.bytes!)
  expect(await (await request.get(control)).json()).toEqual({ count: before + 2, range: null })
})

test('immutable assets reuse the HTTP cache after Cache Storage eviction [LIBID-ASSET-017] [LIBID-PROVER-016]', async ({
  ccdp,
  browser,
  request,
  assetControl,
  assetCount,
}, testInfo) => {
  const asset = artifactRequests('google/1')
    .filter((r) => r.url.startsWith('/') && !r.range && r.url.endsWith('.js'))
    .sort((a, b) => a.bytes! - b.bytes!)[0]
  const control = assetControl(asset.url)
  const before = await assetCount(asset.url)
  const args = [...(testInfo.project.use.launchOptions?.args ?? [])]
  if (browser.browserType().name() === 'chromium' && ccdp.startsWith('https:'))
    args.push(
      `--ignore-certificate-errors-spki-list=${readFileSync(new URL('../.cache/e2e/cert-spki', import.meta.url), 'utf8')}`,
    )
  // WebKit's ephemeral test context does not retain this HTTP-cache entry.
  const context = await browser
    .browserType()
    .launchPersistentContext(testInfo.outputPath('http-cache-profile'), {
      ...testInfo.project.use.launchOptions,
      args,
      ignoreHTTPSErrors: true,
    })
  try {
    const page = await context.newPage()
    await page.goto(`${ccdp}/ccdp/v1/seed`)
    await page.evaluate(async (workerPath) => {
      await navigator.serviceWorker.register(workerPath, { scope: '/', type: 'module' })
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller)
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
            once: true,
          }),
        )
    }, rootWorkerPath())
    // No Playwright routes: routing disables the browser HTTP cache being tested.
    expect(
      await page.evaluate(
        async (url) => (await (await fetch(url)).arrayBuffer()).byteLength,
        asset.url,
      ),
    ).toBe(asset.bytes)
    expect(await assetCount(asset.url)).toBe(before + 1)
    await request.get(`${control}&fail=1`)
    for (let attempt = 0; attempt < 2; attempt++) {
      // Evict a durable entry so an unfinished write's flight cannot mask HTTP-cache reuse.
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const cache = await caches.open('libid-ceremony-assets-v1')
            return (await cache.keys()).length
          }),
        )
        .toBe(1)
      expect(
        await page.evaluate(async (url) => {
          await caches.delete('libid-ceremony-assets-v1')
          const response = await fetch(url)
          if (!response.ok) throw new Error(`Asset response ${response.status}`)
          return (await response.arrayBuffer()).byteLength
        }, asset.url),
      ).toBe(asset.bytes)
    }
    expect(await assetCount(asset.url)).toBe(before + 1)
  } finally {
    await context.close()
  }
})

test('authenticated worker failure aborts before OAuth [LIBID-OAUTH-026]', async ({
  page,
  context,
  assetControl,
  launch,
}) => {
  let oauth = 0
  await context.route('https://accounts.google.com/**', (route) => {
    oauth++
    return route.abort()
  })
  const control = assetControl(rootWorkerPath())
  await context.request.get(`${control}&fail`)
  await launch()
  await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'failed' })
  expect(oauth).toBe(0)
  expect(await page.evaluate(() => window.failureEvent)).toBe('prefetch-dispatch')
})

// Real RC WASM and its nested module workers; no simulated SDK initialization.
test('released TLSNotary initializes concurrently from mounted assets [CSP-010] [LIBID-ASSET-017] [LIBID-ASSET-009] [LIBID-PROVER-006]', async ({
  ccdp,
  page,
  context,
  assetCount,
}) => {
  test.setTimeout(90000)
  // The fallback Prover opened with no run fails and closes; the page hosts the Workers below.
  await refuseClose(context)
  const resources = artifactRequests('x/1')
  const moduleUrl = ccdp + resources.find((r) => r.url.endsWith('/tlsn_wasm.js'))!.url
  const wasmUrl = ccdp + resources.find((r) => r.url.endsWith('/tlsn_wasm_bg.wasm'))!.url
  const snippet = resources.find((r) =>
    /\/snippets\/web-spawn-[^/]+\/js\/spawn\.js$/.test(r.url),
  )!.url
  const before = await assetCount(snippet)
  await page.goto(`${ccdp}/ccdp/v1/prover/fallback`)
  const result = await page.evaluate(
    async ({ moduleUrl, wasmUrl }) => {
      const code = `try{const {default:init,initialize}=await import(${JSON.stringify(moduleUrl)});await init({module_or_path:${JSON.stringify(wasmUrl)}});await initialize(null,2);postMessage('ready')}catch(e){postMessage(String(e))}`
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
      try {
        return await Promise.all(
          [0, 1].map(
            () =>
              new Promise<string>((resolve, reject) => {
                const worker = new Worker(url, { type: 'module' })
                const timeout = setTimeout(() => {
                  worker.terminate()
                  reject(new Error('TLSN initialization timed out'))
                }, 60000)
                worker.onmessage = (event) => {
                  clearTimeout(timeout)
                  worker.terminate()
                  resolve(event.data)
                }
                worker.onerror = (event) => {
                  clearTimeout(timeout)
                  worker.terminate()
                  reject(new Error(`TLSN worker failed: ${event.message}`))
                }
              }),
          ),
        )
      } finally {
        URL.revokeObjectURL(url)
      }
    },
    { moduleUrl, wasmUrl },
  )
  expect(result).toEqual(['ready', 'ready'])
  expect(await assetCount(snippet)).toBeGreaterThan(before)
})

test('Prefetch loads every CRS file its profile declares from the CCDP origin [LIBID-ASSET-021]', async ({
  bridge,
  ccdp,
  context,
  assetCount,
  googleProvider,
  launch,
}) => {
  // Aztec's hosts stay unasked: the harness proxy refuses them, and every test checks that.
  const urls = artifactRequests('google/1')
    .map(({ url }) => url)
    .filter((url) => url.startsWith('/ccdp/assets/crs/'))
  expect(urls.map((url) => url.split('/').at(-1)).sort()).toEqual(['g1_compressed.dat', 'g2.dat'])
  const served = await Promise.all(urls.map(assetCount))
  // Consent stays pending, and a CCDP document stays open: WebKit stops a Service Worker's
  // in-flight fetches once no document of its origin remains.
  const keepalive = await context.newPage()
  await keepalive.goto(`${ccdp}/ccdp/v1/seed`)
  await googleProvider(() => `${bridge}/held-provider`)
  await context.route(`${bridge}/held-provider`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>Consent pending</p>' }),
  )
  await launch()
  await expect
    .poll(
      async () =>
        (await Promise.all(urls.map(assetCount))).filter((count, i) => count > served[i]).length,
      { timeout: 30_000 },
    )
    .toBe(urls.length)
})

for (const [first, second] of [
  ['x/1', 'google/1'],
  ['google/1', 'github/1'],
]) {
  test(`reuses the cached G1 prefix from ${first} for ${second} [LIBID-ASSET-021]`, async ({
    ccdp,
    page,
    request,
    assetControl,
    assetCount,
  }) => {
    const g1 = (profile: string) =>
      artifactRequests(profile).find((r) => r.url.endsWith('/g1_compressed.dat'))!
    const a = g1(first)
    const b = g1(second)
    const before = await assetCount(b.url)
    await page.goto(`${ccdp}/ccdp/v1/seed`)
    await page.evaluate(async (script) => {
      await navigator.serviceWorker.register(script, { scope: '/', type: 'module' })
      await navigator.serviceWorker.ready
    }, rootWorkerPath())
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    for (const spec of [a, b]) {
      const crs = await page.evaluate(
        async ({ profile, url }) => {
          const ask = (type: string) =>
            new Promise<Record<string, unknown>>((resolve) => {
              const { port1, port2 } = new MessageChannel()
              port1.onmessage = ({ data }) => {
                port1.close()
                resolve(data)
              }
              navigator.serviceWorker.controller!.postMessage({ type, profile }, [port2])
            })
          await ask('ceremony-prefetch')
          // Another profile can reuse only a stored range, and storing follows the download. By
          // then Firefox has the Resource Timing entry too, often milliseconds after the body.
          const cache = await caches.open('libid-ceremony-assets-v1')
          const key = `/__libid_ceremony_cache__/${encodeURIComponent(`${location.origin}${url}\n`)}`
          while (!(await cache.match(key))) await new Promise((resolve) => setTimeout(resolve, 50))
          return (await ask('ceremony-downloads')).crs as Record<string, unknown>
        },
        { ...spec, profile: spec === a ? first : second },
      )
      const reused = spec === a ? 0 : 4194304
      expect(crs).toMatchObject({
        'crs-source': spec === a ? 'full' : second === 'google/1' ? 'suffix' : 'prefix',
        'crs-size': spec.bytes,
        'crs-reused-bytes': reused,
        'crs-fetch-bytes': spec.bytes! - reused,
        'crs-attempts': spec.bytes === reused ? 0 : 1,
        ...(spec.bytes === reused && { 'crs-transfer-bytes': 0 }),
      })
      // The clean browser profile fetches from the origin. Resource Timing includes overhead,
      // but a suffix must still transfer less than the complete larger file.
      if (spec.bytes !== reused) {
        expect(crs['crs-transfer-bytes']).toBeGreaterThanOrEqual(spec.bytes! - reused)
        if (reused) expect(crs['crs-transfer-bytes']).toBeLessThan(spec.bytes!)
      }
      const result = await page.evaluate(async ({ url }) => {
        const response = await fetch(url)
        const body = await response.arrayBuffer()
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', body))
        return {
          status: response.status,
          bytes: body.byteLength,
          hash: Array.from(hash, (v) => v.toString(16).padStart(2, '0')).join(''),
        }
      }, spec)
      // The file is published under the pin of its bytes.
      expect(result).toEqual({ status: 200, bytes: spec.bytes, hash: spec.url.split('/').at(-2) })
    }
    const stats = await (await request.get(assetControl(b.url))).json()
    if (second === 'google/1')
      expect(stats).toEqual({ count: before + 1, range: 'bytes=4194304-8388607' })
    else expect(stats.count).toBe(before)
  })
}
