// Real-browser qualification of the popup connection: scripted and
// native-anchor creation, opener authentication, connected navigation into
// and out of a COOP-isolated document over one preserved port, port expiry
// across a non-participating hop, and control after the opener is severed.

import { expect, type Page, test } from '@playwright/test'

const APP_A = 'https://app-a.localhost:4581'
const APP_B = 'https://app-b.localhost:4582'
const POPUP = 'https://popup.localhost:4583'
const POPUP_B = 'https://popup-b.localhost:4584'

const freshId = () => crypto.randomUUID()

interface Pong {
  type: 'pong'
  n: number
  path: string
  isolated: boolean
}

const events = (page: Page) =>
  page.evaluate(() => (window as unknown as { __events: unknown[] }).__events)
const diag = (page: Page) => page.evaluate(() => (window as unknown as { __diag: string[] }).__diag)

/** Arm the application page and click its anchor for one connection id. */
async function open(
  page: Page,
  options: {
    app?: string
    id?: string
    href?: string
    blocked?: boolean
    /** Send this ping the instant the application's handshake completes. */
    pingOnHandshake?: number
  } = {},
): Promise<{ id: string; popup: Page }> {
  const id = options.id ?? freshId()
  await page.goto(options.app ?? APP_A)
  await page.evaluate(
    ([id, href, blocked, ping]) => {
      const w = window as unknown as {
        __id: string
        __destination: string
        open: unknown
        __onDiag?: (code: string) => void
        __conn: { send(v: unknown): void }
      }
      w.__id = id
      w.__destination = href
      if (blocked) w.open = () => null
      if (ping !== null) {
        w.__onDiag = (code) => {
          if (code === 'carrier-message-port') w.__conn.send({ type: 'ping', n: ping })
        }
      }
    },
    [
      id,
      options.href ?? `${POPUP}/p#c=${id}`,
      options.blocked ?? false,
      options.pingOnHandshake ?? null,
    ] as const,
  )
  const popupPromise = page.context().waitForEvent('page')
  await page.click('#go')
  return { id, popup: await popupPromise }
}

const ping = (page: Page, n: number) =>
  page.evaluate(async (n) => {
    const connection = (
      window as unknown as {
        __conn: { ready: Promise<void>; send(v: unknown): void }
      }
    ).__conn
    // Popup readiness does not imply its acknowledgement has reached Application.
    await connection.ready
    connection.send({ type: 'ping', n })
  }, n)

/** Split a test URL written with an inline fragment into the structured pair. */
const split = (url: string): [string, string] => {
  const [base, hash = ''] = url.split('#')
  return [base, hash]
}

const navigateAway = (page: Page, url: string) =>
  page.evaluate(
    ([base, hash]) =>
      (
        window as unknown as {
          __conn: { navigateAway(u: string, f: URLSearchParams): Promise<void> }
        }
      ).__conn.navigateAway(base, new URLSearchParams(hash)),
    split(url),
  )

const navigate = (page: Page, url: string) =>
  page.evaluate(
    ([base, hash]) =>
      (
        window as unknown as { __conn: { navigate(u: string, f: URLSearchParams): Promise<void> } }
      ).__conn.navigate(base, new URLSearchParams(hash)),
    split(url),
  )

/**
 * Wait for both of the fixture's workers. A hop allows its keeping worker two seconds, and
 * `serviceWorker.ready` on `/p` answers for `/p`'s own, not for the root one other paths use.
 */
const workersReady = (page: Page): Promise<void> =>
  expect
    .poll(() =>
      page.evaluate(async () =>
        (await navigator.serviceWorker.getRegistrations()).map((r) => r.active?.state),
      ),
    )
    .toEqual(['activated', 'activated'])

/** Run an action that replaces the popup document and wait for the new one. */
async function nextDocument(popup: Page, action: () => Promise<unknown>): Promise<void> {
  await popup.waitForLoadState('domcontentloaded')
  await Promise.all([popup.waitForEvent('domcontentloaded', { timeout: 15_000 }), action()])
}

async function expectPong(page: Page, n: number): Promise<Pong> {
  await expect
    .poll(async () =>
      (await events(page)).filter((e) => (e as Pong).n === n && (e as Pong).type === 'pong'),
    )
    .toHaveLength(1)
  return (await events(page)).find((e) => (e as Pong).n === n) as Pong
}

