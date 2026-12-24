import { expect, type Page, test } from '@playwright/test'

const URL = 'http://localhost:4591/'

async function openHarness(page: Page): Promise<void> {
  await page.goto(URL)
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
}

test.describe('Cross-engine Vault E2E (Chromium, Firefox, WebKit)', () => {
  test('generates, lists, signs, and independently verifies ed25519, secp256k1 (SHA-256 + EVM keccak256 ecrecover), and ml-dsa-65', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-keys-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const result = await page.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const verify = (window as unknown as { __verify: typeof import('./verify-entry.js') })
        .__verify

      const vault = await Vault.open({ name })
      const scope = vault.scope('https://app.example')

      const edKey = await scope.generate('ed25519', { label: 'Ed25519' })
      const secpKey = await scope.generate('secp256k1', { label: 'EVM Session' })
      const pqKey = await scope.generate('ml-dsa-65', { label: 'PQ Root' })

      const msg = new TextEncoder().encode('cross-browser libid vault test')

      // 1. Ed25519 verified both via native WebCrypto AND @noble/curves strict RFC 8032
      const edSig = await scope.sign(edKey, msg)
      const edWebKey = await crypto.subtle.importKey('raw', edKey.publicKey, 'Ed25519', false, [
        'verify',
      ])
      const edWebOk = await crypto.subtle.verify('Ed25519', edWebKey, edSig.bytes, msg)
      const edNobleOk = verify.ed25519.verify(edSig.bytes, msg, edKey.publicKey, { zip215: false })

      // 2. secp256k1 default SHA-256 AND prehashed Ethereum keccak256 + ecrecover
      const secpDefaultSig = await scope.sign(secpKey, msg)
      const secpDefaultOk = verify.secp256k1.verify(secpDefaultSig.bytes, msg, secpKey.publicKey, {
        prehash: true,
        lowS: true,
        format: 'compact',
      })

      const keccakDigest = verify.keccak_256(msg)
      const secpEthSig = await scope.sign(secpKey, keccakDigest, { prehashed: true })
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
      const pqSig = await scope.sign(pqKey, msg)
      const pqOk = verify.ml_dsa65.verify(pqSig.bytes, msg, pqKey.publicKey)
      const ctx = new TextEncoder().encode('libid.e2e')
      const pqCtxSig = await scope.sign(pqKey, msg, { context: ctx })
      const pqCtxOk =
        verify.ml_dsa65.verify(pqCtxSig.bytes, msg, pqKey.publicKey, { context: ctx }) &&
        !verify.ml_dsa65.verify(pqCtxSig.bytes, msg, pqKey.publicKey)

      const state = await vault.state()
      const listedCount = (await scope.list()).length

      await vault.wipe()
      const wipedState = await vault.state()
      vault.close()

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

  test('fails closed on real IndexedDB tampering (ML-KEM ciphertext, AAD label, deleted header, extractable CryptoKey)', async ({
    page,
  }) => {
    await openHarness(page)
    const dbName = `e2e-corrupt-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const codes = await page.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const key = await scope.generate('ml-dsa-65', { label: 'Original' })
      const msg = new TextEncoder().encode('tamper')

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

      // 1. Flip a byte in ML-KEM-768 ciphertext
      const badKem = structuredClone(rawKey) as { sealed: { kemCiphertext: Uint8Array } }
      badKem.sealed.kemCiphertext[10] = (badKem.sealed.kemCiphertext[10] ?? 0) ^ 0x55
      await withStore('keys', 'readwrite', (s) => void s.put(badKem))
      const kemTamper = await catchCode(scope.sign(key, msg))

      // 2. Spoof label (AAD mismatch)
      await withStore('keys', 'readwrite', (s) => void s.put({ ...rawKey, label: 'Evil' }))
      const labelTamper = await catchCode(scope.sign(key, msg))
      await withStore('keys', 'readwrite', (s) => void s.put(rawKey))

      // 3. Replace unprotected p256PrivateKey with an EXTRACTABLE CryptoKey -> rejected!
      const extractable = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveKey'],
      )
      await withStore(
        'meta',
        'readwrite',
        (s) =>
          void s.put(
            {
              ...rawHeader,
              protection: {
                ...(rawHeader.protection as Record<string, unknown>),
                p256PrivateKey: extractable.privateKey,
              },
            },
            'header',
          ),
      )
      const extractableRejected = await catchCode(vault.state())

      // 4. Delete header while key exists -> corrupted; wipe recovers!
      await withStore('meta', 'readwrite', (s) => void s.delete('header'))
      const headerlessState = await catchCode(vault.state())
      await vault.wipe()
      const recoveredState = await vault.state()
      vault.close()

      return { kemTamper, labelTamper, extractableRejected, headerlessState, recoveredState }
    }, dbName)

    expect(codes).toEqual({
      kemTamper: 'corrupted',
      labelTamper: 'corrupted',
      extractableRejected: 'corrupted',
      headerlessState: 'corrupted',
      recoveredState: 'empty',
    })
  })

  test('converges across two real browser tabs on concurrent first-time generate, BroadcastChannel onChange, and wipe', async ({
    context,
  }) => {
    const page1 = await context.newPage()
    const page2 = await context.newPage()
    await Promise.all([openHarness(page1), openHarness(page2)])

    const dbName = `e2e-tabs-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Open Vault in both tabs and install onChange listener in tab 2
    await page2.evaluate(async (name) => {
      const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') }).__vault
      const v = await Vault.open({ name })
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
        const { Vault } = (window as unknown as { __vault: typeof import('../src/index.js') })
          .__vault
        const v = await Vault.open({ name })
        ;(window as unknown as { __v1: typeof v }).__v1 = v
        const key = await v.scope('shared').generate('ed25519', { label: 'Tab 1' })
        return key.id
      }, dbName),
      page2.evaluate(async () => {
        const v = (window as unknown as { __v2: import('../src/index.js').Vault }).__v2
        const key = await v.scope('shared').generate('ml-dsa-65', { label: 'Tab 2' })
        return key.id
      }),
    ])

    // Wait deterministically for both local and cross-tab BroadcastChannel notifications before inspecting.
    await page2.waitForFunction(() => (window as unknown as { __changes: number }).__changes >= 2)

    // Both tabs see BOTH keys and both keys sign cleanly in the opposite tab
    const tab2Summary = await page2.evaluate(async () => {
      const v = (window as unknown as { __v2: import('../src/index.js').Vault }).__v2
      const scope = v.scope('shared')
      const keys = await scope.list()
      const msg = new TextEncoder().encode('cross-tab sign')
      for (const k of keys) {
        await scope.sign(k, msg)
      }
      return {
        ids: keys.map((k) => k.id).sort(),
        changes: (window as unknown as { __changes: number }).__changes,
      }
    })

    expect(tab2Summary.ids).toEqual([k1, k2].sort())
    expect(tab2Summary.changes).toBeGreaterThanOrEqual(2)

    // Wipe in tab 1 -> tab 2 receives change notification and sees empty state
    const changesBeforeWipe = tab2Summary.changes
    await page1.evaluate(async () => {
      const v = (window as unknown as { __v1: import('../src/index.js').Vault }).__v1
      await v.wipe()
      v.close()
    })
    await page2.waitForFunction(
      (prev) => (window as unknown as { __changes: number }).__changes > prev,
      changesBeforeWipe,
    )
    const afterWipe = await page2.evaluate(async () => {
      const v = (window as unknown as { __v2: import('../src/index.js').Vault }).__v2
      const state = await v.state()
      const keys = await v.scope('shared').list()
      v.close()
      return { state, count: keys.length }
    })
    expect(afterWipe).toEqual({ state: 'empty', count: 0 })
  })
})
