import { expect, type Page, test } from '@playwright/test'

const URL = 'http://localhost:4591/'

async function openHarness(page: Page): Promise<void> {
  await page.goto(URL)
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
}

test.describe('ACID crash & tab-close atomicity (Chromium)', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'CDP WebAuthn/crash tests require Chromium',
  )

  test('closing a tab mid-protect leaves either the intact unprotected vault or the intact protected vault, never a mix', async ({
    context,
  }) => {
    const setupPage = await context.newPage()
    await openHarness(setupPage)

    const cdp = await context.newCDPSession(setupPage)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: true,
      },
    })

    const dbName = `e2e-crash-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Populate vault with 8 sealed keys across all sealed key types
    await setupPage.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Vault.open({ name })
      const scope = v.scope('crash-scope')
      for (let i = 0; i < 3; i++) {
        await scope.generate('ed25519', { label: `ed-${i}` })
        await scope.generate('secp256k1', { label: `secp-${i}` })
      }
      await scope.generate('ml-dsa-65', { label: 'pq-0' })
      await scope.generate('ml-dsa-65', { label: 'pq-1' })
      v.close()
    }, dbName)

    // Launch protect() in a sacrificial tab and abruptly close it mid-flight
    const victimPage = await context.newPage()
    await openHarness(victimPage)
    await victimPage.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Vault.open({ name })
      ;(window as unknown as { __victim: typeof v }).__victim = v
      ;(window as unknown as { __gestureAction: () => Promise<void> }).__gestureAction = () =>
        v.protect()
    }, dbName)

    // Fire click without awaiting completion and close the tab abruptly after 15ms
    void victimPage.click('#gesture-btn').catch(() => {})
    await new Promise((r) => setTimeout(r, 15))
    await victimPage.close()

    // Inspect the vault from a fresh surviving tab: must be 100% consistent (no partial re-seal!)
    const observerPage = await context.newPage()
    await openHarness(observerPage)
    const outcome = await observerPage.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Vault.open({ name })
      const state = await v.state()
      const scope = v.scope('crash-scope')
      const keys = await scope.list()
      if (state === 'locked') {
        ;(window as unknown as { __obs: typeof v }).__obs = v
        ;(window as unknown as { __gestureAction: () => Promise<void> }).__gestureAction = () =>
          v.unlock()
        return { state, count: keys.length, needsUnlock: true }
      }
      const msg = new TextEncoder().encode('surviving')
      for (const k of keys) {
        await scope.sign(k, msg)
      }
      await v.wipe()
      v.close()
      return { state, count: keys.length, needsUnlock: false }
    }, dbName)

    expect(outcome.count).toBe(8)
    expect(['unprotected', 'locked']).toContain(outcome.state)

    if (outcome.needsUnlock) {
      await observerPage.click('#gesture-btn')
      await observerPage.evaluate(
        () => (window as unknown as { __gestureResult: Promise<void> }).__gestureResult,
      )
      const signedCount = await observerPage.evaluate(async () => {
        const v = (window as unknown as { __obs: import('../src/index.js').Vault }).__obs
        const scope = v.scope('crash-scope')
        const keys = await scope.list()
        const msg = new TextEncoder().encode('surviving-protected')
        for (const k of keys) {
          await scope.sign(k, msg)
        }
        await v.wipe()
        v.close()
        return keys.length
      })
      expect(signedCount).toBe(8)
    }

    await setupPage.close()
    await observerPage.close()
  })
})