test('[POPUP-WINDOW-001] [POPUP-WINDOW-004] [POPUP-PORT-001] scripted open connects over MessagePort', async ({
  page,
}) => {
  const { popup } = await open(page)
  await expect(popup.locator('#status')).toHaveText('connected')
  await expectPong(page, 0)
  await ping(page, 1)
  expect(await expectPong(page, 1)).toMatchObject({ path: '/p', isolated: false })
  expect(await diag(page)).toEqual([
    'window-opened',
    'control-direct',
    'window-committed',
    'carrier-message-port',
  ])
  expect(await diag(popup)).toEqual(['carrier-message-port'])
  // A separate window, not a tab: the requested size took effect. (Chromium
  // drops the BarProp flags after a cross-origin navigation; size persists.)
  expect(await popup.evaluate(() => window.outerWidth)).toBe(480)
})

test('[POPUP-WINDOW-005] concurrent opens receive distinct placement hints and connect', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const open = window.open.bind(window)
    const features: string[] = []
    ;(window as unknown as { __features: string[] }).__features = features
    window.open = (url, target, options) => {
      features.push(options ?? '')
      return open(url, target, options)
    }
  })
  const { popup: first } = await open(page)
  await expect(first.locator('#status')).toHaveText('connected')
  const id = freshId()
  await page.evaluate(
    ([id, destination]) => Object.assign(window, { __id: id, __destination: destination }),
    [id, `${POPUP}/p#c=${id}`] as const,
  )
  const opened = page.waitForEvent('popup')
  await page.click('#go')
  const second = await opened
  await expect(second.locator('#status')).toHaveText('connected')
  expect(first.isClosed()).toBe(false)
  await ping(page, 1)
  await expectPong(page, 1)
  const features = await page.evaluate(
    () => (window as unknown as { __features: string[] }).__features,
  )
  expect(features).toHaveLength(2)
  for (const value of features)
    expect(value).toMatch(/^popup,width=480,height=720,left=-?\d+,top=-?\d+$/)
  expect(features[0]).not.toBe(features[1])
  // Browser/OS placement can override these hints, especially tabs and WebKit headless.
  await first.close()
  await second.close()
})

test('[POPUP-WINDOW-002] [POPUP-WINDOW-004] blocked scripted open binds the native anchor popup', async ({
  page,
}) => {
  const { popup } = await open(page, { blocked: true })
  await expect(popup.locator('#status')).toHaveText('connected')
  // An anchor carries no features, so the popup it creates is a tab.
  expect(await popup.evaluate(() => window.toolbar.visible)).toBe(true)
  await ping(page, 1)
  await expectPong(page, 1)
  expect(await diag(page)).toEqual(['window-blocked', 'window-bound', 'carrier-message-port'])
  expect(
    await page.evaluate(
      () => (window as unknown as { __popupWindow: { opened: boolean } }).__popupWindow.opened,
    ),
  ).toBe(true)
})

test('[POPUP-CONNECTION-009/011] HTTP loopback authenticates and preserves an isolated replacement', async ({
  page,
}) => {
  const id = freshId()
  const origin = 'http://localhost:4586'
  const { popup } = await open(page, {
    app: 'http://127.0.0.1:4585',
    id,
    href: `${origin}/p#c=${id}`,
  })
  await expect(popup.locator('#status')).toHaveText('connected')
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${origin}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  await expect.poll(() => diag(popup)).toContain('carrier-restored')
  await ping(page, 1)
  expect(await expectPong(page, 1)).toMatchObject({ path: '/isolated', isolated: true })
})

test('[POPUP-WINDOW-003] a noopener anchor is refused before anything opens', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(APP_A)
  const url = page.url()
  await page.evaluate(() => {
    // Browsers read link types case-insensitively, so the check must too.
    ;(document.getElementById('go') as HTMLAnchorElement).rel = 'NoOpEnEr'
  })
  const pages = page.context().pages().length
  await page.click('#go')
  await expect
    .poll(() => errors)
    .toEqual([expect.stringContaining('the anchor must not sever the opener')])
  await page.waitForTimeout(300)
  // Neither a popup nor the application page navigated, and no connection exists.
  expect(page.context().pages()).toHaveLength(pages)
  expect(page.url()).toBe(url)
  expect(await diag(page)).toEqual([])
})

test('[POPUP-CONNECTION-001] an unlisted application origin is rejected by the popup', async ({
  page,
}) => {
  const { popup } = await open(page, { app: APP_B })
  await expect(popup.locator('#status')).toHaveText('failed: handshake-rejected')
  // The popup answers the refused reply on its port, so the application fails at once.
  await expect
    .poll(() => diag(page))
    .toEqual([
      'window-opened',
      'control-direct',
      'window-committed',
      'handshake-rejected',
      'connection-failed',
    ])
})

