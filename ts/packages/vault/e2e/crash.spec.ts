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

  test('closing a tab right inside protect() readwrite commit leaves either the intact unprotected lock or the intact protected lock, never a mix', async ({
    context,
  }) => {
    const dbName = `e2e-crash-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Populate lock with 8 sealed keys across all sealed key types
    const setupPage = await context.newPage()
    await openHarness(setupPage)
    await setupPage.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const vault = new Vault(v, 'crash-vault')
      for (let i = 0; i < 3; i++) {
        await vault.generate('ed25519', { label: `ed-${i}` })
        await vault.generate('secp256k1', { label: `secp-${i}` })
      }
      await vault.generate('ml-dsa-65', { label: 'pq-0' })
      await vault.generate('ml-dsa-65', { label: 'pq-1' })
      v.close()
    }, dbName)
    await setupPage.close()

    // Launch protect() in victimPage WITH a CDP virtual authenticator so protect() completes
    // credential creation, re-sealing, and enters the single readwrite commit transaction.
    // Abruptly navigating/reloading victimPage mid-commit terminates the document context while
    // keeping Chromium's virtual authenticator (and its PRF secret) alive on the target so the
    // surviving post-reload context can unlock and verify every key in EITHER outcome.
    const victimPage = await context.newPage()
    await openHarness(victimPage)
    const cdp = await context.newCDPSession(victimPage)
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

    let commitStarted!: () => void
    const commitPromise = new Promise<void>((resolve) => {
      commitStarted = resolve
    })
    await victimPage.exposeFunction('__onMidCommit', () => {
      commitStarted()
    })

    await victimPage.evaluate(async (name) => {
      const { Lock } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Lock.open({ name })
      const origPut = IDBObjectStore.prototype.put
      let putCount = 0
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
      ) {
        const req = origPut.apply(this, args)
        if (this.name === 'keys') {
          putCount += 1
          if (putCount === 4) {
            void (window as unknown as { __onMidCommit: () => Promise<void> }).__onMidCommit()
          }
        }
        return req
      }
      ;(window as unknown as { __victim: typeof v }).__victim = v
      ;(window as unknown as { __gestureAction: () => Promise<unknown> }).__gestureAction = () =>
        v.protect()
    }, dbName)

    void victimPage.click('#gesture-btn').catch(() => {})
    await commitPromise
    // Abruptly reload the page mid-commit, destroying the JS/IDB execution context.
    await victimPage.reload()
    await victimPage.waitForFunction(
      () => (window as unknown as { __ready?: boolean }).__ready === true,
    )

    // Inspect the lock from the fresh post-reload context: must be 100% consistent — whether
    // unprotected or locked/protected, ALL 8 keys must open and sign cleanly (never a half-migrated mix).
    const outcome = await victimPage.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const state = await v.state()
      const vault = new Vault(v, 'crash-vault')
      const keys = (await vault.list()).keys
      await (state === 'locked' ? v.unlock() : v.protect())
      const msg = new TextEncoder().encode('surviving')
      for (const k of keys) {
        await vault.sign(k, msg)
      }
      await v.wipe()
      v.close()
      return { state, count: keys.length }
    }, dbName)

    expect(outcome.count).toBe(8)
    expect(['unprotected', 'locked']).toContain(outcome.state)
    await victimPage.close()
  })
})
