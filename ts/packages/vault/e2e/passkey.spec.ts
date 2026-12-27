import { type CDPSession, expect, type Page, test } from '@playwright/test'

const URL = 'http://localhost:4591/'

async function openHarness(page: Page): Promise<void> {
  await page.goto(URL)
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
}

async function clickWithGesture<T>(page: Page): Promise<T> {
  await page.click('#gesture-btn')
  return page.evaluate(() => (window as unknown as { __gestureResult: Promise<T> }).__gestureResult)
}

async function addVirtualAuthenticator(
  page: Page,
  options: {
    hasPrf?: boolean
    isUserVerified?: boolean
    transport?: 'internal' | 'usb'
    cdp?: CDPSession
  } = {},
) {
  const cdp = options.cdp ?? (await page.context().newCDPSession(page))
  if (!options.cdp) await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: options.transport ?? 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: options.isUserVerified ?? true,
      automaticPresenceSimulation: true,
      hasPrf: options.hasPrf ?? true,
    },
  })
  return { cdp, authenticatorId }
}

test.describe('Passkey keys and PRF protection (Chromium virtual authenticator)', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'CDP WebAuthn requires Chromium')

  test('supports multiple passkey keys per vault, independent ES256 verification, and UV enforcement', async ({
    page,
  }) => {
    await openHarness(page)
    const { cdp, authenticatorId } = await addVirtualAuthenticator(page)
    const dbName = `e2e-multi-pk-${Date.now()}-${Math.random().toString(36).slice(2)}`

    await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const w = window as unknown as Record<string, unknown>
      w.__v = v
      w.__wallet = new Vault(v, 'https://wallet.example')
    }, dbName)

    // Create two distinct passkeys in the same vault (random user handles never overwrite each other)
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const vault = w.__wallet as import('../src/index.js').Vault
      w.__gestureAction = () =>
        vault.generate('passkey', { label: 'Laptop' }).then((k) => {
          w.__pk1 = k
          return { id: k.id, pkLen: k.publicKey.byteLength }
        })
    })
    const pk1 = await clickWithGesture<{ id: string; pkLen: number }>(page)
    expect(pk1.pkLen).toBe(91)

    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const vault = w.__wallet as import('../src/index.js').Vault
      w.__gestureAction = () =>
        vault.generate('passkey', { label: 'Hardware Key' }).then((k) => {
          w.__pk2 = k
          return k.id
        })
    })
    const pk2Id = await clickWithGesture<string>(page)
    expect(pk2Id).not.toBe(pk1.id)

    // Sign with pk2 and verify independently with @noble/curves P-256
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const vault = w.__wallet as import('../src/index.js').Vault
      const pk2 = w.__pk2 as import('../src/index.js').KeyInfo<'passkey'>
      const verify = w.__verify as typeof import('./verify-entry.js')
      w.__gestureAction = async () => {
        const assertion = await vault.sign(pk2, new TextEncoder().encode('real webauthn assertion'))
        const clientDataHash = verify.sha256(assertion.clientDataJSON)
        const signed = new Uint8Array(assertion.authenticatorData.length + clientDataHash.length)
        signed.set(assertion.authenticatorData)
        signed.set(clientDataHash, assertion.authenticatorData.length)
        return verify.p256.verify(assertion.signature, signed, pk2.publicKey.subarray(26), {
          prehash: true,
          lowS: false,
          format: 'der',
        })
      }
    })
    expect(await clickWithGesture<boolean>(page)).toBe(true)

    // Failed user verification rejects cleanly with `cancelled`
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false })
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const vault = w.__wallet as import('../src/index.js').Vault
      const pk1Key = w.__pk1 as import('../src/index.js').KeyInfo<'passkey'>
      w.__gestureAction = async () => {
        try {
          await vault.sign(pk1Key, new TextEncoder().encode('no uv'))
          return 'ok'
        } catch (err) {
          return (err as { code?: string }).code ?? 'other'
        }
      }
    })
    expect(await clickWithGesture<string>(page)).toBe('cancelled')

    await page.evaluate(async () => {
      const v = (window as unknown as { __v: import('../src/index.js').Lock }).__v
      await v.wipe()
      v.close()
    })
  })

  test('adopts an existing passkey on a fresh device via two-assertion public-key recovery', async ({
    page,
  }) => {
    await openHarness(page)
    await addVirtualAuthenticator(page)
    const db1 = `e2e-fresh-1-${Date.now()}`
    const db2 = `e2e-fresh-2-${Date.now()}`

    // Create passkey on Device 1
    await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const w = window as unknown as Record<string, unknown>
      w.__v1 = v
      w.__gestureAction = async () => {
        const k = await new Vault(v, 'https://wallet.example').generate('passkey', {
          label: 'Roaming',
        })
        w.__orig = k
        await v.wipe()
        v.close()
        return k.id
      }
    }, db1)
    const origId = await clickWithGesture<string>(page)

    // Open fresh empty Device 2 and adopt the passkey via vault.add('passkey')
    await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const w = window as unknown as Record<string, unknown>
      const orig = w.__orig as import('../src/index.js').KeyInfo<'passkey'>
      w.__v2 = v
      w.__gestureAction = async () => {
        const vault = new Vault(v, 'https://wallet.example')
        const adopted = await vault.add('passkey', { label: 'Recovered' })
        const sameId = adopted.id === orig.id
        const samePk =
          adopted.publicKey.length === orig.publicKey.length &&
          adopted.publicKey.every((b, i) => b === orig.publicKey[i])
        const assertion = await vault.sign(adopted, new TextEncoder().encode('post-adopt'))
        await v.wipe()
        v.close()
        return { sameId, samePk, sigLen: assertion.signature.byteLength }
      }
    }, db2)

    const adopted = await clickWithGesture<{ sameId: boolean; samePk: boolean; sigLen: number }>(
      page,
    )
    expect(origId).toHaveLength(43)
    expect(adopted.sameId).toBe(true)
    expect(adopted.samePk).toBe(true)
    expect(adopted.sigLen).toBeGreaterThan(60)
  })

  test('upgrades a populated lock to PQ passkey protection, allows lock-free keygen, isolates unlock per tab, and detects swapped header public key', async ({
    context,
  }) => {
    const page1 = await context.newPage()
    await openHarness(page1)
    await addVirtualAuthenticator(page1, { hasPrf: true })
    const dbName = `e2e-protect-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Populate lock with all three sealed key types + one passkey key
    await page1.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const vault = new Vault(v, 'https://wallet.example')
      await vault.generate('ed25519', { label: 'Ed' })
      await vault.generate('secp256k1', { label: 'Secp' })
      await vault.generate('ml-dsa-65', { label: 'PQ' })
      const w = window as unknown as Record<string, unknown>
      w.__v1 = v
      w.__gestureAction = async () => {
        await vault.generate('passkey', { label: 'Signer' })
      }
    }, dbName)
    await clickWithGesture<void>(page1)

    // Enable passkey PRF protection from a user gesture
    await page1.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const v = w.__v1 as import('../src/index.js').Lock
      w.__gestureAction = async () => {
        await v.protect()
        return v.state()
      }
    })
    expect(await clickWithGesture<string>(page1)).toBe('unlocked')

    // Tab 2 opens locked, generates a new PQ key with ZERO prompts, fails sealed sign with `locked`
    const page2 = await context.newPage()
    await openHarness(page2)
    const tab2Locked = await page2.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const stateBefore = await v.state()
      const vault = new Vault(v, 'https://wallet.example')
      const added = await vault.generate('ml-dsa-65', { label: 'Added While Locked' })
      let lockedCode = 'ok'
      try {
        await vault.sign(added, new TextEncoder().encode('locked'))
      } catch (err) {
        lockedCode = (err as { code?: string }).code ?? 'other'
      }
      const count = (await vault.list()).keys.length
      v.close()
      return { stateBefore, lockedCode, count }
    }, dbName)
    expect(tab2Locked).toEqual({ stateBefore: 'locked', lockedCode: 'locked', count: 5 })
    await page2.close()

    // A separate Lock context on page1 (sharing the page's virtual authenticator) opens locked,
    // unlocks in 1 click, signs all 4 sealed keys (including the one generated while locked in Tab 2),
    // and locks without affecting v1!
    await page1.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const vOther = await Lock.open({ name })
      const w = window as unknown as Record<string, unknown>
      w.__vOther = vOther
      w.__gestureAction = async () => {
        const stateBefore = await vOther.state()
        await vOther.unlock()
        const stateAfter = await vOther.state()
        const vault = new Vault(vOther, 'https://wallet.example')
        const { keys } = await vault.list()
        const msg = new TextEncoder().encode('post-unlock')
        let sealedSigned = 0
        for (const k of keys) {
          if (k.type !== 'passkey') {
            await vault.sign(k, msg)
            sealedSigned += 1
          }
        }
        vOther.lock()
        const stateRelocked = await vOther.state()
        vOther.close()
        return { stateBefore, stateAfter, sealedSigned, stateRelocked }
      }
    }, dbName)
    expect(
      await clickWithGesture<{
        stateBefore: string
        stateAfter: string
        sealedSigned: number
        stateRelocked: string
      }>(page1),
    ).toEqual({
      stateBefore: 'locked',
      stateAfter: 'unlocked',
      sealedSigned: 4,
      stateRelocked: 'locked',
    })

    // Swapped header.wrappingPublicKey caught immediately by unlocked v1 before sealing a new key
    const swapCaught = await page1.evaluate(async (name) => {
      const v = (window as unknown as { __v1: import('../src/index.js').Lock }).__v1
      const verify = (window as unknown as { __verify: typeof import('./verify-entry.js') })
        .__verify
      const swappedMlKem = verify.ml_kem768.keygen().publicKey
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction('meta', 'readwrite')
          const store = tx.objectStore('meta')
          const getReq = store.get('header')
          getReq.onsuccess = () => {
            const hdr = getReq.result
            hdr.wrappingPublicKey.mlKem768 = swappedMlKem
            store.put(hdr, 'header')
          }
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => reject(tx.error)
        }
        req.onerror = () => reject(req.error)
      })
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      let code = 'ok'
      try {
        await new Vault(v, 'https://wallet.example').generate('secp256k1')
      } catch (err) {
        code = (err as { code?: string }).code ?? 'other'
      }
      // The object stays bound to the lock it opened; a new one can wipe what is there now
      const wipeCode = await v.wipe().then(
        () => 'ok',
        (err: { code?: string }) => err.code ?? 'other',
      )
      v.close()
      const reopened = await Lock.open({ name })
      await reopened.wipe()
      const state = await reopened.state()
      reopened.close()
      return { code, wipeCode, state }
    }, dbName)
    expect(swapCaught).toEqual({ code: 'replaced', wipeCode: 'replaced', state: 'empty' })
  })

  test('unlocks one lock with a device passkey, a password, or a security key', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-methods-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const devicePasskey = () =>
      page.evaluate(() =>
        (
          window as unknown as { __vault: typeof import('../src/index.js') }
        ).__vault.Lock.hasDevicePasskey(),
      )
    const run = async <T>(
      action: (v: import('../src/index.js').Lock) => Promise<T>,
    ): Promise<T> => {
      await page.evaluate(`window.__gestureAction = () => (${String(action)})(window.__v)`)
      return clickWithGesture<T>(page)
    }
    const { cdp, authenticatorId: securityKey } = await addVirtualAuthenticator(page, {
      transport: 'usb',
    })
    // Nobody touches the security key while the device answers.
    const touch = (enabled: boolean) =>
      cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId: securityKey, enabled })
    await touch(false)
    expect(await devicePasskey()).toBe(false)
    const { authenticatorId: device } = await addVirtualAuthenticator(page, { cdp })
    expect(await devicePasskey()).toBe(true)
    const stored = async (authenticatorId: string) =>
      (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length

    await page.evaluate(async (name) => {
      const { Lock } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      ;(window as unknown as Record<string, unknown>).__v = await Lock.open({ name })
    }, dbName)
    await run((v) => v.protect())
    expect([await stored(device), await stored(securityKey)]).toEqual([1, 0])
    await run((v) =>
      v.addUnlockMethod({ type: 'passkey' }, { type: 'password', password: 'correct horse' }),
    )
    await touch(true)
    await run((v) =>
      v.addUnlockMethod(
        { type: 'password', password: 'correct horse' },
        { type: 'passkey', external: true },
      ),
    )
    expect([await stored(device), await stored(securityKey)]).toEqual([1, 1])

    // Without this device's passkeys, the security key answers
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: device })
    const states = await run(async (v) => {
      v.lock()
      await v.unlock()
      const withKey = await v.state()
      const [first] = await v.unlockMethods()
      await v.removeUnlockMethod(first!.id)
      v.lock()
      await v.unlock({ type: 'password', password: 'correct horse' })
      const withPassword = await v.state()
      return { withKey, withPassword, left: (await v.unlockMethods()).map(({ type }) => type) }
    })
    expect(states).toEqual({
      withKey: 'unlocked',
      withPassword: 'unlocked',
      left: ['password', 'passkey'],
    })
    await page.evaluate(() =>
      (window as unknown as { __v: import('../src/index.js').Lock }).__v.close(),
    )
  })

  test('signs and unlocks with one passkey, also on another origin of its relying party', async ({
    page,
  }) => {
    // Two origins, each with a database of its own, stand for two devices
    const rpId = 'wallet.localhost'
    const { cdp, authenticatorId } = await addVirtualAuthenticator(page)
    const open = async (host: string) => {
      await page.goto(`http://${host}:4591/`)
      await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready)
      await page.evaluate(async (id) => {
        const w = window as unknown as Record<string, unknown>
        const { Lock } = w.__vault as typeof import('../src/index.js')
        w.__v = await Lock.open({ requireProtection: true, rpId: id })
        w.__prompts = 0
        for (const method of ['create', 'get'] as const) {
          const ask = navigator.credentials[method].bind(navigator.credentials)
          navigator.credentials[method] = (options?: object) => {
            w.__prompts = (w.__prompts as number) + 1
            return ask(options)
          }
        }
      }, rpId)
    }
    const prompts = () =>
      page.evaluate(() => (window as unknown as { __prompts: number }).__prompts)
    const run = async <T>(
      action: (
        v: import('../src/index.js').Lock,
        Vault: typeof import('../src/index.js').Vault,
      ) => Promise<T>,
    ): Promise<T> => {
      await page.evaluate(
        `window.__gestureAction = () => (${String(action)})(window.__v, window.__vault.Vault)`,
      )
      return clickWithGesture<T>(page)
    }
    /** Whether the only key in the lock signs, as a contract would verify it, and what it is. */
    const signs = () =>
      run(async (v, Vault) => {
        const verify = (window as unknown as { __verify: typeof import('./verify-entry.js') })
          .__verify
        const vault = new Vault(v, 'passkeys')
        const [key] = (await vault.list()).keys
        if (key?.type !== 'passkey') throw new Error('No passkey is stored')
        const digest = verify.sha256(new Uint8Array([1, 2, 3]))
        const assertion = await vault.sign(key, digest, { prehashed: true })
        const clientDataHash = verify.sha256(assertion.clientDataJSON)
        const signed = new Uint8Array([...assertion.authenticatorData, ...clientDataHash])
        const valid = verify.p256.verify(assertion.signature, signed, key.publicKey.subarray(26), {
          prehash: true,
          lowS: false,
          format: 'der',
        })
        const appData = [...(key.appData ?? [])]
        return { valid, id: key.id, publicKey: [...key.publicKey], appData }
      })

    await open('a.wallet.localhost')
    await run((v, Vault) =>
      new Vault(v, 'passkeys').generate('passkey', {
        label: '@alice',
        appData: new Uint8Array(40).fill(7),
      }),
    )
    const original = await signs()
    expect(original).toMatchObject({ valid: true, appData: Array(40).fill(7) })
    await run(async (v, Vault) => {
      const [use] = (await new Vault(v, 'passkeys').list()).keys
      if (use?.type !== 'passkey') throw new Error('No passkey is stored')
      await v.protect({ type: 'passkey', use })
      v.lock()
      await v.unlock()
    })

    // One prompt to protect the new device, and one to add the key
    await open('b.wallet.localhost')
    await run((v) => v.protect({ type: 'passkey', use: 'existing' }))
    await run((v, Vault) => new Vault(v, 'passkeys').add('passkey'))
    expect(await prompts()).toBe(2)
    expect(await signs()).toEqual(original)
    const states = await run(async (v, Vault) => {
      const key = await new Vault(v, 'device').generate('ed25519')
      v.lock()
      const locked = await v.state()
      const vault = new Vault(v, 'passkeys')
      const [passkey] = (await vault.list()).keys
      if (passkey?.type !== 'passkey') throw new Error('No passkey is stored')
      await vault.sign(passkey, new Uint8Array([1]), { unlock: v }) // Unlocks with the same prompt
      const { bytes } = await new Vault(v, 'device').sign(key, new Uint8Array([1]))
      const methods = (await v.unlockMethods()).length
      await v.wipe()
      return { locked, bytes: bytes.length, methods }
    })
    expect(states).toEqual({ locked: 'locked', bytes: 64, methods: 1 })

    // The passkey is still there for whoever else accepts it
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
    expect(credentials.map((credential) => credential.rpId)).toEqual([rpId])

    // A new account takes one prompt to protect the lock and create its passkey
    await cdp.send('WebAuthn.clearCredentials', { authenticatorId })
    await open('b.wallet.localhost')
    await run(async (v, Vault) => {
      await v.protect({ type: 'passkey', label: '@bob', appData: new Uint8Array([8]) })
      await new Vault(v, 'passkeys').add('passkey', { unlock: v })
    })
    expect(await prompts()).toBe(1)
    expect(await signs()).toMatchObject({ valid: true, appData: [8] })
    await run((v) => v.wipe())

    // A passkey that a lock created becomes a key later, with the prompt that unlocks
    await cdp.send('WebAuthn.clearCredentials', { authenticatorId })
    await run((v) => v.protect())
    await open('b.wallet.localhost')
    const state = await run(async (v, Vault) => {
      await new Vault(v, 'passkeys').add('passkey', { unlock: v })
      return v.state()
    })
    expect(state).toBe('unlocked')
    expect(await prompts()).toBe(1)
    expect(await signs()).toMatchObject({ valid: true, appData: [] })
  })

  test('falls back to a password on an authenticator without PRF, which leaves the lock unchanged', async ({
    page,
  }) => {
    await openHarness(page)
    await addVirtualAuthenticator(page, { hasPrf: false })
    const dbName = `e2e-noprf-${Date.now()}-${Math.random().toString(36).slice(2)}`

    await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const v = await Lock.open({ name })
      const vault = new Vault(v, 'app')
      const key = await vault.generate('ed25519', { label: 'Keep Me' })
      const w = window as unknown as Record<string, unknown>
      w.__gestureAction = async () => {
        let code = 'ok'
        try {
          await v.protect()
        } catch (err) {
          code = (err as { code?: string }).code ?? 'other'
        }
        const stateAfter = await v.state()
        await v.protect({ type: 'password', password: 'correct horse' })
        const sig = await vault.sign(key, new TextEncoder().encode('still works'))
        await v.wipe()
        v.close()
        return { code, stateAfter, sigLen: sig.bytes.byteLength }
      }
    }, dbName)

    expect(
      await clickWithGesture<{ code: string; stateAfter: string; sigLen: number }>(page),
    ).toEqual({
      code: 'unsupported',
      stateAfter: 'unprotected',
      sigLen: 64,
    })
  })
})