test('[POPUP-CONTROL-002] [POPUP-CONNECTION-003] [POPUP-KEEPER-003] one port survives app-driven navigation into and out of isolation', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  const canNavigateAway = () =>
    page.evaluate(
      () => (window as unknown as { __conn: { canNavigateAway?: boolean } }).__conn.canNavigateAway,
    )
  expect(await canNavigateAway()).toBe(true)
  // Let the first document's registration activate before navigating.
  await workersReady(popup)

  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await popup.evaluate(() => crossOriginIsolated)).toBe(true)
  expect(await diag(popup)).toEqual(['carrier-restored'])
  expect(
    await popup.evaluate(
      () => (window as unknown as { __conn: { peerOrigin: string } }).__conn.peerOrigin,
    ),
  ).toBe(APP_A)
  expect(
    await page.evaluate(
      () => (window as unknown as { __conn: { peerOrigin: string } }).__conn.peerOrigin,
    ),
  ).toBe(POPUP)
  await ping(page, 2)
  expect(await expectPong(page, 2)).toMatchObject({ path: '/isolated', isolated: true })
  // B2 qualification: the COOP switch makes the retained handle report closed.
  expect(await canNavigateAway()).toBe(false)
  expect(
    await page.evaluate(() => (window as unknown as { __handle: Window }).__handle.closed),
  ).toBe(true)

  await nextDocument(popup, () => navigate(page, `${POPUP}/p#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  expect(
    await popup.evaluate(
      () => (window as unknown as { __conn: { peerOrigin: string } }).__conn.peerOrigin,
    ),
  ).toBe(APP_A)
  expect(
    await page.evaluate(
      () => (window as unknown as { __conn: { peerOrigin: string } }).__conn.peerOrigin,
    ),
  ).toBe(POPUP)
  await ping(page, 3)
  expect(await expectPong(page, 3)).toMatchObject({ path: '/p', isolated: false })

  const appDiag = await diag(page)
  expect(appDiag.filter((c) => c === 'carrier-message-port')).toHaveLength(1)
  expect(appDiag.filter((c) => c === 'control-connected')).toHaveLength(2)
  expect(appDiag).not.toContain('fallback-unavailable')
})

test('[POPUP-CONTROL-003] [POPUP-CONTROL-004] close reaches a severed popup over the port', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  const closed = popup.waitForEvent('close')
  await page.evaluate(() =>
    (window as unknown as { __conn: { close(): Promise<void> } }).__conn.close(),
  )
  await closed
  expect(await diag(page)).toContain('connection-closed')
})

test('[POPUP-CONTROL-003] [POPUP-KEEPER-003] a close while the worker keeps the port reaches the next document', async ({
  page,
  request,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  const hold = `close-${id}`
  // Severed, then in-flight same-origin replacement: the close waits in the port the worker keeps.
  await navigate(page, `${POPUP}/p?hold=${hold}#c=${id}`)
  expect((await request.get(`${POPUP}/held?hold=${hold}`)).ok()).toBe(true)
  await page.evaluate(() =>
    (window as unknown as { __conn: { close(): Promise<void> } }).__conn.close(),
  )
  const closed = popup.waitForEvent('close', { timeout: 10_000 })
  expect((await request.get(`${POPUP}/release?hold=${hold}`)).ok()).toBe(true)
  await closed
})

test('[POPUP-CONTROL-003] close uses the live handle directly', async ({ page }) => {
  const { popup } = await open(page)
  await expectPong(page, 0)
  const closed = popup.waitForEvent('close')
  await page.evaluate(() =>
    (window as unknown as { __conn: { close(): Promise<void> } }).__conn.close(),
  )
  await closed
})

test('[POPUP-CONNECTION-008] popup-initiated navigation preserves the port', async ({ page }) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () =>
    page.evaluate(
      (url) =>
        (window as unknown as { __conn: { send(v: unknown): void } }).__conn.send({
          type: 'go',
          url: url.split('#')[0],
          fragment: url.split('#')[1] ?? '',
        }),
      `${POPUP}/isolated#c=${id}`,
    ),
  )
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await ping(page, 4)
  expect(await expectPong(page, 4)).toMatchObject({ path: '/isolated', isolated: true })
})

