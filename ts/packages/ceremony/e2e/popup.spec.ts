// Actual popup and Callback flows, and the Prover UI they drive.
import palette from '../../../../brand/palette.json' with { type: 'json' }
import { prepareCallback } from './callback.js'
import {
  artifactRequests,
  describePopup,
  expect,
  expectApplicationContinues,
  expectIsolatedProver,
  refuseClose,
  test,
} from './fixtures.js'

for (const wildcard of [false, true])
  for (const native of [false, true])
    test(`actual popup: private callback, isolation, denial, and application continuation${native ? ' with native anchor' : ''}${wildcard ? ' with wildcard Callback admission' : ''} [LIBID-BROWSER-001] [LIBID-BROWSER-005] [LIBID-MOD-012] [LIBID-ASSET-002] [LIBID-OAUTH-002] [LIBID-OAUTH-011] [LIBID-OAUTH-027] [LIBID-BROWSER-003] [LIBID-BROWSER-004] [LIBID-BROWSER-015] [LIBID-BROWSER-018]`, async ({
      bridge,
      ccdp,
      page,
      context,
      request,
      googleProvider,
      launch,
    }) => {
      // The denial page stays where the browser refuses its close, so the Application continues in it.
      await refuseClose(context)
      if (wildcard) {
        const artifact = await request.get(`${ccdp}/ccdp/callback.html`)
        const callback = prepareCallback(await artifact.text(), artifact.headers(), {
          allowedApplicationOrigins: ['*', ccdp],
          ccdpOrigin: ccdp,
        })
        await context.route(`${bridge}/auth/callback`, (route) => route.fulfill(callback))
      }
      const errors: string[] = []
      const callbackScripts: string[] = []
      const navigations: string[] = []
      const failedRequests: string[] = []
      // From navigation requests, not `frame().url()`: Firefox can report a document's scripts
      // before its commit, so the Prover's would pass for Callback's and be aborted. Callback can
      // still ask once the Prover's request is out, so scripts from the Bridge, which nothing else
      // loads, count too. The root Worker answers the Prover's own load, which routing never sees,
      // so `origin` stays the Bridge's; this holds while the Worker serves every Prover script too.
      let origin = ''
      await context.route('**/*', async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        if (request.isNavigationRequest()) origin = url.origin
        if (
          request.resourceType() === 'script' &&
          !request.serviceWorker() &&
          [origin, url.origin].includes(bridge)
        ) {
          callbackScripts.push(url.pathname)
          await route.abort()
        } else await route.fallback()
      })
      context.on('page', (p) => {
        p.on('pageerror', (e) => errors.push(e.message))
        p.on('framenavigated', (frame) => {
          const url = new URL(frame.url())
          navigations.push(url.origin + url.pathname)
        })
      })
      context.on('requestfailed', (request) => {
        const url = new URL(request.url())
        failedRequests.push(
          `${request.resourceType()} ${url.origin}${url.pathname}: ${request.failure()?.errorText}`,
        )
      })
      await googleProvider()
      const popup = await launch(
        `?ledger=${native ? 'test:mainnet' : 'test:testnet'}`,
        native
          ? () =>
              page.evaluate(() => {
                window.open = () => null
              })
          : undefined,
      )
      try {
        await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'denied' })
      } catch (error) {
        console.log(
          'Popup flow failure:',
          JSON.stringify({
            path: new URL(popup.url()).pathname,
            popup: await describePopup(popup),
            errors,
            callbackScripts,
            navigations,
            failedRequests,
            runs: await page.evaluate(() => window.runs).catch(() => 'application unavailable'),
          }),
        )
        throw error
      }
      await expectIsolatedProver(popup)
      await expect.poll(() => popup.evaluate(() => window.closeCalls)).toBe(1)
      expect(await page.evaluate(() => window.ceremonyClosed)).toBeUndefined()
      await expectApplicationContinues(page)
      expect(errors).toEqual([])
      expect(callbackScripts).toEqual([])
    })

