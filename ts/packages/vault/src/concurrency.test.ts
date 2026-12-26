import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Connection } from './connection.js'
import { openDatabase } from './db.js'
import { type KeyInfo, Lock, Vault, VaultError } from './index.js'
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
      Lock.open({ name }),
      Lock.open({ name }),
      Lock.open({ name }),
    ])

    const [k1, k2, k3] = await Promise.all([
      new Vault(v1, 'app').generate('ed25519', { label: 'K1' }),
      new Vault(v2, 'app').generate('secp256k1', { label: 'K2' }),
      new Vault(v3, 'app').generate('ml-dsa-65', { label: 'K3' }),
    ])

    const listed = (await new Vault(v1, 'app').list()).keys
    expect(listed.map((k) => k.id).sort()).toEqual([k1.id, k2.id, k3.id].sort())

    // Every concurrently created key opens under the converged header, and signs once protected
    await v1.protect()
    const msg = new TextEncoder().encode('converged')
    for (const key of [k1, k2, k3]) await new Vault(v1, 'app').sign(key, msg)

    v1.close()
    v2.close()
    v3.close()
  })

  it('keeps generate() and protect() racing concurrently consistent with zero lost keys', async () => {
    const name = uniqueDbName('race-protect')
    const v1 = await Lock.open({ name })
    const v2 = await Lock.open({ name })
    const s1 = new Vault(v1, 'app')
    const s2 = new Vault(v2, 'app')

    const initial = await s1.generate('ed25519', { label: 'Before' })

    const [, concurrent] = await Promise.all([
      v1.protect(),
      s2.generate('ml-dsa-65', { label: 'During' }),
    ])

    expect(await v1.state()).toBe('unlocked')
    expect(await v2.state()).toBe('locked')

    const listed = (await s1.list()).keys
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
    const v1 = await Lock.open({ name })
    const v2 = await Lock.open({ name })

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
    const key = await new Vault(v1, 'app').generate('ed25519')
    await first
    expect(count1).toBe(1)
    expect(count2).toBe(1)

    stop1()
    const second = nextNotification()
    await new Vault(v1, 'app').delete(key)
    await second
    expect(count1).toBe(1)
    expect(count2).toBe(2)

    const third = nextNotification()
    await v1.wipe()
    await third
    expect(count2).toBe(3)

    // None once closed
    v2.close()
    await new Vault(v1, 'app').generate('ed25519')
    await new Promise((r) => setTimeout(r, 20))
    expect(count2).toBe(3)
    v1.close()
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

    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('ed25519')
    expect(opened).toHaveLength(1)

    // Force-close the underlying handle without firing onclose, then run 3 concurrent reads
    opened[0]!.close()
    const results = await Promise.all([vault.list(), vault.list(), lock.state()])
    expect(results[0].keys.map((k) => k.id)).toEqual([key.id])
    expect(results[2]).toBe('unprotected')
    // All 3 concurrent callers must share ONE replacement connection (total 2 opened, not 4)
    expect(opened).toHaveLength(2)

    lock.close()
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

  it('preserves ACID and cross-tab convergence across randomized concurrent multi-tab waves', async () => {
    const rng = (() => {
      let state = 0x51a7_2026
      return () => {
        state |= 0
        state = (state + 0x6d2b79f5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    })()
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
    const msg = new Uint8Array([1, 2, 3, 4])

    const verifySorted = (keys: readonly KeyInfo[]) => {
      for (let i = 1; i < keys.length; i++) {
        const prev = keys[i - 1]!
        const cur = keys[i]!
        const dt = prev.createdAt.getTime() - cur.createdAt.getTime()
        expect(dt < 0 || (dt === 0 && prev.id < cur.id)).toBe(true)
      }
    }

    const runOneOp = async (tab: Lock, vaultName: string, known: Map<string, KeyInfo>) => {
      const vault = new Vault(tab, vaultName)
      const candidates = () => [...known.values()].filter((k) => k.vault === vaultName)
      const ops: readonly (() => Promise<void>)[] = [
        async () => {
          const k = await vault.generate('ed25519')
          known.set(k.id, k)
        },
        async () => {
          const k = await vault.generate('secp256k1')
          known.set(k.id, k)
        },
        async () => {
          const k = await vault.generate('passkey')
          known.set(k.id, k)
        },
        async () => verifySorted((await vault.list()).keys),
        async () => {
          const pool = candidates()
          if (pool.length === 0) return
          const k = pick(pool)
          const sig = await vault.sign(k, msg)
          if (k.type === 'ed25519' && sig.type === 'ed25519') {
            expect(ed25519.verify(sig.bytes, msg, k.publicKey, { zip215: false })).toBe(true)
          }
        },
        async () => {
          const pool = candidates()
          if (pool.length > 0) await vault.delete(pick(pool))
        },
        async () => {
          await tab.protect()
        },
        () => tab.unlock(),
        async () => tab.lock(),
        () => tab.wipe(),
        async () => {
          await tab.state()
        },
      ]
      try {
        await pick(ops)()
      } catch (error) {
        if (error instanceof VaultError) {
          expect(error.code).not.toBe('corrupted')
          expect(error.code).not.toBe('incompatible')
        } else {
          throw error
        }
      }
    }

    for (let run = 0; run < 20; run++) {
      installFakeIndexedDb()
      webauthn.credentials.length = 0
      const name = uniqueDbName(`stateful-${run}`)
      const tabs = [await Lock.open({ name }), await Lock.open({ name })]
      const known = new Map<string, KeyInfo>()

      for (let waveIdx = 0; waveIdx < 8; waveIdx++) {
        const batchSize = 1 + Math.floor(rng() * 3)
        await Promise.all(
          Array.from({ length: batchSize }, () =>
            runOneOp(tabs[rng() < 0.5 ? 0 : 1]!, rng() < 0.7 ? 'a' : 'b', known),
          ),
        )

        // A tab whose protected lock the other one wiped must be reopened, and says so
        for (const [i, tab] of tabs.entries()) {
          try {
            await tab.state()
          } catch (error) {
            expect(error).toMatchObject({ code: 'replaced' })
            tab.close()
            tabs[i] = await Lock.open({ name })
          }
        }

        // Post-wave global consistency invariants across both tabs
        const [s0, s1] = await Promise.all([tabs[0]!.state(), tabs[1]!.state()])
        const norm = (s: string) => (s === 'unlocked' ? 'locked' : s)
        expect(norm(s0)).toBe(norm(s1))

        for (const sc of ['a', 'b'] as const) {
          const { keys: l0, unreadable } = await new Vault(tabs[0]!, sc).list()
          const l1 = (await new Vault(tabs[1]!, sc).list()).keys
          expect(unreadable).toEqual([])
          expect(l0.map((k) => k.id)).toEqual(l1.map((k) => k.id))
          if (s0 === 'empty') expect(l0).toHaveLength(0)
          if (s0 === 'unlocked') {
            for (const k of l0) {
              const sig = await new Vault(tabs[0]!, sc).sign(k, msg)
              if (k.type === 'ed25519' && sig.type === 'ed25519') {
                expect(ed25519.verify(sig.bytes, msg, k.publicKey, { zip215: false })).toBe(true)
              }
            }
          } else {
            for (const k of l0) {
              if (k.type !== 'passkey') {
                await expect(new Vault(tabs[0]!, sc).sign(k, msg)).rejects.toMatchObject({
                  code: s0,
                })
              }
            }
          }
        }
      }

      for (const tab of tabs) tab.close()
    }
  })
})