test('[POPUP-KEEPER-003] [POPUP-CONNECTION-003] a long non-participating hop expires the port; the next document re-establishes', async ({
  page,
}) => {
  test.slow()
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  const next = encodeURIComponent(`${POPUP}/p#c=${id}`)
  await nextDocument(popup, () =>
    navigate(page, `${POPUP}/external?delay=5500&forwardHash=1&next=${next}`),
  )
  await expect(popup.locator('#status')).toHaveText('external')
  await nextDocument(popup, () => popup.getByRole('button', { name: 'Return' }).click())
  await expect(popup.locator('#status')).toHaveText('connected')
  // The forwarded continuity capability queried the worker after the 5 s deadline,
  // found the entry expired (`claim-empty`), and re-established over its opener.
  expect(await diag(popup)).toEqual(['claim-empty', 'carrier-message-port'])
  await ping(page, 5)
  expect(await expectPong(page, 5)).toMatchObject({ path: '/p' })
  expect((await diag(page)).filter((c) => c === 'carrier-message-port')).toHaveLength(2)
})

test('[POPUP-KEEPER-003] a stalled hop navigates again and keeps its port past the deadline', async ({
  page,
}) => {
  test.slow()
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  // The first two requests never answer, so the destination commits only on the
  // second retry, after the claim deadline has passed since the keep.
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated?stall=${id}&hangs=2#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await ping(page, 9)
  expect(await expectPong(page, 9)).toMatchObject({ path: '/isolated', isolated: true })
})

test('[POPUP-KEEPER-005] an explicit root scope keeps and claims through the root registration', async ({
  page,
}) => {
  const id = freshId()
  const { popup } = await open(page, { id, href: `${POPUP}/p?scope=/#c=${id}` })
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated?scope=/#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await nextDocument(popup, () => navigate(page, `${POPUP}/p?scope=/#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await ping(page, 8)
  expect(await expectPong(page, 8)).toMatchObject({ path: '/p' })
})

test('[POPUP-KEEPER-003] a short non-participating hop without the continuity capability re-establishes over the opener', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  const next = encodeURIComponent(`${POPUP}/p#c=${id}`)
  await nextDocument(popup, () => navigate(page, `${POPUP}/external?next=${next}`))
  await nextDocument(popup, () => popup.getByRole('button', { name: 'Return' }).click())
  await expect(popup.locator('#status')).toHaveText('connected')
  // /external navigated onward without the per-hop continuity capability, so /p re-authenticated.
  expect(await diag(popup)).toEqual(['carrier-message-port'])
  await ping(page, 6)
  await expectPong(page, 6)
  // A subsequent same-origin hop while the earlier unclaimed entry is still live
  // uses a fresh claimToken and must not collide with the stale entry.
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await ping(page, 7)
  expect(await expectPong(page, 7)).toMatchObject({ path: '/isolated', isolated: true })
})

test('[POPUP-KEEPER-002] a same-origin tab knowing only connectionId cannot hijack or evict a held port', async ({
  page,
  context,
  request,
}) => {
  const id = freshId()
  // Pin both victim and rogue documents to the root Service Worker (`?scope=/`) so
  // every KEEP and CLAIM targets the exact same continuity worker instance.
  const { popup } = await open(page, { id, href: `${POPUP}/p?scope=/#c=${id}` })
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${POPUP}/isolated?scope=/#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  const hold = `hijack-${id}`
  // Start a same-origin hop and pause its HTTP response once the port is held in the worker.
  await navigate(page, `${POPUP}/p?scope=/&hold=${hold}#c=${id}`)
  expect((await request.get(`${POPUP}/held?hold=${hold}`)).ok()).toBe(true)

  // 1. Rogue same-origin CLAIM attempts (no token and forged 64-hex token)
  // 2. Rogue same-origin KEEP eviction attempt from an attacker app opening a
  //    wildcard-allowlist page (/p-any, like /prefetch) with the victim's public id
  //    and triggering a same-origin navigate (KEEP into the SAME root worker under a distinct token).
  const [rogueNoToken, rogueForgedToken, attackerApp] = await Promise.all([
    context.newPage(),
    context.newPage(),
    context.newPage(),
  ])
  const [, , attackerPopup] = await Promise.all([
    rogueNoToken.goto(`${POPUP}/p?scope=/#c=${id}`),
    rogueForgedToken.goto(`${POPUP}/p?scope=/#!libid-popup-claim=${'f'.repeat(64)}&c=${id}`),
    open(attackerApp, { app: APP_B, id, href: `${POPUP}/p-any?scope=/#c=${id}` }).then(
      (r) => r.popup,
    ),
  ])
  await Promise.all([
    expect(rogueNoToken.locator('#status')).toHaveText('failed: fallback-unavailable'),
    expect(rogueForgedToken.locator('#status')).toHaveText('failed: fallback-unavailable'),
    expect(attackerPopup.locator('#status')).toHaveText('connected'),
  ])
  // Attacker triggers a real PortKeeper KEEP into the same root worker under the victim's id.
  await nextDocument(attackerPopup, () =>
    navigate(attackerApp, `${POPUP}/external?scope=/#c=${id}`),
  )
  await expect(attackerPopup.locator('#status')).toHaveText('external')
  expect(await diag(rogueNoToken)).toEqual(['fallback-unavailable', 'connection-failed'])
  expect(await diag(rogueForgedToken)).toEqual([
    'claim-empty',
    'fallback-unavailable',
    'connection-failed',
  ])
  await Promise.all([
    rogueNoToken.close(),
    rogueForgedToken.close(),
    attackerPopup.close(),
    attackerApp.close(),
  ])

  // Release the genuine destination: it still restores the exact held port.
  await nextDocument(popup, async () => {
    expect((await request.get(`${POPUP}/release?hold=${hold}`)).ok()).toBe(true)
  })
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-restored'])
  await ping(page, 11)
  expect(await expectPong(page, 11)).toMatchObject({ path: '/p' })
})

