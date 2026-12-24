import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Connection } from './connection.js'
import { openDatabase } from './db.js'
import { Vault } from './index.js'
import { FakeWebAuthn, installFakeIndexedDb, uniqueDbName } from './test-helpers.js'

describe('Concurrency, multi-context convergence, notifications, and database lifecycle', () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
  })

  it('converges on concurrent first-time generate() across contexts with zero lost keys', async () => {
    const name = uniqueDbName('concurrent-init')
    const [v1, v2, v3] = await Promise.all([
      Vault.open({ name }),
      Vault.open({ name }),
      Vault.open({ name }),
    ])

    const [k1, k2, k3] = await Promise.all([
      v1.scope('app').generate('ed25519', { label: 'K1' }),
      v2.scope('app').generate('secp256k1', { label: 'K2' }),
      v3.scope('app').generate('ml-dsa-65', { label: 'K3' }),
    ])

    const listed = await v1.scope('app').list()
    expect(listed.map((k) => k.id).sort()).toEqual([k1.id, k2.id, k3.id].sort())

    // Every concurrently created key opens and signs cleanly under the converged header
    const msg = new TextEncoder().encode('converged')
    await v2.scope('app').sign(k1, msg)
    await v3.scope('app').sign(k2, msg)
    await v1.scope('app').sign(k3, msg)

    v1.close()
    v2.close()
    v3.close()
  })

  it('keeps generate() and protect() racing concurrently consistent with zero lost keys', async () => {
    const name = uniqueDbName('race-protect')
    const v1 = await Vault.open({ name })
    const v2 = await Vault.open({ name })
    const s1 = v1.scope('app')
    const s2 = v2.scope('app')

    const initial = await s1.generate('ed25519', { label: 'Before' })

    const [, concurrent] = await Promise.all([
      v1.protect(),
      s2.generate('ml-dsa-65', { label: 'During' }),
    ])

    expect(await v1.state()).toBe('unlocked')
    expect(await v2.state()).toBe('locked')

    const listed = await s1.list()
    expect(listed.map((k) => k.id).sort()).toEqual([initial.id, concurrent.id].sort())

    // Both keys open under the protected wrapping key
    const msg = new TextEncoder().encode('after race')
    await s1.sign(initial, msg)
    await s1.sign(concurrent, msg)

    v1.close()
    v2.close()
  })

  it('delivers data-free onChange notifications across contexts and ignores forged messages', async () => {
    const name = uniqueDbName('changes')
    const v1 = await Vault.open({ name })
    const v2 = await Vault.open({ name })

    let count1 = 0
    let count2 = 0
    let waitForCount2: (() => void) | undefined
    const nextNotification = () =>
      new Promise<void>((resolve) => {
        waitForCount2 = resolve
      })

    const stop1 = v1.onChange(() => {
      count1 += 1
    })
    // Register a throwing listener alongside a healthy one to confirm isolation
    v2.onChange(() => {
      throw new Error('listener boom')
    })
    v2.onChange(() => {
      count2 += 1
      waitForCount2?.()
      waitForCount2 = undefined
    })

    // Forged/unexpected messages on BroadcastChannel must be ignored
    const rogue = new BroadcastChannel(`libid-vault:${name}`)
    rogue.postMessage({ malicious: true })
    rogue.postMessage('not-changed')
    await new Promise((r) => setTimeout(r, 20))
    expect(count1).toBe(0)
    expect(count2).toBe(0)
    rogue.close()

    const first = nextNotification()
    const key = await v1.scope('app').generate('ed25519')
    await first
    expect(count1).toBe(1)
    expect(count2).toBe(1)

    stop1()
    const second = nextNotification()
    await v1.scope('app').delete(key)
    await second
    expect(count1).toBe(1)
    expect(count2).toBe(2)

    const third = nextNotification()
    await v1.wipe()
    await third
    expect(count2).toBe(3)

    v1.close()
    v2.close()
  })

  it('coalesces concurrent forced-close reconnects onto one replacement handle without leaking connections', async () => {
    const name = uniqueDbName('forced-close-reconnect')
    const opened: IDBDatabase[] = []
    const origOpen = indexedDB.open.bind(indexedDB)
    Object.defineProperty(indexedDB, 'open', {
      value: (...args: Parameters<IDBFactory['open']>) => {
        const req = origOpen(...args)
        req.addEventListener('success', () => opened.push(req.result))
        return req
      },
      writable: true,
      configurable: true,
    })

    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ed25519')
    expect(opened).toHaveLength(1)

    // Force-close the underlying handle without firing onclose, then run 3 concurrent reads
    opened[0]!.close()
    const results = await Promise.all([scope.list(), scope.list(), vault.state()])
    expect((results[0] as { id: string }[]).map((k) => k.id)).toEqual([key.id])
    expect(results[2]).toBe('unprotected')
    // All 3 concurrent callers must share ONE replacement connection (total 2 opened, not 4)
    expect(opened).toHaveLength(2)

    vault.close()
    await new Promise((r) => setTimeout(r, 10))
    // Every opened handle is now closed (no leaked handle still accepts transactions)
    for (const db of opened) {
      expect(() => db.transaction('keys', 'readonly')).toThrow()
    }
  })

  it('rejects blocked opens as retryable unavailable, aborts late upgrade, and closes any late connection', async () => {
    let abortedLateUpgrade = false
    let closedLate = false
    const fakeRequest: Partial<IDBOpenDBRequest> = {}
    const saved = indexedDB
    Object.defineProperty(globalThis, 'indexedDB', {
      value: {
        open: () => {
          queueMicrotask(() => {
            const req = fakeRequest as IDBOpenDBRequest
            fakeRequest.onblocked?.call(req, new Event('blocked') as IDBVersionChangeEvent)
            // Simulate a late onupgradeneeded firing after blocked rejection -> must abort
            Object.defineProperty(fakeRequest, 'transaction', {
              value: {
                abort: () => {
                  abortedLateUpgrade = true
                },
              },
              configurable: true,
            })
            fakeRequest.onupgradeneeded?.call(
              req,
              new Event('upgradeneeded') as IDBVersionChangeEvent,
            )
            // Simulate a late onsuccess firing after the blocking tab closes
            Object.defineProperty(fakeRequest, 'result', {
              value: {
                objectStoreNames: { contains: () => true },
                close: () => {
                  closedLate = true
                },
              },
            })
            fakeRequest.onsuccess?.call(req, new Event('success'))
          })
          return fakeRequest
        },
      },
      writable: true,
      configurable: true,
    })

    try {
      await expect(openDatabase('blocked-db', () => {})).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(abortedLateUpgrade).toBe(true)
      expect(closedLate).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: saved,
        writable: true,
        configurable: true,
      })
    }
  })

  it('rejects in-flight blocked opens immediately on close() and aborts any late onupgradeneeded', async () => {
    let upgradeAborted = false
    let closedLate = false
    const fakeRequest: Partial<IDBOpenDBRequest> = {}
    const saved = indexedDB
    Object.defineProperty(globalThis, 'indexedDB', {
      value: {
        open: () => fakeRequest,
      },
      writable: true,
      configurable: true,
    })

    try {
      const conn = new Connection('closing-db')
      const pending = conn.open()
      // Wait a microtask so openDatabase() has registered its handlers
      await Promise.resolve()
      conn.close()
      await expect(pending).rejects.toMatchObject({ name: 'InvalidStateError' })

      // Simulate a late onupgradeneeded firing after close() -> must abort transaction so DB isn't recreated
      Object.defineProperty(fakeRequest, 'transaction', {
        value: {
          abort: () => {
            upgradeAborted = true
          },
        },
        configurable: true,
      })
      fakeRequest.onupgradeneeded?.call(
        fakeRequest as IDBOpenDBRequest,
        new Event('upgradeneeded') as IDBVersionChangeEvent,
      )
      expect(upgradeAborted).toBe(true)

      // And if onsuccess also somehow fires late, close the late connection
      Object.defineProperty(fakeRequest, 'result', {
        value: {
          close: () => {
            closedLate = true
          },
        },
        configurable: true,
      })
      fakeRequest.onsuccess?.call(fakeRequest as IDBOpenDBRequest, new Event('success'))
      expect(closedLate).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: saved,
        writable: true,
        configurable: true,
      })
    }
  })
})