test('a refused denial close allows another OAuth run only with direct control [TEST-CCDP-08]', async ({
  context,
  page,
  googleProvider,
  launch,
}) => {
  await refuseClose(context)
  await googleProvider()
  const popup = await launch()
  await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'denied' })
  const detached = await popup.evaluate(() => window.opener === null)
  const navigations: string[] = []
  popup.on('framenavigated', (frame) => navigations.push(new URL(frame.url()).pathname))
  const retry = await page.evaluate(() => window.retry())
  if (detached) {
    expect(retry).toEqual({ status: 'failed', event: 'prefetch-dispatch', events: ['failed'] })
    expect(navigations).toEqual([])
  } else {
    expect(retry.status).toBe('denied')
    expect(navigations).toContain('/ccdp/v1/prefetch')
  }
  await expectApplicationContinues(page)
})

for (const refused of [false, true])
  test(`a Prover whose code cannot load ${refused ? 'says so where its close is refused' : 'closes and ends the run'} [LIBID-BROWSER-033]`, async ({
    assetControl,
    context,
    page,
    googleProvider,
    launch,
  }) => {
    if (refused) await refuseClose(context)
    const chunk = artifactRequests('google/1').find((r) => /\/document-[^/]+\.js$/.test(r.url))!
    await context.request.get(`${assetControl(chunk.url)}&fail`)
    await googleProvider()
    const popup = await launch()
    if (refused) {
      await expect(popup.getByRole('status')).toHaveText(
        'Unable to continue. Return to your application.',
      )
      await expect(popup.getByRole('progressbar')).toHaveCount(0)
      expect(await popup.evaluate(() => window.closeCalls)).toBe(1)
      expect(await popup.evaluate(() => '__libidCeremonyFragment' in window)).toBe(false)
      await popup.getByRole('button', { name: 'Close this tab and go back' }).click()
      expect(await popup.evaluate(() => window.closeCalls)).toBe(2)
    } else {
      await expect.poll(() => popup.isClosed()).toBe(true)
      await expect
        .poll(() => page.evaluate(() => window.result))
        .toMatchObject({ status: 'failed' })
    }
  })

/** A `#rrggbb` palette color as computed styles report it. */
const rgb = (hex: string) =>
  `rgb(${hex
    .match(/\w\w/g)!
    .map((pair) => parseInt(pair, 16))
    .join(', ')})`

test('popup branding stays readable in both system themes and a narrow window', async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 })
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await page.goto(`${app}/ui`)
    await page.evaluate(() => document.fonts.ready)
    const appearance = await page.evaluate(() => ({
      fontLoaded: [...document.fonts].some(
        (font) => font.family.includes('Libron') && font.status === 'loaded',
      ),
      font: getComputedStyle(document.body).fontFamily,
      background: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.body).color,
      overflow: document.documentElement.scrollWidth > innerWidth,
      externalFonts: performance
        .getEntriesByType('resource')
        .some(
          (entry) => /\.woff2?/.test(entry.name) && new URL(entry.name).origin !== location.origin,
        ),
    }))
    expect(appearance.fontLoaded).toBe(true)
    expect(appearance.font).toContain('Libron')
    expect(appearance.background).toBe(rgb(palette[colorScheme].background))
    expect(appearance.text).toBe(rgb(palette[colorScheme].text))
    expect(appearance.overflow).toBe(false)
    expect(appearance.externalFonts).toBe(false)
    await expect(page.locator('.libid-logo')).toBeVisible()
    await expect(page.getByRole('status').first()).toBeVisible()
    await expect(page.getByRole('progressbar')).toBeVisible()
  }
})