test('[POPUP-CONNECTION-002] [POPUP-CONNECTION-005] direct navigation into isolation without a carrier fails closed', async ({
  page,
}) => {
  const id = freshId()
  const { popup } = await open(page, { id, href: `${POPUP}/isolated#c=${id}` })
  await expect(popup.locator('#status')).toHaveText('failed: fallback-unavailable')
  expect(await diag(popup)).toEqual(['fallback-unavailable', 'connection-failed'])
  // The application sees the severed handle only after the first navigation's grace.
  await expect
    .poll(() => events(page), { timeout: 10_000 })
    .toContainEqual({
      type: 'end',
      outcome: 'failed',
      code: 'popup-unavailable',
    })
  expect((await diag(page)).slice(-4)).toEqual([
    'handle-closed',
    'window-uncommitted',
    'popup-unavailable',
    'connection-failed',
  ])
})

test('[POPUP-CONTROL-002] malformed navigation fails before any browser operation', async ({
  page,
}) => {
  const { popup } = await open(page)
  await expectPong(page, 0)
  for (const bad of [
    'http://popup.localtest.me:4583/p',
    '/p',
    'https://u:p@popup.localtest.me:4583/p',
  ]) {
    await expect(navigate(page, bad)).rejects.toThrow()
  }
  expect(new URL(popup.url()).pathname).toBe('/p')
  expect((await diag(page)).filter((c) => c === 'control-rejected')).toHaveLength(3)
})

test('[POPUP-CONNECTION-008] [POPUP-CONNECTION-009] a cross-origin participating hop re-handshakes over the opener', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)

  await nextDocument(popup, () => navigate(page, `${POPUP_B}/p#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(popup.url()).toContain(POPUP_B)
  // No registration on the new origin yet: no claim, a fresh opener handshake.
  expect(await diag(popup)).toEqual(['carrier-message-port'])
  await ping(page, 7)
  expect(await expectPong(page, 7)).toMatchObject({ path: '/p' })

  // Back to the first origin cross-origin: no continuity capability, fresh opener handshake.
  await nextDocument(popup, () => navigate(page, `${POPUP}/p#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-message-port'])
  await ping(page, 8)
  await expectPong(page, 8)
  expect((await diag(page)).filter((c) => c === 'carrier-message-port')).toHaveLength(3)
})

