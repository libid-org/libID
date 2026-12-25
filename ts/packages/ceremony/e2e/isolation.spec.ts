// Connections, origins and windows that must not stand in for one another.
import { describePopup, expect, refuseClose, test } from './fixtures.js'

test('two independently supplied connections cannot replace each other [LIBID-BROWSER-014]', async ({
  app,
  bridge,
  page,
  context,
  googleProvider,
}) => {
  const states = new Set<string>()
  await googleProvider((state) => {
    states.add(state)
    return `${bridge}/auth/callback#error=access_denied&state=${state}`
  })
  await page.goto(app)
  await page.waitForFunction(() => window.ready)
  // Both launches start before either popup opens.
  await page.locator('#launch').click()
  await page.locator('#launch').click()
  try {
    await expect.poll(() => page.evaluate(() => window.completed.length)).toBe(2)
  } catch (error) {
    console.log(
      'Concurrent ceremony failure',
      JSON.stringify({
        states: states.size,
        runs: await page.evaluate(() => window.runs),
        popups: await Promise.all(
          context
            .pages()
            .filter((popup) => popup !== page)
            .map(describePopup),
        ),
      }),
    )
    throw error
  }
  expect(states.size).toBe(2)
  expect(await page.evaluate(() => window.completed)).toEqual([
    { status: 'denied' },
    { status: 'denied' },
  ])
})

test('Prover rejects a changed Application origin in the same opener window [TEST-CCDP-04] [TEST-COMMON-14] [LIBID-OAUTH-017]', async ({
  ccdp,
  page,
  context,
  request,
  assetControl,
  googleProvider,
  launch,
}) => {
  await refuseClose(context)
  await googleProvider()
  // A second origin admitted by Callback's deployment. The retained WindowProxy
  // is unchanged, but this new document is not the Application Callback bound.
  await context.route(`${ccdp}/changed-application`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<script>
      window.addEventListener('message', event => {
        if (event.data?.type !== 'message-port') return
        const channel = new MessageChannel()
        event.source.postMessage(event.data, event.origin, [channel.port2])
      })
    </script>`,
    }),
  )
  // The Worker serves the Prover document itself, so hold the code it preloads instead.
  const prover = await (await request.get(`${ccdp}/ccdp/v1/prover`)).text()
  const control = assetControl(/<link rel="modulepreload" href="([^"]+)">/.exec(prover)![1])
  await request.get(`${control}&hold=1`)
  const popup = await launch()
  await popup.waitForURL(`${ccdp}/ccdp/v1/prover**`, { waitUntil: 'commit' })
  // Callback already authenticated and constructed the private fragment.
  await page.goto(`${ccdp}/changed-application`)
  await request.get(`${control}&release=1`)
  await expect(popup.locator('body')).toContainText('connection failed authentication')
  await expect.poll(() => popup.evaluate(() => window.closeCalls)).toBe(1)
  expect(await popup.evaluate(() => location.hash)).toBe('')
  expect(new URL(page.url()).origin).toBe(ccdp)
})

test('provider isolation ends Application and returning Callback reports its own connection failure [TEST-CCDP-08] [TEST-CCDP-03A] [LIBID-BROWSER-005] [LIBID-OAUTH-020] [LIBID-BROWSER-009] [LIBID-BROWSER-033] [LIBID-BROWSER-034] [TEST-CCDP-03C] [LIBID-BROWSER-035]', async ({
  app,
  bridge,
  ccdp,
  page,
  context,
  googleProvider,
  launch,
}) => {
  // As a browser does in a tab it restored.
  await refuseClose(context)
  // Serve COOP over HTTP: WebKit does not apply it to the intercepted response.
  await googleProvider((state) => `${bridge}/isolating-provider?state=${encodeURIComponent(state)}`)
  const popup = await launch()
  await expect(popup.locator('#return')).toBeVisible()
  const ceremonyId = new URL(popup.url()).searchParams.get('state')!.slice('v1.'.length)
  expect(await popup.evaluate(() => window.opener === null)).toBe(true)
  // Background polling may be suspended; observe from the active application.
  await page.bringToFront()
  await expect
    .poll(() => page.evaluate(() => window.ceremonyClosed))
    .toEqual({
      outcome: 'failed',
      code: 'popup-unavailable',
    })
  // Consent can continue even though Application has lost the window handle.
  expect(popup.isClosed()).toBe(false)
  const moved = popup.waitForRequest(`${ccdp}/ccdp/v1/diag/no-opener`)
  await popup.locator('#return').click()
  // With no opener, Callback moves to the CCDP page that counts this cause, without a Referer.
  expect(await (await moved).headerValue('referer')).toBeNull()
  // That page cannot close, so it returns to the application that Prefetch noted.
  await expect(popup).toHaveURL(`${app}/#libid-sign-in-interrupted`)
  expect(await popup.evaluate(() => document.referrer)).toBe('')
  expect(await popup.evaluate(() => window.opener)).toBeNull()
  expect(await page.evaluate(() => window.completed)).toEqual([])
  // The note served once: the same ceremony now ends on the failure page.
  await popup.goto(`${ccdp}/ccdp/v1/diag/no-opener#${ceremonyId}`)
  await expect(popup.locator('[role="status"]')).toContainText(
    'Unable to reconnect to the application',
  )
  await expect(popup.locator('[role="status"]')).toContainText(
    'The sign-in provider may have isolated this window',
  )
  await expect(popup.locator('progress')).toHaveCount(0)
  await expect(popup).toHaveURL(`${ccdp}/ccdp/v1/diag/no-opener`)
  // The page tried to close once drawn; the button tries again on a tap, then gives way to words.
  const button = popup.getByRole('button', { name: 'Close this tab and go back' })
  expect(await popup.evaluate(() => window.closeCalls)).toBe(1)
  await button.click()
  expect(await popup.evaluate(() => window.closeCalls)).toBe(2)
  await expect(button).toHaveCount(0)
  await expect(popup.locator('[role="status"]')).toContainText('Close it yourself.')
})

test('the returning Callback moves to its cause page, which closes the provider-isolated window with no tap [TEST-CCDP-08A] [LIBID-BROWSER-033] [LIBID-BROWSER-034] [TEST-CCDP-03C] [LIBID-BROWSER-035]', async ({
  app,
  bridge,
  ccdp,
  page,
  googleProvider,
  launch,
}) => {
  // Serve COOP over HTTP: WebKit does not apply it to the intercepted response.
  await googleProvider((state) => `${bridge}/isolating-provider?state=${encodeURIComponent(state)}`)
  const popup = await launch()
  await expect(popup.locator('#return')).toBeVisible()
  expect(await popup.evaluate(() => window.opener === null)).toBe(true)
  const moved = popup.waitForRequest(`${ccdp}/ccdp/v1/diag/no-opener`)
  await popup.locator('#return').click()
  await moved
  const returned: string[] = []
  popup.on('request', (request) => {
    if (request.url().startsWith(app)) returned.push(request.url())
  })
  await expect.poll(() => popup.isClosed()).toBe(true)
  // The application is behind the window, so none is loaded inside it.
  expect(returned).toEqual([])
  expect(await page.evaluate(() => window.completed)).toEqual([])
})

test('a denying Prover reports the denial, then closes its window with no tap [TEST-CCDP-08A] [LIBID-BROWSER-033]', async ({
  page,
  googleProvider,
  launch,
}) => {
  await googleProvider()
  const popup = await launch()
  await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'denied' })
  await expect.poll(() => popup.isClosed()).toBe(true)
})