test('popup progress follows operation events independently of stage labels [LIBID-PROVER-011] [LIBID-BROWSER-024] [LIBID-BROWSER-025] [LIBID-BROWSER-017]', async ({
  app,
  page,
}) => {
  await page.goto(`${app}/ui`)
  const bar = page.getByRole('progressbar')
  await expect(bar).toHaveAttribute('value', '0')
  await expect(page.locator('.libid-activity')).toHaveCount(0)
  await expect(page.getByText('Preparing your identity proof')).toBeVisible()
  await page.evaluate(() => {
    for (const event of ['proof-worker-bootstrap', 'proof-wasm-load'])
      window.testFeed.emit({ event, phase: 'finished', timestamp: 1, status: 'active' })
  })
  const value = await bar.evaluate((node: HTMLProgressElement) => node.value)
  expect(value).toBeGreaterThan(0)
  await expect(page.getByText('Preparing your identity proof')).toBeVisible()
  await page.evaluate(() => {
    for (const event of ['proof-wasm-load', 'zk-proof-preparation', 'unrelated-observation'])
      window.testFeed.emit({ event, phase: 'finished', timestamp: 1, status: 'active' })
  })
  expect(await bar.evaluate((node: HTMLProgressElement) => node.value)).toBe(value)
  // Every engine here runs with a JIT, so the proving probe adds no hint.
  await expect(page.locator('.libid-hint')).toHaveCount(0)
  // A decorative phrase rotates under the label, out of the accessibility tree.
  await expect(page.locator('.libid-quip')).toHaveText(/\S…$/)
  await expect(page.locator('.libid-quip')).toHaveAttribute('aria-hidden', 'true')
  await expect(page.locator('.libid-stay')).toHaveText("(keep this page open until it's done)")
  await page.evaluate(() => {
    window.testFeed.emit({
      event: 'zk-proof-generation',
      phase: 'started',
      timestamp: 2,
      status: 'active',
    })
    for (const event of [
      'proof-circuit-load',
      'proof-backend-initialization',
      'circuit-inputs',
      'signing-key-fetch',
      'witness',
      'proof',
    ])
      window.testFeed.emit({ event, phase: 'finished', timestamp: 3, status: 'active' })
  })
  // Proof work fills the bar before backend teardown and delivery.
  await expect(bar).toHaveAttribute('value', '1')
  await expect(page.getByText('Creating your identity proof with ZK')).toBeVisible()
  const frames = await page.evaluate(async () => {
    let frames = 0
    const requestFrame = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (callback) =>
      requestFrame((time) => {
        frames++
        callback(time)
      })
    await window.testView.finishProof()
    window.requestAnimationFrame = requestFrame
    return frames
  })
  expect(frames).toBe(2)
  await page.evaluate(() => {
    window.testView.stop()
    window.testView.delivered()
  })
  await expect(bar).toHaveAttribute('value', '1')
  await expect(page.getByText('Proof delivered. Go back to the previous tab.')).toBeVisible()
  await expect(page.locator('.libid-hint')).toHaveCount(0)
  await expect(page.locator('.libid-foot')).toHaveCount(0)
  await expect(page.locator('.libid-activity')).toHaveCount(0)
})

test('popup paint wait skips hidden documents and tolerates stopped animation frames [LIBID-BROWSER-024]', async ({
  app,
  page,
}) => {
  await page.goto(`${app}/ui`)
  await page.evaluate(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    window.requestAnimationFrame = () => {
      throw new Error('Hidden documents should not wait')
    }
    await window.testView.finishProof()
  })
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '1')
  await page.evaluate(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    // Simulate frames stopping while the document is waiting to paint.
    window.requestAnimationFrame = () => 0
    await window.testView.finishProof()
  })
})

test('Callback clears unsupported versions and unconfigured direct visits locally [KIT-010] [CSP-007] [TEST-CCDP-02] [LIBID-OAUTH-005]', async ({
  bridge,
  ccdp,
  page,
}) => {
  const id = '6e171568-54e1-4f0d-aeb5-e8859826476a'
  const outbound: string[] = []
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).pathname === '//auth/callback')
      await route.fulfill({ response: await page.request.get(`${bridge}/auth/callback`) })
    else if (route.request().isNavigationRequest()) await route.continue()
    else {
      outbound.push(route.request().resourceType())
      await route.abort()
    }
  })
  for (const path of [
    `/auth/callback?state=v99.${id}`,
    `/auth/callback#state=v99.${id}`,
    `//auth/callback?state=v99.${id}`,
  ]) {
    // A hash-only navigation in the previous Callback document does not rerun its entry.
    await page.goto('about:blank')
    await page.goto(bridge + path)
    await expect(page.getByRole('status')).toHaveText(
      'This ceremony version is no longer supported. Update the application and try again.',
    )
    await expect(page).toHaveURL(bridge + path.split(/[?#]/)[0])
  }
  await page.goto(`${ccdp}/ccdp/callback.html#state=v1.${id}`)
  // An unconfigured deployment slot fails with package-owned text, locally.
  await expect(page.getByRole('status')).toHaveText(
    'Invalid Callback inputs Return to your application.',
  )
  expect(page.url()).toBe(`${ccdp}/ccdp/callback.html`)
  expect(outbound).toEqual([])
})