for (const outcome of ['closed', 'connected'] as const) {
  test(`[POPUP-CONNECTION-006] [POPUP-CONNECTION-008] an announced cross-origin hop is watched until its document is ${outcome}`, async ({
    page,
  }) => {
    const { id, popup } = await open(page)
    await expectPong(page, 0)
    // The next document is still loading while the popup keeps showing this one.
    let load!: () => void
    const loading = new Promise<void>((resolve) => {
      load = resolve
    })
    const requested = page.context().waitForEvent('request', (r) => r.url() === `${POPUP_B}/p`)
    await page.context().route(`${POPUP_B}/p`, async (route) => {
      await loading
      await route.continue().catch(() => {})
    })
    await popup.evaluate(
      ([url, id]) =>
        void (
          window as unknown as {
            __conn: { navigate(u: string, f: URLSearchParams): Promise<void> }
          }
        ).__conn.navigate(url, new URLSearchParams({ c: id })),
      [`${POPUP_B}/p`, id] as const,
    )
    await requested
    await page.evaluate(() =>
      (window as unknown as { __conn: { expectDocument(): void } }).__conn.expectDocument(),
    )
    const end = async () =>
      (await events(page)).filter((e) => (e as { type: string }).type === 'end')
    if (outcome === 'closed') {
      await popup.close()
      await expect
        .poll(end)
        .toEqual([{ type: 'end', outcome: 'failed', code: 'popup-unavailable' }])
      load()
      return
    }
    load()
    await expect
      .poll(async () => (await diag(page)).filter((c) => c === 'carrier-message-port'))
      .toHaveLength(2)
    await ping(page, 3)
    await expectPong(page, 3)
    expect(await end()).toEqual([])
  })
}

test('[POPUP-CONNECTION-008] a cross-origin isolated destination needs a fallback constructor', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  await nextDocument(popup, () => navigate(page, `${POPUP_B}/isolated#c=${id}`))
  await expect(popup.locator('#status')).toHaveText('failed: fallback-unavailable')
  expect(await diag(popup)).toEqual(['fallback-unavailable', 'connection-failed'])
})

test('[POPUP-CONTROL-005] navigateAway leaves for a provider page directly and the return re-handshakes', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  const next = encodeURIComponent(`${POPUP}/p#c=${id}`)
  await nextDocument(popup, () => navigateAway(page, `${POPUP}/external?next=${next}`))
  expect((await diag(page)).at(-1)).toBe('control-direct')
  await nextDocument(popup, () => popup.getByRole('button', { name: 'Return' }).click())
  await expect(popup.locator('#status')).toHaveText('connected')
  // Nothing was kept: the returning document had no continuity capability and used its opener.
  expect(await diag(popup)).toEqual(['carrier-message-port'])
  await ping(page, 9)
  await expectPong(page, 9)
  expect((await diag(page)).filter((c) => c === 'carrier-message-port')).toHaveLength(2)
})

test('[POPUP-CONTROL-005] a navigation the engine refuses fails with a stable code', async ({
  page,
  browserName,
}) => {
  const { popup } = await open(page)
  await expectPong(page, 0)
  await nextDocument(popup, () => navigateAway(page, `${POPUP}/external?disown=1`))
  // Cut from its opener, the cross-origin window may not be navigated by the application in
  // WebKit (SecurityError "The operation is insecure.") or Chromium; Firefox still allows it.
  const refused = browserName !== 'firefox'
  const outcome = await navigateAway(page, `${POPUP}/external`).then(
    () => 'navigated',
    (error: Error) => error.message,
  )
  if (!refused) {
    expect(outcome).toBe('navigated')
    expect((await diag(page)).at(-1)).toBe('control-direct')
    return
  }
  expect(outcome).toContain('popup-unavailable')
  expect((await diag(page)).slice(-3)).toEqual([
    'handle-unnavigable',
    'popup-unavailable',
    'connection-failed',
  ])
})

test('[POPUP-CONTROL-005] popup-side navigateAway keeps no port', async ({ page }) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  await workersReady(popup)
  const next = encodeURIComponent(`${POPUP}/p#c=${id}`)
  await nextDocument(popup, () =>
    page.evaluate(
      (url) =>
        (window as unknown as { __conn: { send(v: unknown): void } }).__conn.send({
          type: 'away',
          url: url.split('#')[0],
          fragment: url.split('#')[1] ?? '',
        }),
      `${POPUP}/external?next=${next}`,
    ),
  )
  await nextDocument(popup, () => popup.getByRole('button', { name: 'Return' }).click())
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await diag(popup)).toEqual(['carrier-message-port'])
})

test("[POPUP-CONNECTION-009] a popup deployed with '*' accepts an unlisted application origin", async ({
  page,
}) => {
  const id = freshId()
  const { popup } = await open(page, { app: APP_B, id, href: `${POPUP}/p-any#c=${id}` })
  await expect(popup.locator('#status')).toHaveText('connected')
  await ping(page, 10)
  await expectPong(page, 10)
  expect(await diag(popup)).toEqual(['carrier-message-port'])
})

