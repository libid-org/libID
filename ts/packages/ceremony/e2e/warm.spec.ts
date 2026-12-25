// The blank CCDP page the client frames in the application page while a run may start.
import { expect, test } from './fixtures.js'

const warmPath = '/ccdp/warm.html'

test('frames the blank CCDP page once the version list is read, outside WebKit, and drops it for good at Prefetch readiness [LIBID-BROWSER-035]', async ({
  browserName,
  ccdp,
  context,
  page,
  launch,
}) => {
  const ccdpRequests: { path: string; referer?: string }[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.origin === ccdp)
      ccdpRequests.push({ path: url.pathname, referer: request.headers().referer })
  })
  const problems: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(error.message))
  const webkit = browserName === 'webkit'
  const warmResponse = webkit ? undefined : page.waitForResponse(`${ccdp}${warmPath}`)
  // The provider's page never moves on: the run waits there until its window closes.
  await context.route('https://accounts.google.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Sign in</title>' }),
  )
  const frames = page.locator('iframe')
  const events = () => page.evaluate(() => window.events)
  const popup = await launch('', async () => {
    // The client is ready and the page loaded: a frame would be in by now.
    if (webkit) return expect(frames).toHaveCount(0)
    await expect(frames).toHaveCount(1)
    await expect(frames).toHaveAttribute('src', `${ccdp}${warmPath}`)
    const response = await warmResponse
    expect(response?.status()).toBe(200)
    expect(response?.headers()['content-security-policy']).not.toContain('frame-ancestors')
    await expect.poll(() => page.frames().some((f) => f.url() === `${ccdp}${warmPath}`)).toBe(true)
    // Nothing on the CCDP origin comes before the version list; the frame sends no referrer.
    expect(ccdpRequests.map((r) => r.path).slice(0, 2)).toEqual(['/ccdp/versions.json', warmPath])
    expect(ccdpRequests[1].referer).toBeUndefined()
  })
  await expect
    .poll(async () =>
      (await events()).some(
        (e) => e.status === 'active' && e.event === 'prefetch-dispatch' && e.phase === 'finished',
      ),
    )
    .toBe(true)
  await expect(frames).toHaveCount(0)
  const [started] = (await events()).filter(
    (e) => e.status === 'active' && e.event === 'prefetch-dispatch' && e.phase === 'started',
  )
  const age = started.status === 'active' && started.instrumentation?.attributes?.['warm-frame-ms']
  if (webkit) expect(age).toBeUndefined()
  else expect(Number.isInteger(age) && Number(age) >= 0).toBe(true)
  // Closing the window below logs the popup's own popup-unavailable diagnostic.
  expect(problems).toEqual([])
  await popup.close()
  await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'failed' })
  await expect(frames).toHaveCount(0)
  expect(ccdpRequests.filter((r) => r.path === warmPath)).toHaveLength(webkit ? 0 : 1)
})
