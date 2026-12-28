import { expect, type Page, test } from '@playwright/test'

const URL = 'http://localhost:4591/'

async function openHarness(page: Page): Promise<void> {
  await page.goto(URL)
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
}

test.describe('Cross-engine Lock E2E (Chromium, Firefox, WebKit)', () => {
  test('generates, lists, signs, and independently verifies ed25519, secp256k1 (SHA-256 + EVM keccak256 ecrecover), and ml-dsa-65', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-keys-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const result = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const verify = (window as unknown as { __verify: typeof import('./verify-entry.js') })
        .__verify

      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'https://app.example')

      const edKey = await vault.generate('ed25519', { label: 'Ed25519' })
      const secpKey = await vault.generate('secp256k1', { label: 'EVM Session' })
      const pqKey = await vault.generate('ml-dsa-65', { label: 'PQ Root' })
      const state = await lock.state()
      await lock.protect({ type: 'password', password: 'correct horse' })

      const msg = new TextEncoder().encode('cross-browser libid lock test')

      // 1. Ed25519 verified both via native WebCrypto AND @noble/curves strict RFC 8032
      const edSig = await vault.sign(edKey, msg)
      const edWebKey = await crypto.subtle.importKey('raw', edKey.publicKey, 'Ed25519', false, [
        'verify',
      ])
      const edWebOk = await crypto.subtle.verify('Ed25519', edWebKey, edSig.bytes, msg)
      const edNobleOk = verify.ed25519.verify(edSig.bytes, msg, edKey.publicKey, { zip215: false })

      // 2. secp256k1 default SHA-256 AND prehashed Ethereum keccak256 + ecrecover
      const secpDefaultSig = await vault.sign(secpKey, msg)
      const secpDefaultOk = verify.secp256k1.verify(secpDefaultSig.bytes, msg, secpKey.publicKey, {
        prehash: true,
        lowS: true,
        format: 'compact',
      })

      const keccakDigest = verify.keccak_256(msg)
      const secpEthSig = await vault.sign(secpKey, keccakDigest, { prehashed: true })
      const secpEthOk = verify.secp256k1.verify(secpEthSig.bytes, keccakDigest, secpKey.publicKey, {
        prehash: false,
        lowS: true,
        format: 'compact',
      })
      const recoveredCompressed = verify.secp256k1.Signature.fromBytes(secpEthSig.bytes, 'compact')
        .addRecoveryBit(secpEthSig.recovery)
        .recoverPublicKey(keccakDigest)
        .toBytes(true)
      const secpRecoverOk =
        recoveredCompressed.length === secpKey.publicKey.length &&
        recoveredCompressed.every((b, i) => b === secpKey.publicKey[i])

      // 3. Post-quantum ML-DSA-65 (with and without FIPS 204 context)
      const pqSig = await vault.sign(pqKey, msg)
      const pqOk = verify.ml_dsa65.verify(pqSig.bytes, msg, pqKey.publicKey)
      const ctx = new TextEncoder().encode('libid.e2e')
      const pqCtxSig = await vault.sign(pqKey, msg, { context: ctx })
      const pqCtxOk =
        verify.ml_dsa65.verify(pqCtxSig.bytes, msg, pqKey.publicKey, { context: ctx }) &&
        !verify.ml_dsa65.verify(pqCtxSig.bytes, msg, pqKey.publicKey)

      const listedCount = (await vault.list()).keys.length

      await lock.wipe()
      const wipedState = await lock.state()
      lock.close()

      return {
        edWebOk,
        edNobleOk,
        secpDefaultOk,
        secpEthOk,
        secpRecoverOk,
        pqOk,
        pqCtxOk,
        state,
        listedCount,
        wipedState,
      }
    }, dbName)

    expect(result).toEqual({
      edWebOk: true,
      edNobleOk: true,
      secpDefaultOk: true,
      secpEthOk: true,
      secpRecoverOk: true,
      pqOk: true,
      pqCtxOk: true,
      state: 'unprotected',
      listedCount: 3,
      wipedState: 'empty',
    })
  })

  test('fails closed on real IndexedDB tampering (ciphertext, AAD label, deleted header, extractable CryptoKey)', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-corrupt-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const codes = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const key = await vault.generate('ml-dsa-65', { label: 'Original' })
      // Every record is opened to be re-sealed
      const protect = () => lock.protect({ type: 'password', password: 'x' })

      const withStore = <T>(
        storeName: 'meta' | 'keys',
        mode: IDBTransactionMode,
        fn: (store: IDBObjectStore) => IDBRequest<T> | undefined,
      ) =>
        new Promise<T>((resolve, reject) => {
          const req = indexedDB.open(name)
          req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction(storeName, mode)
            let out: T | undefined
            const r = fn(tx.objectStore(storeName))
            if (r) r.onsuccess = () => (out = r.result)
            tx.oncomplete = () => {
              db.close()
              resolve(out as T)
            }
            tx.onerror = () => {
              db.close()
              reject(tx.error)
            }
          }
          req.onerror = () => reject(req.error)
        })

      const catchCode = async (p: Promise<unknown>): Promise<string> => {
        try {
          await p
          return 'ok'
        } catch (err) {
          return (err as { code?: string }).code ?? 'other'
        }
      }

      const rawKey = await withStore<Record<string, unknown>>('keys', 'readonly', (s) =>
        s.get(['app', key.id]),
      )
      const rawHeader = await withStore<Record<string, unknown>>('meta', 'readonly', (s) =>
        s.get('header'),
      )

      // 1. Flip a byte of the sealed private key
      const badCt = structuredClone(rawKey) as { sealed: { ciphertext: Uint8Array } }
      badCt.sealed.ciphertext[10] = (badCt.sealed.ciphertext[10] ?? 0) ^ 0x55
      await withStore('keys', 'readwrite', (s) => void s.put(badCt))
      const ciphertextTamper = await catchCode(protect())

      // 2. Spoof label (AAD mismatch)
      await withStore('keys', 'readwrite', (s) => void s.put({ ...rawKey, label: 'Evil' }))
      const labelTamper = await catchCode(protect())
      await withStore('keys', 'readwrite', (s) => void s.put(rawKey))

      // 3. Replace the browser-held header key with an EXTRACTABLE CryptoKey -> rejected!
      const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
        'encrypt',
        'decrypt',
        'wrapKey',
        'unwrapKey',
      ])
      await withStore(
        'meta',
        'readwrite',
        (s) => void s.put({ ...rawHeader, key: extractable }, 'header'),
      )
      const extractableRejected = await catchCode(lock.state())

      // 4. Delete header while key exists -> corrupted; wipe recovers!
      await withStore('meta', 'readwrite', (s) => void s.delete('header'))
      const headerlessState = await catchCode(lock.state())
      await lock.wipe()
      const recoveredState = await lock.state()
      lock.close()

      return { ciphertextTamper, labelTamper, extractableRejected, headerlessState, recoveredState }
    }, dbName)

    expect(codes).toEqual({
      ciphertextTamper: 'corrupted',
      labelTamper: 'corrupted',
      extractableRejected: 'corrupted',
      headerlessState: 'corrupted',
      recoveredState: 'empty',
    })
  })

  // The virtual authenticator of passkey.spec.ts exists in Chromium only. This runs the engine's own
  // WebCrypto and IndexedDB on everything behind the passkey, whose answers are made up.
  test('protects, re-seals, and unlocks with hybrid P-256 + ML-KEM-768 sealing', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-hybrid-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const result = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const { ed25519, ml_dsa65, secp256k1 } = (
        window as unknown as { __verify: typeof import('./verify-entry.js') }
      ).__verify

      const rpIdHash = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(location.hostname)),
      )
      const authenticatorData = new Uint8Array([...rpIdHash, 0x05, 0, 0, 0, 0]).buffer
      const globals = window as unknown as Record<string, { prototype: object } | undefined>
      const make = (type: string, fields: Record<string, unknown>) => {
        globals[type] ??= class {}
        const object = Object.create(globals[type].prototype) as object
        for (const [key, value] of Object.entries(fields)) {
          Object.defineProperty(object, key, { value })
        }
        return object
      }
      const answer = async (type: string) =>
        make('PublicKeyCredential', {
          rawId: new Uint8Array(16).fill(1).buffer,
          response: make(type, {
            authenticatorData,
            getAuthenticatorData: () => authenticatorData,
            userHandle: null,
            clientDataJSON: new ArrayBuffer(0),
            signature: new ArrayBuffer(0),
          }),
          getClientExtensionResults: () => ({
            prf: { enabled: true, results: { first: new Uint8Array(32).fill(7).buffer } },
          }),
        })
      Object.defineProperty(navigator, 'credentials', {
        value: {
          create: () => answer('AuthenticatorAttestationResponse'),
          get: () => answer('AuthenticatorAssertionResponse'),
        },
      })

      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const msg = new TextEncoder().encode('hybrid')
      const before = {
        ed: await vault.generate('ed25519'),
        secp: await vault.generate('secp256k1'),
        pq: await vault.generate('ml-dsa-65'),
      }
      await lock.protect()
      lock.close()

      const reopened = await Lock.open({ name, requireProtection: true })
      const again = new Vault(reopened, 'app')
      const sealedWhileLocked = await again.generate('ed25519')
      const locked = await again.sign(before.ed, msg).then(
        () => 'signed',
        (error: { code?: string }) => error.code,
      )
      await reopened.unlock()

      const ed = async (key: typeof before.ed) =>
        ed25519.verify((await again.sign(key, msg)).bytes, msg, key.publicKey, { zip215: false })
      const verified = [
        await ed(before.ed),
        await ed(sealedWhileLocked),
        secp256k1.verify((await again.sign(before.secp, msg)).bytes, msg, before.secp.publicKey),
        ml_dsa65.verify((await again.sign(before.pq, msg)).bytes, msg, before.pq.publicKey),
      ]

      const kemSizes = await new Promise<number[]>((resolve, reject) => {
        const opening = indexedDB.open(name)
        opening.onerror = () => reject(opening.error)
        opening.onsuccess = () => {
          const all = opening.result.transaction('keys').objectStore('keys').getAll()
          all.onsuccess = () => {
            opening.result.close()
            resolve(all.result.map((record) => record.sealed.kem?.kemCiphertext.byteLength))
          }
        }
      })
      reopened.close()
      return { locked, verified, kemSizes }
    }, dbName)

    expect(result).toEqual({
      locked: 'locked',
      verified: [true, true, true, true],
      kemSizes: [1088, 1088, 1088, 1088],
    })
  })

  test('protects with a password, and unlocks with it after a reload', async ({ page }) => {
    await openHarness(page)
    const dbName = `e2e-password-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const before = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const key = await vault.generate('ed25519')
      const refused = await vault.sign(key, new Uint8Array([1])).then(
        () => 'signed',
        (error: { code?: string }) => error.code,
      )
      // The page keeps drawing while the password is stretched
      let frames = 0
      const frame = () => {
        frames += 1
        drawing = requestAnimationFrame(frame)
      }
      let drawing = requestAnimationFrame(frame)
      await lock.protect({ type: 'password', password: 'caf\u00e9' })
      cancelAnimationFrame(drawing)
      await vault.sign(key, new Uint8Array([1]))
      return { refused, drew: frames > 1 }
    }, dbName)
    expect(before).toEqual({ refused: 'unprotected', drew: true })

    await page.reload()
    await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
    const after = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const code = (work: Promise<unknown>) =>
        work.then(
          () => 'ok',
          (error: { code?: string }) => error.code,
        )
      const { keys } = await vault.list()
      const state = await lock.state()
      const wrong = await code(lock.unlock({ type: 'password', password: 'cafe' }))
      await lock.unlock({ type: 'password', password: 'cafe\u0301' })
      const signed = await code(vault.sign(keys[0]!, new Uint8Array([1])))
      await lock.addUnlockMethod(
        { type: 'password', password: 'caf\u00e9' },
        { type: 'password', password: 'next' },
      )
      lock.lock()
      const old = await code(lock.unlock({ type: 'password', password: 'caf\u00e9' }))
      const next = await code(lock.unlock({ type: 'password', password: 'next' }))
      const methods = (await lock.unlockMethods()).map(({ type }) => type)
      lock.close()
      return { state, wrong, signed, old, next, methods }
    }, dbName)
    expect(after).toEqual({
      state: 'locked',
      wrong: 'wrong-password',
      signed: 'ok',
      old: 'wrong-password',
      next: 'ok',
      methods: ['password'],
    })
  })

  test('rejects calls still queued behind another connection once closed, and wipes their keys', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-close-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const result = await page.evaluate(async (name) => {
      const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
        .__vault
      const pause = () => new Promise((resolve) => setTimeout(resolve, 50))
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      await vault.generate('ed25519')
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })

      // Once the new key is sealed, another connection keeps a write transaction running.
      let held = true
      let scalar = new Uint8Array()
      let block: () => void
      const blocked = new Promise<void>((resolve) => {
        block = resolve
      })
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
      crypto.subtle.encrypt = async (algorithm, key, data) => {
        scalar = data as Uint8Array<ArrayBuffer>
        const sealed = await encrypt(algorithm, key, data)
        const meta = db.transaction(['meta', 'keys'], 'readwrite').objectStore('meta')
        const hold = () => {
          if (held) meta.get('x').onsuccess = hold
        }
        hold()
        block()
        return sealed
      }
      const calls: Promise<unknown>[] = [vault.generate('secp256k1')]
      await blocked
      calls.push(lock.state(), lock.wipe())
      await pause()
      const secretBefore = scalar.some((byte) => byte !== 0)
      lock.close()
      const outcomes = await Promise.all(
        calls.map((call) =>
          Promise.race([
            call.then(
              () => 'resolved',
              (error: Error) => error.name,
            ),
            new Promise((resolve) => setTimeout(resolve, 5000, 'pending')),
          ]),
        ),
      )
      const secretAfter = scalar.some((byte) => byte !== 0)
      held = false
      db.close()

      const reopened = await Lock.open({ name })
      const stored = (await new Vault(reopened, 'app').list()).keys.map((key) => key.type)
      reopened.close()
      return { outcomes, secretBefore, secretAfter, stored }
    }, dbName)

    expect(result).toEqual({
      outcomes: ['InvalidStateError', 'InvalidStateError', 'InvalidStateError'],
      secretBefore: true,
      secretAfter: false,
      stored: ['ed25519'],
    })
  })

  test('converges across two real browser tabs on concurrent first-time generate, BroadcastChannel onChange, and wipe', async ({
    context,
  }) => {
    const page1 = await context.newPage()
    const page2 = await context.newPage()
    await Promise.all([openHarness(page1), openHarness(page2)])

    const dbName = `e2e-tabs-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Open the lock in both tabs and install onChange listener in tab 2
    await page2.evaluate(async (name) => {
      const { Lock } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Lock.open({ name })
      const w = window as unknown as { __v2: typeof v; __changes: number }
      w.__v2 = v
      w.__changes = 0
      v.onChange(() => {
        w.__changes += 1
      })
    }, dbName)

    // Race concurrent first-time generate() across both tabs
    const [k1, k2] = await Promise.all([
      page1.evaluate(async (name) => {
        const { Lock, Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
          .__vault
        const v = await Lock.open({ name })
        ;(window as unknown as { __v1: typeof v }).__v1 = v
        const key = await new Vault(v, 'shared').generate('ed25519', { label: 'Tab 1' })
        return key.id
      }, dbName),
      page2.evaluate(async () => {
        const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
          .__vault
        const v = (window as unknown as { __v2: import('../src/index.js').Lock }).__v2
        const key = await new Vault(v, 'shared').generate('ml-dsa-65', { label: 'Tab 2' })
        return key.id
      }),
    ])

    // Wait deterministically for both local and cross-tab BroadcastChannel notifications before inspecting.
    await page2.waitForFunction(() => (window as unknown as { __changes: number }).__changes >= 2)

    // Tab 2 sees BOTH keys
    const tab2Summary = await page2.evaluate(async () => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = (window as unknown as { __v2: import('../src/index.js').Lock }).__v2
      const vault = new Vault(v, 'shared')
      const { keys } = await vault.list()
      return {
        ids: keys.map((k) => k.id).sort(),
        changes: (window as unknown as { __changes: number }).__changes,
      }
    })

    expect(tab2Summary.ids).toEqual([k1, k2].sort())
    expect(tab2Summary.changes).toBeGreaterThanOrEqual(2)

    // Both keys sign cleanly in tab 1 once it protects them. Its wipe then reaches tab 2, which sees
    // empty state
    const changesBeforeWipe = tab2Summary.changes
    await page1.evaluate(async () => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = (window as unknown as { __v1: import('../src/index.js').Lock }).__v1
      const vault = new Vault(v, 'shared')
      await v.protect({ type: 'password', password: 'x' })
      for (const key of (await vault.list()).keys) {
        await vault.sign(key, new TextEncoder().encode('cross-tab sign'))
      }
      await v.wipe()
      v.close()
    })
    await page2.waitForFunction(
      (prev) => (window as unknown as { __changes: number }).__changes >= prev + 2,
      changesBeforeWipe,
    )
    const afterWipe = await page2.evaluate(async () => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = (window as unknown as { __v2: import('../src/index.js').Lock }).__v2
      const state = await v.state()
      const { keys } = await new Vault(v, 'shared').list()
      v.close()
      return { state, count: keys.length }
    })
    expect(afterWipe).toEqual({ state: 'empty', count: 0 })
  })
})