test('[POPUP-CONNECTION-010] a reply sent before navigate reaches the popup before it leaves cross-origin', async ({
  page,
}) => {
  const { id, popup } = await open(page)
  await expectPong(page, 0)
  // Application-driven transition: on the popup's message, reply first, then
  // navigate the popup to another site. The reply and the control share one
  // ordered port, so the popup answers the reply before it leaves.
  await page.evaluate(
    ([url]) => {
      const w = window as unknown as {
        __onPong?: (pong: { n: number }) => void
        __conn: { send(v: unknown): void; navigate(u: string, f: URLSearchParams): Promise<void> }
      }
      w.__onPong = (pong) => {
        if (pong.n !== 1) return
        w.__conn.send({ type: 'ping', n: 42 })
        void w.__conn.navigate(url.split('#')[0], new URLSearchParams(url.split('#')[1] ?? ''))
      }
    },
    [`${POPUP_B}/p#c=${id}`],
  )
  await nextDocument(popup, () => ping(page, 1))
  // The popup replied to ping 42 from the first document before it left.
  expect(await expectPong(page, 42)).toMatchObject({ path: '/p' })
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(popup.url()).toContain(POPUP_B)
  expect(await diag(popup)).toEqual(['carrier-message-port'])
})

/** Isolation tests need the keeper installed before their automatic handoff. */
async function prepareKeeper(page: Page, nestedScope: string): Promise<void> {
  await page.goto(`${POPUP}/health`)
  await page.evaluate(async (scope) => {
    await Promise.all(
      ['/', scope].map((scope) => navigator.serviceWorker.register('/sw.js', { scope })),
    )
  }, nestedScope)
  await workersReady(page)
}

test('[POPUP-CONNECTION-011] an isolation-requiring document isolates by DIP or by its COOP isolation fallback, delivering once', async ({
  page,
}) => {
  const id = freshId()
  // Send the instant the handshake completes: the value must reach the
  // isolated document exactly once whichever path the engine takes.
  // Worker startup is a fixture prerequisite, not part of the two-second
  // continuity exchange. Keep both scopes to exercise nested registration lookup.
  await prepareKeeper(page, '/dip')
  const { popup } = await open(page, { id, href: `${POPUP}/dip#c=${id}`, pingOnHandshake: 77 })
  await expect(popup.locator('#status')).toHaveText('connected')
  expect(await popup.evaluate(() => crossOriginIsolated)).toBe(true)
  expect(await expectPong(page, 77)).toMatchObject({ isolated: true })
  await page.waitForTimeout(300)
  expect((await events(page)).filter((e) => (e as Pong).n === 77)).toHaveLength(1)
  const popupDiag = await diag(popup)
  const viaFallback = popup.url().includes('/dip/fallback')
  expect(popupDiag).toEqual(viaFallback ? ['carrier-restored'] : ['carrier-message-port'])
  // The application saw exactly one carrier for the whole transition.
  expect((await diag(page)).filter((c) => c === 'carrier-message-port')).toHaveLength(1)
  await ping(page, 78)
  await expectPong(page, 78)
})

test('[POPUP-CONNECTION-012] an isolation fallback that stays non-isolated fails closed without looping', async ({
  page,
}) => {
  const id = freshId()
  await prepareKeeper(page, '/dip-broken')
  const { popup } = await open(page, { id, href: `${POPUP}/dip-broken#c=${id}` })
  await expect(popup.locator('#status')).toHaveText(/connected|failed/)
  test.skip(
    await popup.evaluate(() => crossOriginIsolated),
    'engine isolates by DIP; no isolation fallback runs',
  )
  await expect(popup.locator('#status')).toHaveText('failed: isolation-unavailable')
  expect(popup.url()).toContain('/dip-broken/fallback')
  expect(await diag(popup)).toEqual([
    'carrier-restored',
    'isolation-unavailable',
    'connection-failed',
  ])
  // The reported departure ends the application's side instead of leaving it waiting.
  await expect.poll(() => events(page)).toContainEqual({ type: 'end', outcome: 'closed' })
})

for (const isolated of [false, true])
  test(`[POPUP-CONNECTION-006] user closure notifies the app${isolated ? ' after opener severance' : ''}`, async ({
    page,
  }) => {
    const { id, popup } = await open(page)
    await expectPong(page, 0)
    if (isolated) {
      await workersReady(popup)
      await nextDocument(popup, () => navigate(page, `${POPUP}/isolated#c=${id}`))
      await expect(popup.locator('#status')).toHaveText('connected')
      expect(
        await page.evaluate(() => (window as unknown as { __handle: Window }).__handle.closed),
      ).toBe(true)
    }
    expect((await events(page)).some((event) => (event as { type: string }).type === 'end')).toBe(
      false,
    )
    await popup.close({ runBeforeUnload: true })
    await expect.poll(() => events(page)).toContainEqual({ type: 'end', outcome: 'closed' })
  })

test('[POPUP-CONNECTION-006] unplanned departure ends the connection without claiming window closure', async ({
  page,
}) => {
  const { popup } = await open(page)
  await expectPong(page, 0)
  await popup.goto(`${POPUP}/external`)
  await expect.poll(() => events(page)).toContainEqual({ type: 'end', outcome: 'closed' })
  expect(popup.isClosed()).toBe(false)
})

for (const blocked of [false, true])
  test(`[POPUP-CONNECTION-006] provider-page closure is detected${blocked ? ' after native-anchor binding' : ''}`, async ({
    page,
  }) => {
    const { popup } = await open(page, { blocked })
    await expectPong(page, 0)
    await nextDocument(popup, () => navigateAway(page, `${POPUP_B}/external`))
    await expect(popup.locator('#status')).toHaveText('external')
    // The non-participating page cannot send a departure notification.
    await popup.close()
    await expect
      .poll(() => events(page))
      .toContainEqual({
        type: 'end',
        outcome: 'failed',
        code: 'popup-unavailable',
      })
  })

test('[POPUP-CONNECTION-006] provider COOP without recovery fails even while the window stays open', async ({
  page,
}) => {
  const { popup } = await open(page)
  await expectPong(page, 0)
  await nextDocument(popup, () => navigateAway(page, `${POPUP_B}/external-isolated`))
  await expect(popup.locator('#status')).toHaveText('external')
  await expect
    .poll(() => events(page))
    .toContainEqual({
      type: 'end',
      outcome: 'failed',
      code: 'popup-unavailable',
    })
  expect(popup.isClosed()).toBe(false)
})

for (const allowedOrigins of [['*'], ['*.lib.id']] as const) {
  for (const native of [false, true]) {
    test(`[POPUP-CONNECTION-009] wildcard admission ${JSON.stringify(allowedOrigins)} binds exact peers${native ? ' with native anchor' : ''}`, async ({
      page,
      context,
      request,
    }) => {
      // Route fixture bytes under real default-port HTTPS browser origins.
      const module = await (await request.get(`${POPUP}/popup.js`)).body()
      const appOrigin = 'https://wallet.preview.lib.id'
      const popupOrigin = 'https://popup.lib.id'
      const id = freshId()
      const allowlist = JSON.stringify(allowedOrigins)
      await context.route(/^https:\/\/(wallet\.preview|popup)\.lib\.id\//, async (route) => {
        const url = new URL(route.request().url())
        if (url.pathname === '/popup.js') {
          await route.fulfill({ contentType: 'text/javascript', body: module })
          return
        }
        const body =
          url.origin === appOrigin
            ? `<a id="launch" href="${popupOrigin}/#c=${id}">Open</a>
            <script type="module">
              import { PopupConnection, PopupWindow } from '/popup.js'
              document.querySelector('a').onclick = (event) => {
                const popup = PopupWindow.fromAnchor(event)
                const connection = PopupConnection.connect(popup, {connectionId:'${id}', allowedPopupOrigins:${allowlist}})
                window.connection = connection
                connection.on({type:'ready',decode:value=>value}, value => { window.peer = connection.peerOrigin; window.received = value.peer })
                void connection.navigate('${popupOrigin}/', new URLSearchParams({c:'${id}'}))
              }
            </script>`
            : `<script type="module">
              import { PopupConnection, PopupWindow } from '/popup.js'
              const connection = PopupConnection.accept(PopupWindow.current(), {connectionId:'${id}', allowedApplicationOrigins:${allowlist}})
              await connection.ready
              connection.send({type:'ready',peer:connection.peerOrigin})
            </script>`
        await route.fulfill({ contentType: 'text/html', body })
      })
      await page.goto(appOrigin)
      if (native)
        await page.evaluate(() => {
          window.open = () => null
        })
      const opened = context.waitForEvent('page')
      await page.click('#launch')
      const popup = await opened
      await expect
        .poll(() =>
          page.evaluate(() => {
            const state = window as unknown as { peer?: string; received?: string }
            return [state.peer, state.received]
          }),
        )
        .toEqual([popupOrigin, appOrigin])
      await page.evaluate(() =>
        (window as unknown as { connection: { close(): Promise<void> } }).connection.close(),
      )
      await expect.poll(() => popup.isClosed()).toBe(true)
    })
  }
}
