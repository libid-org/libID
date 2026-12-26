import { ed25519 } from '@noble/curves/ed25519.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toBase64Url } from './bytes.js'
import { type KeyInfo, Lock, Vault } from './index.js'
import { createUnprotectedHeader } from './records.js'
import { KEYS_STORE, META_STORE } from './storage.js'
import {
  deleteRawHeader,
  FakeWebAuthn,
  installFakeIndexedDb,
  openRawDb,
  passkeyOf,
  protectedHeader,
  putRawHeader,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
  withRawStore,
} from './test-helpers.js'
import type { ProtectedHeader } from './types.js'
import { Unlock } from './unlock.js'

/** A prompt the user leaves open until it is cancelled. */
const unanswered = ({ signal }: CredentialRequestOptions = {}) =>
  new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason))
  })

/** Makes the next transaction fail when it clears a store. */
function failNextClear(): void {
  const origTx = IDBDatabase.prototype.transaction
  IDBDatabase.prototype.transaction = function (...args) {
    IDBDatabase.prototype.transaction = origTx
    const tx = origTx.apply(this, args)
    const { objectStore } = tx
    tx.objectStore = (name) =>
      Object.assign(objectStore.call(tx, name), {
        clear: () => {
          throw new DOMException('Transient IDB hiccup', 'UnknownError')
        },
      })
    return tx
  }
}

describe('Passkey protection, unlock lifecycle, no-downgrade, and tamper detection', () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
  })

  it('reports whether this device can keep a passkey, without prompting', async () => {
    const reported = async (config: Partial<FakeWebAuthn['config']>) => {
      const device = new FakeWebAuthn()
      Object.assign(device.config, config)
      device.install()
      try {
        return await Lock.hasDevicePasskey()
      } finally {
        expect(device.createCalls + device.getCalls).toBe(0)
        device.uninstall()
      }
    }
    expect(await reported({})).toBe(true)
    // Only a phone or a security key
    expect(await reported({ platformAuthenticator: false })).toBe(false)
    expect(await reported({ clientCapabilityPrf: false })).toBe(false)
    // Browsers that do not say
    expect(await reported({ clientCapabilityPrf: undefined })).toBe(true)
    expect(await reported({ platformAuthenticator: undefined })).toBe(false)

    const api = globalThis.PublicKeyCredential
    api.isUserVerifyingPlatformAuthenticatorAvailable = async () => true
    api.getClientCapabilities = () => Promise.reject(new Error('broken'))
    expect(await Lock.hasDevicePasskey()).toBe(true)
    api.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.reject(new Error('broken'))
    expect(await Lock.hasDevicePasskey()).toBe(false)

    webauthn.uninstall()
    expect(await Lock.hasDevicePasskey()).toBe(false)
    webauthn.install()
  })

  it('upgrades a populated lock atomically, re-seals every key to a hybrid pair, and isolates unlock per context', async () => {
    const name = uniqueDbName('protect-upgrade')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'wallet')

    const edKey = await vault.generate('ed25519', { label: 'Ed' })
    const secpKey = await vault.generate('secp256k1', { label: 'Secp' })
    const pqKey = await vault.generate('ml-dsa-65', { label: 'PQ' })
    const passkeyKey = await vault.generate('passkey', { label: 'Hardware' })

    expect(await readRawHeader(name)).toMatchObject({ kind: 'none' })

    // Verify protect() starts credentials.create() synchronously before first await (gesture-safe)
    const beforeCreate = webauthn.createCalls
    const protectPromise = lock.protect()
    expect(webauthn.createCalls).toBe(beforeCreate + 1)
    await protectPromise

    expect(await lock.state()).toBe('unlocked')
    expect(await readRawHeader(name)).toMatchObject({ kind: 'protected' })

    // Unlocked context signs all sealed keys without additional prompts
    const msg = new TextEncoder().encode('post-protect')
    const getsBefore = webauthn.getCalls
    const edSig = await vault.sign(edKey, msg)
    const secpSig = await vault.sign(secpKey, msg)
    const pqSig = await vault.sign(pqKey, msg)
    expect(webauthn.getCalls).toBe(getsBefore)
    expect(ed25519.verify(edSig.bytes, msg, edKey.publicKey, { zip215: false })).toBe(true)
    expect(secpSig.bytes).toHaveLength(64)
    expect(ml_dsa65.verify(pqSig.bytes, msg, pqKey.publicKey)).toBe(true)

    // Passkey key still prompts on sign even while lock is unlocked
    await vault.sign(passkeyKey, msg)
    expect(webauthn.getCalls).toBe(getsBefore + 1)

    // Second context opens locked (unlocked state is never persisted or shared)
    const otherTab = await Lock.open({ name })
    expect(await otherTab.state()).toBe('locked')
    const otherVault = new Vault(otherTab, 'wallet')

    // Cheap to add while locked: generating sealed keys needs zero prompts or unlock!
    const lockedGenerated = await otherVault.generate('ml-dsa-65', { label: 'Added While Locked' })
    expect(webauthn.createCalls).toBe(beforeCreate + 1)
    expect((await otherVault.list()).keys).toHaveLength(5)

    // Signing sealed keys while locked fails with `locked`
    await expect(otherVault.sign(lockedGenerated, msg)).rejects.toMatchObject({
      code: 'locked',
      retryable: false,
    })

    // Unlocking takes exactly 1 prompt started before first await
    const getsBeforeUnlock = webauthn.getCalls
    const unlockPromise = otherTab.unlock()
    expect(webauthn.getCalls).toBe(getsBeforeUnlock + 1)
    await unlockPromise
    expect(await otherTab.state()).toBe('unlocked')

    // Every key (including keys generated while locked) signs with zero prompts
    const lockedSig = await otherVault.sign(lockedGenerated, msg)
    expect(ml_dsa65.verify(lockedSig.bytes, msg, lockedGenerated.publicKey)).toBe(true)
    expect(webauthn.getCalls).toBe(getsBeforeUnlock + 1)

    // lock() re-locks only this context
    otherTab.lock()
    expect(await otherTab.state()).toBe('locked')
    expect(await lock.state()).toBe('unlocked')

    lock.close()
    otherTab.close()
  })

  it('supports two-step PRF (hmac-secret security keys)', async () => {
    webauthn.config.prfMode = 'two-step'

    const name = uniqueDbName('two-step-prf')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('ed25519')

    await lock.protect()
    expect(webauthn.createCalls).toBe(1)
    expect(webauthn.getCalls).toBe(1)
    expect(await lock.state()).toBe('unlocked')

    // Subsequent unlock takes exactly 1 prompt
    lock.lock()
    await lock.unlock()
    expect(webauthn.getCalls).toBe(2)
    expect((await vault.sign(key, new Uint8Array([1, 2, 3]))).bytes).toHaveLength(64)
    lock.close()
  })

  it('protects, unlocks, locks, and wipes all vaults of a lock at once, and no other lock', async () => {
    const name = uniqueDbName('shared-lock')
    const lock = await Lock.open({ name })
    const separate = await Lock.open({ name: `${name}-separate` })
    const msg = new Uint8Array([1])
    const wallet = new Vault(lock, 'wallet')
    const games = new Vault(lock, 'games')
    const before = [await wallet.generate('ed25519'), await games.generate('secp256k1')] as const

    await lock.protect()
    expect([webauthn.createCalls, webauthn.getCalls]).toEqual([1, 0])
    await wallet.sign(before[0], msg)
    await games.sign(before[1], msg)

    lock.lock()
    const later = await new Vault(lock, 'later').generate('ed25519')
    const signAll = () => [
      wallet.sign(before[0], msg),
      games.sign(before[1], msg),
      new Vault(lock, 'later').sign(later, msg),
    ]
    for (const signing of signAll()) {
      await expect(signing).rejects.toMatchObject({ code: 'locked' })
    }
    await lock.unlock()
    await Promise.all(signAll())
    expect([webauthn.createCalls, webauthn.getCalls]).toEqual([1, 1])
    expect(await separate.state()).toBe('empty')

    // A record moved to another vault is no key of it
    const record = (await readRawKey(name, 'games', before[1].id)) as object
    await putRawKey(name, { ...record, vault: 'wallet' })
    const { unreadable } = await wallet.list()
    expect(unreadable).toMatchObject([{ id: before[1].id, error: { code: 'corrupted' } }])

    await new Vault(separate, 'wallet').generate('ed25519')
    await lock.wipe()
    for (const vault of [wallet, games, new Vault(lock, 'later')]) {
      expect(await vault.list()).toEqual({ keys: [], unreadable: [] })
    }
    expect((await new Vault(separate, 'wallet').list()).keys).toHaveLength(1)
    lock.close()
    separate.close()
  })

  it('can protect an empty lock directly and rejects protecting an already-protected lock', async () => {
    const name = uniqueDbName('protect-empty')
    const lock = await Lock.open({ name })
    const unaware = await Lock.open({ name })
    expect(await lock.state()).toBe('empty')

    await lock.protect()
    expect(await lock.state()).toBe('unlocked')

    // An object that has not seen the protection yet says the same, whatever is stored by now
    await new Vault(lock, 'app').generate('ed25519')
    await expect(unaware.protect()).rejects.toMatchObject({ code: 'protected' })
    unaware.close()

    const createsBefore = webauthn.createCalls
    await expect(lock.protect()).rejects.toMatchObject({ code: 'protected', retryable: false })
    expect(webauthn.createCalls).toBe(createsBefore)
    lock.close()
  })

  it('leaves the lock unchanged when protect() fails due to unsupported PRF, malformed PRF, missing UV, or cancel', async () => {
    const name = uniqueDbName('protect-fail')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('secp256k1')

    webauthn.config.prfMode = 'unsupported'
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
    expect(await lock.state()).toBe('unprotected')

    // Malformed / wrong-length PRF outputs must fail closed as unsupported (never zero-fill HKDF)
    webauthn.config.prfMode = 'inline'
    for (const badPrf of [{}, 'not-bytes', new Uint8Array(16)]) {
      webauthn.config.prfResultOverride = { value: badPrf }
      await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
      expect(await lock.state()).toBe('unprotected')
    }
    webauthn.config.prfResultOverride = undefined

    webauthn.config.nextCreateError = new DOMException('User declined', 'NotAllowedError')
    await expect(lock.protect()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('unprotected')

    // Missing UV on inline create() -> caught in attestation data
    webauthn.config.prfMode = 'inline'
    webauthn.config.userVerified = false
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
    expect(await lock.state()).toBe('unprotected')

    // Missing UV on two-step create() -> also caught
    webauthn.config.prfMode = 'two-step'
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.userVerified = true
    expect(await lock.state()).toBe('unprotected')

    // The key is intact
    await lock.protect()
    expect((await vault.sign(key, new Uint8Array([9]))).bytes).toHaveLength(64)
    lock.close()
  })

  it('never downgrades a protected lock on failed/cancelled/lost unlock or tampered header', async () => {
    const name = uniqueDbName('no-downgrade')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('ed25519')
    await lock.protect()
    const rawProtectedHeader = structuredClone(await readRawHeader(name)) as ProtectedHeader
    lock.lock()

    // 1. Declined prompt -> cancelled, still locked
    webauthn.config.nextGetError = new DOMException('Declined', 'NotAllowedError')
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('locked')

    // 2. Wrong authenticator credential -> not-found, still locked
    const decoyKey = await vault.generate('passkey')
    webauthn.config.forceCredentialId = decoyKey.credentialId
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await lock.state()).toBe('locked')

    // 3. No UV or malformed PRF on unlock -> unsupported, still locked
    webauthn.config.userVerified = false
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.userVerified = true
    webauthn.config.prfResultOverride = { value: new Uint8Array(16) }
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.prfResultOverride = undefined
    expect(await lock.state()).toBe('locked')

    // 4. Tampered wrappedMlKemSeed -> method-failed, never downgraded
    const tampered = structuredClone(rawProtectedHeader)
    const seed = passkeyOf(tampered).wrappedMlKemSeed
    seed[0] = (seed[0] ?? 0) ^ 0xff
    await putRawHeader(name, tampered)
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'method-failed', retryable: false })
    expect(await lock.state()).toBe('locked')
    const freshTab = await Lock.open({ name })
    expect(await freshTab.state()).toBe('locked')
    await expect(freshTab.unlock()).rejects.toMatchObject({ code: 'method-failed' })
    freshTab.close()

    // Restore valid header, then delete unlock passkey at authenticator -> cancelled, still locked
    await putRawHeader(name, rawProtectedHeader)
    webauthn.deleteCredential(passkeyOf(rawProtectedHeader).credentialId)
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('locked')

    // Sealed key stays listed, cannot sign, wipe() is the clean escape hatch
    expect((await vault.list()).keys.some((k) => k.id === key.id)).toBe(true)
    await expect(vault.sign(key, new Uint8Array([1]))).rejects.toMatchObject({ code: 'locked' })
    await lock.wipe()
    expect(await lock.state()).toBe('empty')
    lock.close()
  })

  it('throws replaced and writes nothing once storage holds anything but the pinned lock', async () => {
    // What an attacker, eviction, or another tab can leave in place of the header opened here.
    const other = uniqueDbName('other-lock')
    const attacker = await Lock.open({ name: other })
    await attacker.protect()
    const attackerHeader = (await readRawHeader(other)) as ProtectedHeader
    attacker.close()
    const unprotected = await createUnprotectedHeader()
    const swaps: Record<string, (original: ProtectedHeader) => unknown> = {
      evicted: () => undefined,
      unprotected: () => unprotected,
      'another protected lock': () => attackerHeader,
      'wrappingPublicKey only': (h) => ({
        ...h,
        wrappingPublicKey: attackerHeader.wrappingPublicKey,
      }),
      'p256 public key only': (h) => ({
        ...h,
        wrappingPublicKey: {
          ...h.wrappingPublicKey,
          p256: attackerHeader.wrappingPublicKey.p256,
        },
      }),
      'ml-kem public key only': (h) => ({
        ...h,
        wrappingPublicKey: {
          ...h.wrappingPublicKey,
          mlKem768: attackerHeader.wrappingPublicKey.mlKem768,
        },
      }),
    }
    for (const [label, swap] of Object.entries(swaps)) {
      for (const lockFirst of [false, true]) {
        const name = uniqueDbName('pinned')
        const lock = await Lock.open({ name })
        const vault = new Vault(lock, 'app')
        await lock.protect()
        const key = await vault.generate('ed25519')
        if (lockFirst) lock.lock()
        const original = (await readRawHeader(name)) as ProtectedHeader
        const rawKey = await readRawKey(name, 'app', key.id)
        const swapped = swap(original)
        await withRawStore(name, KEYS_STORE, 'readwrite', (store) => store.clear())
        if (swapped) await putRawHeader(name, swapped)
        else await deleteRawHeader(name)
        const before = await readRawHeader(name)

        const replaced = { code: 'replaced', retryable: false }
        const creates = webauthn.createCalls
        await expect(vault.generate('secp256k1'), label).rejects.toMatchObject(replaced)
        await expect(vault.list(), label).rejects.toMatchObject(replaced)
        await expect(vault.sign(key, new Uint8Array([1])), label).rejects.toMatchObject(replaced)
        await expect(vault.delete(key), label).rejects.toMatchObject(replaced)
        await expect(lock.state(), label).rejects.toMatchObject(replaced)
        await expect(lock.protect(), label).rejects.toMatchObject(replaced)
        expect(webauthn.createCalls).toBe(creates)
        if (swapped) await expect(lock.wipe(), label).rejects.toMatchObject(replaced)

        // Nothing was sealed to, or written next to, the header that took its place.
        const rawKeys = await withRawStore(name, KEYS_STORE, 'readonly', (store) => store.getAll())
        expect(rawKeys).toEqual([])
        expect(await readRawHeader(name)).toEqual(before)

        // The very header opened here is safe to go on with, but the secrets are gone.
        await putRawHeader(name, original)
        await putRawKey(name, rawKey)
        expect(await lock.state()).toBe('locked')
        await lock.unlock()
        expect((await vault.sign(key, new Uint8Array([1]))).bytes).toHaveLength(64)
        lock.close()
      }
    }
  })

  it('refuses to store keys in an unprotected lock opened with requireProtection', async () => {
    const name = uniqueDbName('require-protection')
    const lock = await Lock.open({ name, requireProtection: true })
    const vault = new Vault(lock, 'app')
    const refused = { code: 'unprotected', retryable: false }
    await expect(vault.generate('ed25519')).rejects.toMatchObject(refused)
    expect(await lock.state()).toBe('empty')

    // Another context without the option may still create an unprotected lock
    const lax = await Lock.open({ name })
    await new Vault(lax, 'app').generate('ed25519')
    await expect(vault.generate('ed25519')).rejects.toMatchObject(refused)
    expect((await vault.list()).keys).toHaveLength(1)

    await lock.protect()
    await vault.generate('ed25519')
    expect((await vault.list()).keys).toHaveLength(2)

    // A fresh object after eviction has no pin, but still refuses to start over unprotected
    lock.close()
    await deleteRawHeader(name)
    await withRawStore(name, KEYS_STORE, 'readwrite', (store) => store.clear())
    const reopened = await Lock.open({ name, requireProtection: true })
    expect(await reopened.state()).toBe('empty')
    await expect(new Vault(reopened, 'app').generate('ed25519')).rejects.toMatchObject(refused)
    reopened.close()
    lax.close()

    // @ts-expect-error requireProtection must be a boolean
    await expect(Lock.open({ name, requireProtection: 'yes' })).rejects.toThrow(TypeError)
  })

  it('prompts once for concurrent unlock() calls, and not at all while unlocked', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unlock-once') })
    await lock.protect()
    const gets = webauthn.getCalls
    await lock.unlock()
    expect(webauthn.getCalls).toBe(gets)
    lock.lock()
    await Promise.all([lock.unlock(), lock.unlock()])
    expect(webauthn.getCalls).toBe(gets + 1)
    expect(await lock.state()).toBe('unlocked')

    // Nor if a password unlocked it while a passkey was asked for
    const password = { type: 'password', password: 'correct horse' } as const
    await lock.addUnlockMethod({ type: 'passkey' }, password)
    lock.lock()
    navigator.credentials.get = unanswered
    const open = lock.unlock()
    await lock.unlock(password)
    await lock.unlock()
    lock.lock()
    await expect(open).rejects.toMatchObject({ code: 'cancelled' })
    lock.close()
  })

  it('cancels an open prompt on close(), and an unlock prompt on lock()', async () => {
    const lock = await Lock.open({ name: uniqueDbName('cancel-prompts') })
    const vault = new Vault(lock, 'app')
    const passkey = await vault.generate('passkey')
    await lock.protect()
    lock.lock()
    const signals: AbortSignal[] = []
    const hang = (options?: { signal?: AbortSignal }) =>
      new Promise<never>((_, reject) => {
        const signal = options!.signal!
        signals.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    navigator.credentials.get = hang
    navigator.credentials.create = hang

    const unlocking = lock.unlock()
    lock.lock()
    await expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })

    const pending = [lock.unlock(), vault.generate('passkey'), vault.add('passkey')]
    const signing = vault.sign(passkey, new Uint8Array([1]))
    lock.close()
    for (const call of [...pending, signing]) {
      await expect(call).rejects.toMatchObject({ name: 'InvalidStateError' })
    }
    expect(signals.length).toBeGreaterThanOrEqual(4)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
  })

  it('lists around unreadable records, deletes them, and keeps the failed protect() from leaving a passkey behind', async () => {
    const name = uniqueDbName('unreadable')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const good = await vault.generate('ed25519')
    const broken = await vault.generate('ed25519')
    const newer = await vault.generate('ed25519')
    await putRawKey(name, { v: 1, vault: 'app', id: [1, 2], type: 'ed25519' })
    const raw = async (id: string) => (await readRawKey(name, 'app', id)) as object
    await putRawKey(name, { ...(await raw(broken.id)), createdAt: 'yesterday' })
    await putRawKey(name, { ...(await raw(newer.id)), type: 'future-pq-sig' })

    const { keys, unreadable } = await vault.list()
    expect(keys.map((key) => key.id)).toEqual([good.id])
    expect(new Map(unreadable.map((bad) => [bad.id, bad.error.code]))).toEqual(
      new Map<IDBValidKey, string>([
        [broken.id, 'corrupted'],
        [newer.id, 'incompatible'],
        [[1, 2], 'corrupted'],
      ]),
    )

    await expect(lock.protect()).rejects.toMatchObject({ retryable: false })
    expect(webauthn.forgotten).toEqual([toBase64Url(webauthn.credentials.at(-1)!.id)])

    for (const bad of unreadable) await vault.delete(bad)
    expect(await vault.list()).toMatchObject({ keys: [{ id: good.id }], unreadable: [] })
    await lock.protect()
    // The passkey of a wiped lock may unlock another device, or sign there
    await lock.wipe()
    expect(webauthn.forgotten).toHaveLength(1)
    lock.close()
  })

  it('rejects unlock() with cancelled when lock() runs meanwhile, even if already unlocked', async () => {
    const name = uniqueDbName('lock-during-unlock')
    const lock = await Lock.open({ name })
    await lock.protect()
    const unlocking = lock.unlock()
    lock.lock()
    await expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('locked')

    // It is the lock() that ended this one, whatever storage holds by then
    navigator.credentials.get = unanswered
    const prompting = lock.unlock()
    const other = await Lock.open({ name })
    await other.wipe()
    await other.protect()
    lock.lock()
    await expect(prompting).rejects.toMatchObject({ code: 'cancelled' })
    other.close()
    lock.close()
  })

  it('does not prompt in an unlock() that overlaps protect()', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unlock-during-protect') })
    const origTx = IDBDatabase.prototype.transaction
    let unlocking: Promise<void> | undefined
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') unlocking ??= Promise.resolve().then(() => lock.unlock())
      return tx
    }
    try {
      await lock.protect()
      await unlocking
    } finally {
      IDBDatabase.prototype.transaction = origTx
    }
    expect(webauthn.getCalls).toBe(0)
    expect(await lock.state()).toBe('unlocked')
    lock.close()
  })

  it.each([
    ['a storeless database', 1, 'corrupted'],
    ['a newer schema', 2, 'incompatible'],
  ] as const)(
    'locks and ends an unlock() in flight when storage becomes %s',
    async (_what, version, code) => {
      const name = uniqueDbName('broken-database')
      const lock = await Lock.open({ name })
      await lock.protect()
      const other = await Lock.open({ name })
      navigator.credentials.get = unanswered
      const prompting = other.unlock()
      const ended = expect(prompting).rejects.toMatchObject({ code })
      await new Promise<void>((resolve, reject) => {
        const deletion = indexedDB.deleteDatabase(name)
        deletion.onerror = () => reject(deletion.error)
        deletion.onsuccess = () => {
          const opening = indexedDB.open(name, version)
          opening.onerror = () => reject(opening.error)
          opening.onsuccess = () => {
            opening.result.close()
            resolve()
          }
        }
      })
      await expect(lock.wipe()).rejects.toMatchObject({ code })
      await expect(other.state()).rejects.toMatchObject({ code })
      await ended

      await new Promise<void>((resolve) => {
        indexedDB.deleteDatabase(name).onsuccess = () => resolve()
      })
      // Evicted, not restored, so the pin still holds; wiping what is left starts over
      await expect(lock.state()).rejects.toMatchObject({ code: 'replaced' })
      await lock.wipe()
      expect(await lock.state()).toBe('empty')
      lock.close()
      other.close()
    },
  )

  it('stays unlocked when reading the header fails for a moment', async () => {
    const lock = await Lock.open({ name: uniqueDbName('transient-header-read') })
    await lock.protect()
    const origTx = IDBDatabase.prototype.transaction
    for (const call of [() => lock.state(), () => lock.wipe()]) {
      IDBDatabase.prototype.transaction = function (...args) {
        IDBDatabase.prototype.transaction = origTx
        const tx = origTx.apply(this, args)
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName) => {
          const store = origStore(storeName)
          const origGet = store.get.bind(store)
          store.get = (key) => {
            queueMicrotask(() => tx.abort())
            return origGet(key)
          }
          return store
        }
        return tx
      }
      await expect(call()).rejects.toMatchObject({ code: 'unavailable' })
      expect(await lock.state()).toBe('unlocked')
    }
    lock.close()
  })

  it('stays unlocked, with its other keys usable, when one record is malformed', async () => {
    const name = uniqueDbName('one-malformed')
    const lock = await Lock.open({ name })
    await lock.protect()
    const vault = new Vault(lock, 'app')
    const [bad, good] = [await vault.generate('ed25519'), await vault.generate('ed25519')]
    const raw = (await readRawKey(name, 'app', bad.id)) as object
    await putRawKey(name, { ...raw, createdAt: 'yesterday' })
    const data = new Uint8Array([1])
    await expect(vault.sign(bad, data)).rejects.toMatchObject({ code: 'corrupted' })
    await vault.sign(good, data)
    expect(await lock.state()).toBe('unlocked')
    lock.close()
  })

  it('holds a P-256 private key it cannot export once unlocked', async () => {
    const lock = await Lock.open({ name: uniqueDbName('non-extractable') })
    const { unwrapKey } = crypto.subtle
    const extractable: boolean[] = []
    const spy = vi.spyOn(crypto.subtle, 'unwrapKey').mockImplementation(async (...args) => {
      const key = await unwrapKey.apply(crypto.subtle, args)
      extractable.push(key.extractable)
      return key
    })
    await lock.protect()
    lock.lock()
    await lock.unlock()
    expect(extractable).toEqual([false, false])
    spy.mockRestore()
    lock.close()
  })

  it('has a passkey forgotten only if it is of no use', async () => {
    const forgottenBy = async (work: () => Promise<unknown>) => {
      const before = webauthn.forgotten.length
      await work()
      return webauthn.forgotten.slice(before)
    }
    const last = () => toBase64Url(webauthn.credentials.at(-1)!.id)

    // The browser reports a commit as failed that did reach storage
    const name = uniqueDbName('forget')
    const lock = await Lock.open({ name })
    const origTx = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        tx.addEventListener('complete', () => tx.onabort?.(new Event('abort')))
      }
      return tx
    }
    const kept = await forgottenBy(async () => {
      try {
        await expect(lock.protect()).rejects.toMatchObject({ code: 'unavailable' })
      } finally {
        IDBDatabase.prototype.transaction = origTx
      }
    })
    expect(kept).toEqual([])
    await lock.unlock()

    // As above, and then the header cannot be read either
    const blindName = uniqueDbName('forget-blind')
    const blind = await Lock.open({ name: blindName })
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        tx.addEventListener('complete', () => {
          IDBDatabase.prototype.transaction = () => {
            throw new DOMException('Transient IDB hiccup', 'UnknownError')
          }
          tx.onabort?.(new Event('abort'))
        })
      }
      return tx
    }
    const unknown = await forgottenBy(async () => {
      try {
        await expect(blind.protect()).rejects.toMatchObject({ code: 'unavailable' })
      } finally {
        IDBDatabase.prototype.transaction = origTx
      }
    })
    expect(await readRawHeader(blindName)).toMatchObject({ kind: 'protected' })
    expect(unknown).toEqual([])
    blind.close()

    // One that was in use
    expect(await forgottenBy(() => lock.wipe())).toEqual([])
    lock.close()

    // Created without user verification
    const other = await Lock.open({ name: uniqueDbName('forget-unusable') })
    webauthn.config.userVerified = false
    const unusable = await forgottenBy(() =>
      expect(other.protect()).rejects.toMatchObject({ code: 'unsupported' }),
    )
    expect(unusable).toEqual([last()])
    webauthn.config.userVerified = true

    // Its second prompt answered by another passkey
    await new Vault(other, 'app').generate('passkey')
    const stranger = webauthn.credentials.at(-1)!.id
    webauthn.config.prfMode = 'two-step'
    webauthn.config.onGet = () => {
      webauthn.config.forceCredentialId = stranger
    }
    const mixedUp = await forgottenBy(() =>
      expect(other.protect()).rejects.toMatchObject({ code: 'unavailable' }),
    )
    webauthn.config.onGet = undefined
    expect(mixedUp).toEqual([last()])
    expect(await other.state()).toBe('unprotected')
    other.close()
  })

  it('reports the original failure when the browser cannot forget a passkey', async () => {
    const lock = await Lock.open({ name: uniqueDbName('forget-unavailable') })
    webauthn.config.prfMode = 'unsupported'
    const api = PublicKeyCredential as unknown as { signalUnknownCredential: unknown }
    for (const signal of [undefined, () => Promise.reject(new Error('no provider'))]) {
      api.signalUnknownCredential = signal
      await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
    }
    lock.close()
  })

  it('erases an evicted or unreadable lock, and goes on with a new one', async () => {
    for (const header of [undefined, { v: 1, kind: '?' }]) {
      const name = uniqueDbName('wipe-lost-lock')
      const lock = await Lock.open({ name })
      await lock.protect()
      if (header) await putRawHeader(name, header)
      else await deleteRawHeader(name)
      await lock.wipe()
      expect(await lock.state()).toBe('empty')
      await new Vault(lock, 'app').generate('ed25519')
      expect(await lock.state()).toBe('unprotected')
      lock.close()
    }
  })

  it('stays bound to the lock it failed to wipe', async () => {
    const name = uniqueDbName('failed-wipe')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    await other.protect()
    failNextClear()
    await expect(lock.wipe()).rejects.toMatchObject({ code: 'unavailable' })
    await other.wipe()
    await other.protect()
    await expect(lock.state()).rejects.toMatchObject({ code: 'replaced' })
    other.close()
    lock.close()
  })

  it('prompts for a passkey before any await, also with requireProtection', async () => {
    const lock = await Lock.open({ name: uniqueDbName('gesture'), requireProtection: true })
    const vault = new Vault(lock, 'app')
    const generating = vault.generate('passkey')
    expect(webauthn.createCalls).toBe(1)
    await generating
    const adding = vault.add('passkey')
    expect(webauthn.getCalls).toBe(1)
    await adding
    expect(await lock.state()).toBe('unprotected')
    lock.close()
  })

  it('locks when it finds the header unreadable, even if it then fails to wipe', async () => {
    const name = uniqueDbName('failed-wipe-unreadable')
    const lock = await Lock.open({ name })
    await lock.protect()
    const header = await readRawHeader(name)
    await putRawHeader(name, { v: 1, kind: '?' })
    failNextClear()
    await expect(lock.wipe()).rejects.toMatchObject({ code: 'unavailable' })
    await putRawHeader(name, header)
    expect(await lock.state()).toBe('locked')
    await lock.unlock()
    lock.close()
  })

  it('rejects unlock() with cancelled after lock(), whatever else fails', async () => {
    const lock = await Lock.open({ name: uniqueDbName('lock-during-unwrap') })
    await lock.protect()
    lock.lock()
    const { unwrapKey } = crypto.subtle
    crypto.subtle.unwrapKey = async () => {
      lock.lock()
      throw new DOMException('no', 'OperationError')
    }
    try {
      await expect(lock.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    } finally {
      crypto.subtle.unwrapKey = unwrapKey
    }
    lock.close()
  })

  it('deletes the record named when delete() was called', async () => {
    const name = uniqueDbName('mutable-id')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    await vault.generate('ed25519')
    for (const id of [[1], [2]]) await putRawKey(name, { v: 1, vault: 'app', id, type: 'ed25519' })
    const id = [1]
    const deleting = vault.delete({ id, vault: 'app' })
    id[0] = 2
    await deleting
    expect((await vault.list()).unreadable.map((key) => key.id)).toEqual([[2]])
    lock.close()
  })

  it.each([
    ['the browser aborts', false],
    ['a write throws', true],
  ])('leaves the lock as it was when %s halfway through protect()', async (_, throws) => {
    const name = uniqueDbName('protect-halfway')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const keys = [await vault.generate('ed25519'), await vault.generate('secp256k1')]
    const header = await readRawHeader(name)
    const origTx = IDBDatabase.prototype.transaction
    let writes = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      const { objectStore } = tx
      tx.objectStore = (store) => {
        const target = objectStore.call(tx, store)
        // Not `target.put`: the store is the same object every time, wrapped already
        const { put } = Object.getPrototypeOf(target)
        target.put = (...values) => {
          // The header and one of the two keys
          const failing = ++writes === 2
          if (failing && throws) throw new DOMException('Transient IDB hiccup', 'UnknownError')
          const request = put.apply(target, values)
          if (failing) request.addEventListener('success', () => tx.abort())
          return request
        }
        return target
      }
      return tx
    }
    try {
      await expect(lock.protect()).rejects.toMatchObject({ code: 'unavailable' })
    } finally {
      IDBDatabase.prototype.transaction = origTx
    }
    expect(writes).toBe(throws ? 2 : 3)
    expect(await readRawHeader(name)).toEqual(header)
    await lock.protect()
    for (const key of keys) await vault.sign(key, new Uint8Array([1]))
    lock.close()
  })

  it('reports missing WebAuthn as unsupported', async () => {
    const lock = await Lock.open({ name: uniqueDbName('no-webauthn') })
    const vault = new Vault(lock, 'app')
    const { PublicKeyCredential } = globalThis
    Reflect.deleteProperty(globalThis, 'PublicKeyCredential')
    try {
      expect(await Lock.hasDevicePasskey()).toBe(false)
      const unsupported = { code: 'unsupported' }
      await expect(lock.protect()).rejects.toMatchObject(unsupported)
      await expect(vault.generate('passkey')).rejects.toMatchObject(unsupported)
      await expect(vault.add('passkey')).rejects.toMatchObject(unsupported)
    } finally {
      globalThis.PublicKeyCredential = PublicKeyCredential
    }
    vi.stubGlobal('navigator', undefined)
    expect(await Lock.hasDevicePasskey()).toBe(false)
    vi.unstubAllGlobals()
    lock.close()
  })

  it('pins nothing in an unlock() that has ended', async () => {
    const name = uniqueDbName('ghost-pin')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    await lock.protect()
    lock.lock()
    const { importKey } = crypto.subtle
    let release = () => {}
    const importing = new Promise<void>((started) => {
      Object.assign(crypto.subtle, {
        importKey: async (...args: Parameters<typeof importKey>) => {
          crypto.subtle.importKey = importKey
          started()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return importKey.apply(crypto.subtle, args)
        },
      })
    })
    const unlocking = lock.unlock()
    await importing
    await lock.wipe()
    await other.protect()
    release()
    await expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })
    await other.wipe()
    expect(await lock.state()).toBe('empty')
    other.close()

    // Nor does it read storage when its prompt is closed
    await lock.protect()
    lock.lock()
    navigator.credentials.get = unanswered
    const prompting = lock.unlock()
    const reads = vi.spyOn(IDBDatabase.prototype, 'transaction')
    lock.lock()
    await expect(prompting).rejects.toMatchObject({ code: 'cancelled' })
    expect(reads).not.toHaveBeenCalled()
    reads.mockRestore()
    lock.close()
  })

  it('pins nothing in an unlock() that wipe() ended while its read was queued', async () => {
    const elsewhere = uniqueDbName('elsewhere')
    const stranger = await Lock.open({ name: elsewhere })
    await stranger.protect()
    stranger.close()
    const foreign = await readRawHeader(elsewhere)

    const name = uniqueDbName('queued-read')
    const lock = await Lock.open({ name })
    await lock.protect()
    lock.lock()
    const { get } = navigator.credentials
    let answer = () => {}
    navigator.credentials.get = async (options) => {
      await new Promise<void>((resolve) => {
        answer = resolve
      })
      return get(options)
    }

    // Holds up everything queued behind it
    const blocker = await openRawDb(name)
    const meta = blocker.transaction([META_STORE, KEYS_STORE], 'readwrite').objectStore(META_STORE)
    let blocking = true
    const block = () => {
      if (blocking) meta.get('header').onsuccess = block
    }
    block()
    const queued = vi.spyOn(IDBDatabase.prototype, 'transaction')
    const queue = async <T>(work: Promise<T>, count: number) => {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(count))
      return { work }
    }
    const unlocking = lock.unlock()
    const wiping = await queue(lock.wipe(), 1)
    const planting = await queue(putRawHeader(name, foreign), 2)
    answer()
    const ended = expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })
    await queue(ended, 3)
    queued.mockRestore()
    blocking = false
    await Promise.all([wiping.work, planting.work, ended])

    await deleteRawHeader(name)
    expect(await lock.state()).toBe('empty')
    blocker.close()
    lock.close()
  })

  it('opens no further key once closed during protect()', async () => {
    const lock = await Lock.open({ name: uniqueDbName('close-reseal') })
    await new Vault(lock, 'app').generate('secp256k1')
    await new Vault(lock, 'app').generate('secp256k1')
    const { decrypt } = crypto.subtle
    const decrypts = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((...args) => {
      lock.close()
      return decrypt.apply(crypto.subtle, args)
    })
    await expect(lock.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
    expect(decrypts).toHaveBeenCalledTimes(1)
    decrypts.mockRestore()
  })

  it('forgets the passkey of the protect() that lost a race, not the one of the winner', async () => {
    const name = uniqueDbName('protect-race')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    webauthn.config.onCreate = () => {
      webauthn.config.onCreate = undefined
      winning = other.protect()
    }
    let winning: Promise<unknown> | undefined
    const outcomes = await Promise.allSettled([lock.protect(), winning])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])
    const stored = toBase64Url(passkeyOf(await readRawHeader(name)).credentialId)
    const created = webauthn.credentials.map((credential) => toBase64Url(credential.id))
    expect(created).toHaveLength(2)
    expect(webauthn.forgotten).toEqual(created.filter((id) => id !== stored))
    other.close()
    lock.close()
  })

  it('re-seals again when another tab swaps one key for another during protect()', async () => {
    const name = uniqueDbName('protect-swap')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    const old = await new Vault(lock, 'app').generate('secp256k1')
    let added = old
    const wrap = crypto.subtle.wrapKey.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'wrapKey').mockImplementation(async (...args) => {
      spy.mockRestore()
      await new Vault(other, 'app').delete(old)
      added = await new Vault(other, 'app').generate('secp256k1')
      return wrap(...args)
    })
    await lock.protect()
    expect((await new Vault(lock, 'app').list()).keys).toEqual([added])
    await new Vault(lock, 'app').sign(added, new Uint8Array([1]))
    other.close()
    lock.close()
  })

  it('does not put an old record back over one a newer build wrote during protect()', async () => {
    const name = uniqueDbName('protect-migrated')
    const lock = await Lock.open({ name })
    const key = await new Vault(lock, 'app').generate('secp256k1')
    const header = await readRawHeader(name)
    const newer = { ...((await readRawKey(name, 'app', key.id)) as object), v: 2, added: true }
    const wrap = crypto.subtle.wrapKey.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'wrapKey').mockImplementation(async (...args) => {
      spy.mockRestore()
      await putRawKey(name, newer)
      return wrap(...args)
    })
    await expect(lock.protect()).rejects.toMatchObject({ code: 'incompatible' })
    expect(await readRawKey(name, 'app', key.id)).toEqual(newer)
    expect(await readRawHeader(name)).toEqual(header)
    lock.close()
  })

  it('notifies of a new protection and of every key added', async () => {
    const lock = await Lock.open({ name: uniqueDbName('notify') })
    const vault = new Vault(lock, 'app')
    let changes = 0
    lock.onChange(() => changes++)
    await lock.protect()
    expect(changes).toBe(1)
    const key = await vault.generate('passkey')
    await vault.delete(key)
    expect(changes).toBe(3)
    await vault.add('passkey')
    expect(changes).toBe(4)
    await vault.add('passkey')
    expect(changes).toBe(4)
    lock.close()
  })

  it('shares the prompt of an unlock() that follows a cancelled one', async () => {
    const lock = await Lock.open({ name: uniqueDbName('share-second') })
    await lock.protect()
    lock.lock()
    const { get } = navigator.credentials
    navigator.credentials.get = unanswered
    const cancelled = lock.unlock()
    lock.lock()
    let answer = () => {}
    let prompts = 0
    navigator.credentials.get = async (options) => {
      prompts++
      await new Promise<void>((resolve) => {
        answer = resolve
      })
      return get(options)
    }
    const second = lock.unlock()
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
    const third = lock.unlock()
    answer()
    await Promise.all([second, third])
    expect(prompts).toBe(1)

    // An authenticator that no longer evaluates the PRF
    lock.lock()
    navigator.credentials.get = get
    webauthn.config.prfMode = 'unsupported'
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    lock.close()
  })

  it('returns no signature once closed', async () => {
    const lock = await Lock.open({ name: uniqueDbName('close-while-signing') })
    const vault = new Vault(lock, 'app')
    await lock.protect()
    const key = await vault.generate('ed25519')
    const sign = crypto.subtle.sign
    crypto.subtle.sign = async (...args: Parameters<typeof sign>) => {
      lock.close()
      return sign.apply(crypto.subtle, args)
    }
    try {
      await expect(vault.sign(key, new Uint8Array([1]))).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
    } finally {
      crypto.subtle.sign = sign
    }
  })

  it('refuses an unlock assertion made for another RP ID', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unlock-rp-id') })
    await lock.protect()
    lock.lock()
    webauthn.config.rpIdOverride = 'elsewhere.example'
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'unavailable' })
    webauthn.config.rpIdOverride = undefined
    expect(await lock.state()).toBe('locked')
    lock.close()
  })

  it('stores no key unprotected when the lock is wiped while one is generated', async () => {
    for (const requireProtection of [true, false]) {
      const lock = await Lock.open({ name: uniqueDbName('wipe-meanwhile'), requireProtection })
      await lock.protect()
      const wrapKey = crypto.subtle.wrapKey.bind(crypto.subtle)
      vi.spyOn(crypto.subtle, 'wrapKey').mockImplementationOnce(async (...args) => {
        await lock.wipe()
        return wrapKey(...args)
      })
      await expect(new Vault(lock, 'app').generate('ed25519')).rejects.toMatchObject({
        code: 'cancelled',
      })
      expect(await lock.state()).toBe('empty')
      lock.close()
    }
  })

  it('does not lock a newer session because an older call failed', async () => {
    const PASSWORD = { type: 'password', password: 'correct horse' } as const
    const name = uniqueDbName('older-call')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    await lock.protect(PASSWORD)
    lock.lock()
    const sign = crypto.subtle.sign.bind(crypto.subtle)
    let resume = () => {}
    const held = new Promise<void>((resolve) => {
      vi.spyOn(crypto.subtle, 'sign').mockImplementationOnce(async (...args) => {
        resolve()
        await new Promise<void>((go) => {
          resume = go
        })
        return sign(...args)
      })
    })
    const unlocking = lock.unlock(PASSWORD)
    const failed = expect(unlocking).rejects.toMatchObject({ code: 'replaced' })
    await held
    // The lock goes in another tab, and this one starts over
    await other.wipe()
    await expect(lock.state()).rejects.toMatchObject({ code: 'replaced' })
    await lock.wipe()
    await lock.protect()
    resume()
    await failed
    expect(await lock.state()).toBe('unlocked')
    lock.close()
    other.close()
  })

  it('leaves alone the lock that replaced the one it was started for', async () => {
    const name = uniqueDbName('wiped-then-replaced')
    const wrapKey = crypto.subtle.wrapKey.bind(crypto.subtle)
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })

    // A call that was cancelled does not bind the object to a lock that another tab made since
    for (const call of [
      () => new Vault(lock, 'app').generate('ed25519'),
      () => lock.protect({ type: 'password', password: 'correct horse' }),
      () => lock.protect(),
    ]) {
      const replace = async () => {
        vi.restoreAllMocks()
        await lock.wipe()
        await other.protect()
      }
      vi.spyOn(crypto.subtle, 'generateKey').mockImplementationOnce(async (...args) => {
        await replace()
        return crypto.subtle.generateKey(...(args as Parameters<SubtleCrypto['generateKey']>))
      })
      await expect(call()).rejects.toMatchObject({ code: 'cancelled' })
      await other.wipe()
      expect(await lock.state()).toBe('empty')
    }

    // Nor is anything written to the very same lock, had something put it back meanwhile
    await lock.protect({ type: 'password', password: 'correct horse' })
    const header = await readRawHeader(name)
    vi.spyOn(crypto.subtle, 'wrapKey').mockImplementationOnce(async (...args) => {
      await lock.wipe()
      await putRawHeader(name, header)
      return wrapKey(...args)
    })
    await expect(
      lock.addUnlockMethod(
        { type: 'password', password: 'correct horse' },
        { type: 'password', password: 'battery staple' },
      ),
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(await readRawHeader(name)).toEqual(header)
    lock.close()
    other.close()
  })

  it('ends every call whose prompt is open when the lock is wiped', async () => {
    const PASSWORD = { type: 'password', password: 'correct horse' } as const
    const calls: Record<string, (lock: Lock, vault: Vault) => Promise<unknown>> = {
      protect: (lock) => lock.protect(),
      generate: (_, vault) => vault.generate('passkey'),
      add: (_, vault) => vault.add('passkey'),
      addUnlockMethod: (lock) => lock.addUnlockMethod(PASSWORD, { type: 'passkey' }),
      'addUnlockMethod by passkey': (lock) =>
        lock.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' }),
      sign: async (_, vault) => {
        const [key] = (await vault.list()).keys
        return vault.sign(key as KeyInfo<'passkey'>, new Uint8Array(1))
      },
    }
    for (const [call, run] of Object.entries(calls)) {
      const lock = await Lock.open({ name: uniqueDbName(`wipe-prompt-${call}`) })
      const vault = new Vault(lock, 'app')
      await vault.generate('passkey')
      if (call.startsWith('addUnlockMethod')) {
        await lock.protect()
        await lock.addUnlockMethod({ type: 'passkey' }, PASSWORD)
      }
      // The user answers the prompt right after the wipe
      const { create, get } = navigator.credentials
      let prompts = 0
      const wipeFirst =
        <T extends { signal?: AbortSignal }, R>(ask: (options?: T) => Promise<R>) =>
        async (options?: T) => {
          prompts++
          if (prompts === 1) await lock.wipe()
          return ask({ ...options, signal: undefined } as unknown as T)
        }
      navigator.credentials.create = wipeFirst(create.bind(navigator.credentials))
      navigator.credentials.get = wipeFirst(get.bind(navigator.credentials))
      await expect(run(lock, vault), call).rejects.toMatchObject({ code: 'cancelled' })
      Object.assign(navigator.credentials, { create, get })
      expect(prompts, call).toBe(1)
      expect(await lock.state(), call).toBe('empty')
      // The object can start over
      await lock.protect()
      expect(await lock.state(), call).toBe('unlocked')
      lock.close()
    }
  })

  it('names the record that keeps a lock from being protected', async () => {
    const name = uniqueDbName('blocking-record')
    const lock = await Lock.open({ name })
    const key = await new Vault(lock, 'app').generate('ed25519')
    const raw = (await readRawKey(name, 'app', key.id)) as object
    for (const edit of [{ label: 'edited' }, { createdAt: 'yesterday' }]) {
      await putRawKey(name, { ...raw, ...edit })
      await expect(lock.protect()).rejects.toMatchObject({
        code: 'corrupted',
        message: expect.stringContaining(`["app","${key.id}"]`),
      })
    }
    lock.close()
  })

  it('reports a failure to import the wrapping public key as a VaultError', async () => {
    const lock = await Lock.open({ name: uniqueDbName('recipient-import') })
    const origImportKey = crypto.subtle.importKey
    const failing = async (call: () => Promise<unknown>) => {
      Object.defineProperty(crypto.subtle, 'importKey', {
        value: (...args: Parameters<typeof crypto.subtle.importKey>) =>
          args[0] === 'spki'
            ? Promise.reject(new DOMException('no', 'OperationError'))
            : origImportKey.apply(crypto.subtle, args),
        writable: true,
        configurable: true,
      })
      try {
        await expect(call()).rejects.toMatchObject({ code: 'unavailable', retryable: true })
      } finally {
        Reflect.deleteProperty(crypto.subtle, 'importKey')
      }
    }
    await new Vault(lock, 'app').generate('ed25519')
    await failing(() => lock.protect())
    await lock.protect()
    await failing(() => new Vault(lock, 'app').generate('ed25519'))
    lock.close()
  })

  it('asks for strict durability in every writing transaction', async () => {
    const origTx = IDBDatabase.prototype.transaction
    const writes: unknown[] = []
    IDBDatabase.prototype.transaction = function (...args) {
      if (args[1] === 'readwrite') writes.push(args[2])
      return origTx.apply(this, args)
    }
    try {
      const lock = await Lock.open({ name: uniqueDbName('durability') })
      const key = await new Vault(lock, 'app').generate('ed25519')
      await lock.protect()
      await new Vault(lock, 'app').delete(key)
      await lock.wipe()
      lock.close()
    } finally {
      IDBDatabase.prototype.transaction = origTx
    }
    expect(writes).toEqual(Array(4).fill({ durability: 'strict' }))
  })

  it('keeps the pin across malformed header reads and unlocked state across transient IDB errors', async () => {
    const name = uniqueDbName('latch-survives-read-err')
    const tabA = await Lock.open({ name })
    await tabA.protect()
    const tabB = await Lock.open({ name })
    expect(await tabB.state()).toBe('locked')

    const originalHeader = (await readRawHeader(name)) as ProtectedHeader
    const { wrappingPublicKey } = await protectedHeader()
    const swappedHeader = { ...originalHeader, wrappingPublicKey }

    // 1. Swapped header detected -> replaced
    await putRawHeader(name, swappedHeader)
    await expect(tabB.state()).rejects.toMatchObject({ code: 'replaced' })

    // 2. Intervening malformed header causes readHeader() to throw -> must NOT clear the pin,
    //    AND must wipe held secrets in an unlocked tab whether hit via Lock.state() or Vault.list()!
    await putRawHeader(name, { ...originalHeader, extraField: true })
    await expect(tabB.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(new Vault(tabA, 'app').list()).rejects.toMatchObject({ code: 'corrupted' })

    // 3. Restoring the swapped header must STILL fail closed on generate()
    await putRawHeader(name, swappedHeader)
    await expect(new Vault(tabB, 'app').generate('ed25519')).rejects.toMatchObject({
      code: 'replaced',
    })

    // 4. Restore valid header; tabA was locked by the earlier corrupted header read via Vault.list(),
    //    and an in-flight unlock() interrupted by corruption during the prompt also fails closed!
    await putRawHeader(name, originalHeader)
    expect(await tabA.state()).toBe('locked')
    const origImportKey = crypto.subtle.importKey.bind(crypto.subtle)
    let enteredPrfImport!: () => void
    let resumePrfImport!: () => void
    const prfEntered = new Promise<void>((r) => {
      enteredPrfImport = r
    })
    const prfGate = new Promise<void>((r) => {
      resumePrfImport = r
    })
    let pausedPrf = false
    Object.defineProperty(crypto.subtle, 'importKey', {
      value: async (...args: Parameters<typeof crypto.subtle.importKey>) => {
        const res = await origImportKey(...args)
        if (!pausedPrf && args[2] === 'HKDF') {
          pausedPrf = true
          enteredPrfImport()
          await prfGate
        }
        return res
      },
      writable: true,
      configurable: true,
    })
    try {
      const pendingUnlock = tabA.unlock()
      await prfEntered
      await putRawHeader(name, { ...originalHeader, extraField: true })
      await expect(tabA.state()).rejects.toMatchObject({ code: 'corrupted' })
      await putRawHeader(name, originalHeader)
      resumePrfImport()
      await expect(pendingUnlock).rejects.toMatchObject({ code: 'corrupted' })
      expect(await tabA.state()).toBe('locked')
    } finally {
      Object.defineProperty(crypto.subtle, 'importKey', {
        value: origImportKey,
        writable: true,
        configurable: true,
      })
    }

    await tabA.unlock()
    expect(await tabA.state()).toBe('unlocked')
    // Inject a transient IDB failure on state() -> transient error must keep tabA unlocked!
    const origTx = IDBDatabase.prototype.transaction
    let injected = false
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      if (!injected) {
        injected = true
        throw new DOMException('Transient IDB hiccup', 'UnknownError')
      }
      return origTx.apply(this, args)
    }
    try {
      await expect(tabA.state()).rejects.toMatchObject({ code: 'unavailable', retryable: true })
    } finally {
      IDBDatabase.prototype.transaction = origTx
    }
    expect(await tabA.state()).toBe('unlocked')

    // 5. A database replaced with a storeless one is corrupted and locks; the pinned header coming
    //    back is fine
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1)
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await expect(tabA.state()).rejects.toMatchObject({ code: 'corrupted' })
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta').put(originalHeader, 'header')
        req.result.createObjectStore('keys', { keyPath: ['vault', 'id'] })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    expect(await tabA.state()).toBe('locked')

    tabA.close()
    tabB.close()
  })

  it('prevents stale unlock() completions from clobbering newer unlocks or surviving wipes, classifies transient header unwrap errors as unavailable, and wipes PRF on rejected UV', async () => {
    const name = uniqueDbName('stale-unlock-races')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    await vault.generate('ed25519')
    await lock.protect()
    lock.lock()

    // 1. Stale unlock1 delayed during unwrapKey; lock() + unlock2 completes; releasing unlock1 must keep lock UNLOCKED
    const origUnwrap = crypto.subtle.unwrapKey.bind(crypto.subtle)
    let releaseFirstUnwrap!: () => void
    let firstUnwrapEntered!: () => void
    const firstEntered = new Promise<void>((r) => {
      firstUnwrapEntered = r
    })
    const firstGate = new Promise<void>((r) => {
      releaseFirstUnwrap = r
    })
    let unwrapCount = 0
    Object.defineProperty(crypto.subtle, 'unwrapKey', {
      value: async (...args: Parameters<typeof crypto.subtle.unwrapKey>) => {
        unwrapCount += 1
        if (unwrapCount === 1) {
          firstUnwrapEntered()
          await firstGate
        }
        return origUnwrap(...args)
      },
      writable: true,
      configurable: true,
    })
    try {
      const unlock1 = lock.unlock()
      await firstEntered
      lock.lock()
      await lock.unlock()
      expect(await lock.state()).toBe('unlocked')
      releaseFirstUnwrap()
      await expect(unlock1).rejects.toMatchObject({ code: 'cancelled' })
      expect(await lock.state()).toBe('unlocked')
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 2. Stale unlock delayed during unwrapKey while wipe() + protect() run -> rejects, leaves new protect unlocked
    lock.lock()
    let releaseWipeUnwrap!: () => void
    let wipeUnwrapEntered!: () => void
    const wipeEntered = new Promise<void>((r) => {
      wipeUnwrapEntered = r
    })
    const wipeGate = new Promise<void>((r) => {
      releaseWipeUnwrap = r
    })
    let blockedOnce = false
    Object.defineProperty(crypto.subtle, 'unwrapKey', {
      value: async (...args: Parameters<typeof crypto.subtle.unwrapKey>) => {
        if (!blockedOnce) {
          blockedOnce = true
          wipeUnwrapEntered()
          await wipeGate
        }
        return origUnwrap(...args)
      },
      writable: true,
      configurable: true,
    })
    try {
      const staleUnlock = lock.unlock()
      await wipeEntered
      await lock.wipe()
      await lock.protect()
      expect(await lock.state()).toBe('unlocked')
      releaseWipeUnwrap()
      await expect(staleUnlock).rejects.toMatchObject({ code: 'cancelled' })
      expect(await lock.state()).toBe('unlocked')
      // Nor is the passkey of the wiped lock taken for that of the new one
      const vault = new Vault(lock, 'after')
      const key = await vault.add('passkey', { unlock: lock })
      expect(key.credentialId).toEqual(webauthn.credentials.at(-1)!.id)
      await vault.delete(key)
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 3. Transient UnknownError during protected header unwrap -> retryable unavailable (NOT corrupted)
    lock.lock()
    let injectedUnwrap = false
    Object.defineProperty(crypto.subtle, 'unwrapKey', {
      value: async (...args: Parameters<typeof crypto.subtle.unwrapKey>) => {
        if (!injectedUnwrap) {
          injectedUnwrap = true
          throw new DOMException('Transient unwrap failure', 'UnknownError')
        }
        return origUnwrap(...args)
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(lock.unlock()).rejects.toMatchObject({ code: 'unavailable', retryable: true })
      await lock.unlock()
      expect(await lock.state()).toBe('unlocked')
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 4. Missing UV rejects AND wipes returned PRF buffer bytes
    lock.lock()
    const prfBytes = new Uint8Array(32).fill(0xab)
    webauthn.config.userVerified = false
    webauthn.config.prfResultOverride = { value: prfBytes }
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    expect(prfBytes.every((b) => b === 0)).toBe(true)
    webauthn.config.userVerified = true
    webauthn.config.prfResultOverride = undefined

    lock.close()
  })

  it('fails protect() on a record that does not decrypt, without writing anything', async () => {
    const name2 = uniqueDbName('protect-batch-drain')
    const v2 = await Lock.open({ name: name2 })
    const s2 = new Vault(v2, 'app')
    const keys = await Promise.all([
      s2.generate('ed25519'),
      s2.generate('secp256k1'),
      s2.generate('ml-dsa-65'),
      s2.generate('ed25519'),
    ])
    const rawFirst = (await readRawKey(name2, 'app', keys[0]!.id)) as {
      sealed: { ciphertext: Uint8Array }
    }
    const corruptedFirst = structuredClone(rawFirst)
    corruptedFirst.sealed.ciphertext[0] = (corruptedFirst.sealed.ciphertext[0] ?? 0) ^ 0xff
    await putRawKey(name2, corruptedFirst)
    await expect(v2.protect()).rejects.toMatchObject({ code: 'corrupted', retryable: false })
    expect(await v2.state()).toBe('unprotected')
    v2.close()
  })

  it('prevents cold-cache lock() races with unlock()/protect(), caches credentialId on raced protect(), and checks 0-key corrupt headers', async () => {
    // 1. Cold-cache unlock() raced with synchronous lock() -> must stay locked
    const name1 = uniqueDbName('cold-unlock-lock-race')
    const tabA = await Lock.open({ name: name1 })
    const tabB = await Lock.open({ name: name1 })
    await tabA.protect()
    const pendingUnlock = tabB.unlock()
    tabB.lock()
    await expect(pendingUnlock).rejects.toMatchObject({ code: 'cancelled' })
    expect(await tabB.state()).toBe('locked')
    tabA.close()
    tabB.close()

    // 2. lock() during protect() must still record credentialId so a second protect() creates 0 orphan passkeys
    const name2 = uniqueDbName('protect-lock-caches-cred')
    const v2 = await Lock.open({ name: name2 })
    webauthn.config.onCreate = () => {
      v2.lock()
    }
    await v2.protect()
    webauthn.config.onCreate = undefined
    const createsBefore = webauthn.createCalls
    await expect(v2.protect()).rejects.toMatchObject({ code: 'protected' })
    expect(webauthn.createCalls).toBe(createsBefore)
    v2.close()

    // 3. 0-key unprotected lock with a malformed header must fail closed on protect()
    const name3 = uniqueDbName('zero-key-corrupt-protect')
    const v3 = await Lock.open({ name: name3 })
    const k3 = await new Vault(v3, 'app').generate('ed25519')
    await new Vault(v3, 'app').delete(k3)
    const rawHeader3 = (await readRawHeader(name3)) as object
    await putRawHeader(name3, { ...rawHeader3, id: new Uint8Array(15) })
    await expect(v3.protect()).rejects.toMatchObject({ code: 'corrupted' })
    v3.close()
  })

  it('refreshes cold credential cache on cross-tab protect() followed by unlock()', async () => {
    const name = uniqueDbName('cold-cache-unlock')
    const tabA = await Lock.open({ name })
    // tabB opens BEFORE tabA protects, so tabB has no cached credentialId yet
    const tabB = await Lock.open({ name })
    await new Vault(tabA, 'app').generate('ed25519')
    await tabA.protect()

    // Calling unlock() directly on tabB (without calling tabB.state() first) must refresh and succeed
    await tabB.unlock()
    expect(await tabB.state()).toBe('unlocked')

    tabA.close()
    tabB.close()
  })

  it('prevents in-flight unlock() and protect() from reviving state after lock() or close()', async () => {
    const name = uniqueDbName('lock-close-race')
    const lock = await Lock.open({ name })
    await lock.protect()
    lock.lock()

    // 1. lock() while unlock() prompt is in flight -> must stay locked after unlock() settles
    webauthn.config.onGet = () => {
      lock.lock()
    }
    await expect(lock.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    webauthn.config.onGet = undefined
    expect(await lock.state()).toBe('locked')

    // 2. close() while unlock() prompt is in flight -> must reject with InvalidStateError
    webauthn.config.onGet = () => {
      lock.close()
    }
    await expect(lock.unlock()).rejects.toMatchObject({ name: 'InvalidStateError' })
    webauthn.config.onGet = undefined

    // 3. lock() while protect() is in flight -> lock protects in storage, caller stays locked
    const name2 = uniqueDbName('protect-lock-race')
    const v2 = await Lock.open({ name: name2 })
    await new Vault(v2, 'app').generate('ed25519')
    webauthn.config.onCreate = () => {
      v2.lock()
    }
    await v2.protect()
    webauthn.config.onCreate = undefined
    expect(await v2.state()).toBe('locked')

    // 4. close() while protect() is in flight -> rejects with InvalidStateError
    const name3 = uniqueDbName('protect-close-race')
    const v3 = await Lock.open({ name: name3 })
    webauthn.config.onCreate = () => {
      v3.close()
    }
    await expect(v3.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
    webauthn.config.onCreate = undefined
    v2.close()
  })

  it('asks an unlocked tab to reopen when another tab wipes and re-protects', async () => {
    const name = uniqueDbName('reprotect')
    const tabA = await Lock.open({ name })
    const tabB = await Lock.open({ name })
    await tabA.protect()
    expect(await tabA.state()).toBe('unlocked')

    // Tab B legitimately wipes and creates a new protected lock with a new unlock passkey
    await tabB.wipe()
    await tabB.protect()

    // Tab A cannot tell this from an attack, so it asks for a reopen instead of following
    await expect(tabA.state()).rejects.toMatchObject({ code: 'replaced' })
    const reopened = await Lock.open({ name })
    expect(await reopened.state()).toBe('locked')
    await reopened.unlock()
    expect(await reopened.state()).toBe('unlocked')
    reopened.close()

    tabA.close()
    tabB.close()
  })

  it('fails unlock() with unprotected and zero prompts on empty/unprotected lock, and classifies stale credential cancel as replaced', async () => {
    const name = uniqueDbName('unlock-edge')
    const tabA = await Lock.open({ name })
    const tabB = await Lock.open({ name })

    // Empty lock -> unprotected with 0 prompts
    await expect(tabA.unlock()).rejects.toMatchObject({ code: 'unprotected' })
    expect(webauthn.getCalls).toBe(0)

    // Unprotected lock -> unprotected with 0 prompts
    await new Vault(tabA, 'app').generate('ed25519')
    await expect(tabA.unlock()).rejects.toMatchObject({ code: 'unprotected' })
    expect(webauthn.getCalls).toBe(0)

    // Protect in tabA, refresh tabB so it caches credentialId, then tabA wipes while tabB's prompt cancels -> replaced!
    await tabA.protect()
    expect(await tabB.state()).toBe('locked')
    await tabA.wipe()
    webauthn.config.nextGetError = new DOMException('Cancelled', 'NotAllowedError')
    await expect(tabB.unlock()).rejects.toMatchObject({ code: 'replaced' })

    tabA.close()
    tabB.close()
  })

  it('enforces the pin inside tryProtect() readwrite commit against mid-flight header downgrade', async () => {
    const name = uniqueDbName('protect-commit-tamper')
    const lock = await Lock.open({ name })
    await new Vault(lock, 'app').generate('ed25519')
    const hUnprot = await readRawHeader(name)
    const other = uniqueDbName('protect-commit-other')
    const attacker = await Lock.open({ name: other })
    await attacker.protect()
    const fakeProtHeader = await readRawHeader(other)
    attacker.close()

    const origGenKey = crypto.subtle.generateKey.bind(crypto.subtle)
    let entered!: () => void
    let resume!: () => void
    const enteredP = new Promise<void>((r) => {
      entered = r
    })
    const gateP = new Promise<void>((r) => {
      resume = r
    })
    let paused = false
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: async (...args: Parameters<typeof crypto.subtle.generateKey>) => {
        const alg = args[0] as { name?: string }
        if (!paused && alg.name === 'ECDH' && args[1] === true) {
          paused = true
          entered()
          await gateP
        }
        return origGenKey(...args)
      },
      writable: true,
      configurable: true,
    })

    try {
      const pendingProtect = lock.protect()
      await enteredP
      // Adversary installs a protected header (pinned by state()), then downgrades back to hUnprot
      await putRawHeader(name, fakeProtHeader)
      expect(await lock.state()).toBe('locked')
      await putRawHeader(name, hUnprot)
      resume()
      await expect(pendingProtect).rejects.toMatchObject({ code: 'replaced' })
      await expect(lock.state()).rejects.toMatchObject({ code: 'replaced' })
      expect(await readRawHeader(name)).toMatchObject({ kind: 'none' })
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGenKey,
        writable: true,
        configurable: true,
      })
      lock.close()
    }
  })

  it('never starts WebAuthn prompts or misclassifies sign() as locked after close() races an intermediate read', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 1. Lock.protect() after a remote wipe -> 0 orphan passkeys created
    {
      const name = uniqueDbName('protect-after-remote-wipe')
      const tabA = await Lock.open({ name })
      const tabB = await Lock.open({ name })
      await tabA.protect()
      expect(await tabB.state()).toBe('locked')
      await tabA.wipe()
      const createsBefore = webauthn.createCalls
      await expect(tabB.protect()).rejects.toMatchObject({ code: 'replaced' })
      expect(webauthn.createCalls).toBe(createsBefore)
      tabA.close()
      tabB.close()
    }

    // 2. Vault.add('passkey') key lookup racing close() -> 0 second prompts started
    {
      const name = uniqueDbName('close-add-passkey')
      const tabA = await Lock.open({ name })
      await new Vault(tabA, 'app').generate('passkey')
      await tabA.wipe()
      const tabB = await Lock.open({ name })
      const getsBefore = webauthn.getCalls
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readonly') {
          hooked = true
          tx.addEventListener('complete', () => tabB.close())
        }
        return tx
      }
      try {
        await expect(new Vault(tabB, 'app').add('passkey')).rejects.toMatchObject({
          name: 'InvalidStateError',
        })
        expect(webauthn.getCalls - getsBefore).toBe(1)
      } finally {
        IDBDatabase.prototype.transaction = origTx
        tabA.close()
        tabB.close()
      }
    }

    // 3. Cold Lock.unlock() header read racing close() -> 0 unlock prompts started
    {
      const name = uniqueDbName('close-cold-unlock')
      const tabA = await Lock.open({ name })
      const tabB = await Lock.open({ name })
      await tabA.protect()
      const getsBefore = webauthn.getCalls
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readonly') {
          hooked = true
          tx.addEventListener('complete', () => tabB.close())
        }
        return tx
      }
      try {
        await expect(tabB.unlock()).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(webauthn.getCalls).toBe(getsBefore)
      } finally {
        IDBDatabase.prototype.transaction = origTx
        tabA.close()
        tabB.close()
      }
    }

    // 4. Vault.sign(sealed) racing close() right before the private key is used -> InvalidStateError (not locked)
    {
      const name = uniqueDbName('close-sign-race')
      const lock = await Lock.open({ name })
      await lock.protect()
      const vault = new Vault(lock, 'app')
      const key = await vault.generate('ed25519')
      const origOpenFor = Unlock.prototype.openFor
      let hooked = false
      Unlock.prototype.openFor = function (header) {
        if (!hooked) {
          hooked = true
          lock.close()
        }
        return origOpenFor.call(this, header)
      }
      try {
        await expect(vault.sign(key, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
          name: 'InvalidStateError',
        })
        expect(hooked).toBe(true)
      } finally {
        Unlock.prototype.openFor = origOpenFor
        lock.close()
      }
    }

    // 6. Two-step protect() and secondPrompt() focus-wait must never fire a 2nd prompt after close()
    {
      webauthn.config.prfMode = 'two-step'
      const name = uniqueDbName('close-two-step-protect')
      const lock = await Lock.open({ name })
      const getsBefore = webauthn.getCalls
      const pending = lock.protect()
      lock.close()
      await expect(pending).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(webauthn.getCalls).toBe(getsBefore)
      webauthn.config.prfMode = 'inline'
    }
    {
      const name = uniqueDbName('close-add-focus-wait')
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      await vault.generate('passkey')
      await lock.wipe()
      const focusRegistered = new Promise<void>((resolve) => {
        Object.defineProperty(globalThis, 'window', {
          value: {
            addEventListener: () => resolve(),
            removeEventListener: () => {},
          },
          writable: true,
          configurable: true,
        })
      })
      Object.defineProperty(globalThis, 'document', {
        value: { hasFocus: () => false },
        writable: true,
        configurable: true,
      })
      const getsBefore = webauthn.getCalls
      try {
        const pending = vault.add('passkey')
        await focusRegistered
        // Rejects at once rather than when the wait for focus ends
        const closedAt = performance.now()
        lock.close()
        await expect(pending).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(performance.now() - closedAt).toBeLessThan(1000)
        expect(webauthn.getCalls - getsBefore).toBe(1)
      } finally {
        delete (globalThis as Record<string, unknown>).document
        delete (globalThis as Record<string, unknown>).window
      }
    }
  })

  it('aborts tampered reads and pre-write mutations cleanly when close() races in-flight transactions', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 7. close() racing inside an in-flight readwrite/readonly tx on a tampered lock must fail closed
    //    with InvalidStateError and abort deletion rather than bypassing the pin
    {
      const name = uniqueDbName('close-mid-tx-tamper')
      const lock = await Lock.open({ name })
      await lock.protect()
      const vault = new Vault(lock, 'app')
      const key = await vault.generate('ed25519')
      const { wrappingPublicKey } = await protectedHeader()
      await putRawHeader(name, { ...((await readRawHeader(name)) as object), wrappingPublicKey })
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          hooked = true
          queueMicrotask(() => lock.close())
        }
        return tx
      }
      try {
        await expect(vault.delete(key)).rejects.toMatchObject({ name: 'InvalidStateError' })
        // Deletion MUST have aborted inside the transaction (key still in storage)
        expect(await readRawKey(name, 'app', key.id)).toBeDefined()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }
    {
      const name = uniqueDbName('close-mid-readonly-tamper')
      const lock = await Lock.open({ name })
      await lock.protect()
      const { wrappingPublicKey } = await protectedHeader()
      await putRawHeader(name, { ...((await readRawHeader(name)) as object), wrappingPublicKey })
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readonly') {
          hooked = true
          queueMicrotask(() => lock.close())
        }
        return tx
      }
      try {
        await expect(lock.state()).rejects.toMatchObject({ name: 'InvalidStateError' })
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }

    // 8. close() during tryProtect()'s readwrite key-snapshot read aborts before writing header
    {
      const name = uniqueDbName('close-protect-rw-getall')
      const lock = await Lock.open({ name })
      await new Vault(lock, 'app').generate('ed25519')
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          const origStore = tx.objectStore.bind(tx)
          tx.objectStore = (storeName: string) => {
            const store = origStore(storeName)
            if (storeName === KEYS_STORE) {
              const origGetAllKeys = store.getAllKeys.bind(store)
              store.getAllKeys = (...keysArgs: Parameters<IDBObjectStore['getAllKeys']>) => {
                const req = origGetAllKeys(...keysArgs)
                if (!hooked) {
                  hooked = true
                  queueMicrotask(() => lock.close())
                }
                return req
              }
            }
            return store
          }
        }
        return tx
      }
      try {
        await expect(lock.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        expect(await readRawHeader(name)).toMatchObject({ kind: 'none' })
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }

    // 9. Pre-write close guards in Vault.delete() and Vault.#store() abort before mutating IDB
    {
      const name = uniqueDbName('close-prewrite-delete')
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const key = await vault.generate('ed25519')
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          const origStore = tx.objectStore.bind(tx)
          tx.objectStore = (storeName: string) => {
            const store = origStore(storeName)
            if (storeName === KEYS_STORE) {
              const origCount = store.count.bind(store)
              store.count = (query) => {
                const req = origCount(query)
                req.addEventListener('success', () => {
                  if (!hooked) {
                    hooked = true
                    lock.close()
                  }
                })
                return req
              }
            }
            return store
          }
        }
        return tx
      }
      try {
        await expect(vault.delete(key)).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        expect(await readRawKey(name, 'app', key.id)).toBeDefined()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }
    {
      const name = uniqueDbName('close-prewrite-add')
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const existing = await vault.generate('ed25519')
      const pk = await vault.generate('passkey')
      await vault.delete(pk)
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          const origStore = tx.objectStore.bind(tx)
          tx.objectStore = (storeName: string) => {
            const store = origStore(storeName)
            if (storeName === KEYS_STORE) {
              const origGet = store.get.bind(store)
              store.get = (query) => {
                const req = origGet(query)
                req.addEventListener('success', () => {
                  if (!hooked) {
                    hooked = true
                    lock.close()
                  }
                })
                return req
              }
            }
            return store
          }
        }
        return tx
      }
      try {
        await expect(vault.add('passkey')).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        const reopened = await Lock.open({ name })
        const list = (await new Vault(reopened, 'app').list()).keys
        expect(list).toHaveLength(1)
        expect(list[0]?.id).toBe(existing.id)
        reopened.close()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }
  })

  it('preserves committed writes, post-read close guards, and single-read passkey credentialId', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 10. close() firing on readwrite tx completion must resolve committed writes (protect, wipe, delete, generate)
    for (const op of ['protect', 'wipe', 'delete', 'generate'] as const) {
      const name = uniqueDbName(`close-postcommit-${op}`)
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const initialKey = await vault.generate('ed25519')
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          hooked = true
          tx.addEventListener('complete', () => lock.close())
        }
        return tx
      }
      try {
        if (op === 'protect') await lock.protect()
        else if (op === 'wipe') await lock.wipe()
        else if (op === 'delete') await vault.delete(initialKey)
        else await vault.generate('ed25519')
        expect(hooked).toBe(true)
        const reopened = await Lock.open({ name })
        if (op === 'protect') expect(await reopened.state()).toBe('locked')
        else if (op === 'wipe') expect(await reopened.state()).toBe('empty')
        else if (op === 'delete')
          expect((await new Vault(reopened, 'app').list()).keys).toHaveLength(0)
        else expect((await new Vault(reopened, 'app').list()).keys).toHaveLength(2)
        reopened.close()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        lock.close()
      }
    }

    // 11. close() right after the header read or its transaction settles must throw InvalidStateError (never locked/protected/not-found)
    {
      const origTransact = Unlock.prototype.transact
      const scenarios = [
        'state',
        'protect-cached',
        'unlock-cold',
        'unlock-post-prompt',
        'unlock-cancel-replace',
      ] as const
      for (const [scenario, committed] of scenarios.flatMap((scenario) => [
        [scenario, false] as const,
        [scenario, true] as const,
      ])) {
        const name = uniqueDbName(`close-after-readheader-${scenario}`)
        const setup = await Lock.open({ name })
        if (scenario !== 'unlock-cold') await setup.protect()
        const lock = await Lock.open({ name })
        if (scenario === 'state' || scenario === 'protect-cached') {
          await lock.state() // populate cached observed header
        } else if (scenario === 'unlock-post-prompt' || scenario === 'unlock-cancel-replace') {
          await lock.state() // warm credential cache
        }
        const targetCalls = 1
        let seenCalls = 0
        if (scenario === 'unlock-cancel-replace') {
          webauthn.config.nextGetError = new DOMException('Cancelled', 'NotAllowedError')
        }
        Unlock.prototype.transact = function (mode, body) {
          return origTransact.call(this, mode, (tx, header) => {
            seenCalls += 1
            if (seenCalls === targetCalls) {
              if (committed) tx.addEventListener('complete', () => lock.close())
              else lock.close()
            }
            return body(tx, header)
          }) as ReturnType<typeof body>
        }
        try {
          const call =
            scenario === 'state'
              ? lock.state()
              : scenario === 'protect-cached'
                ? lock.protect()
                : lock.unlock()
          await expect(call).rejects.toMatchObject({ name: 'InvalidStateError' })
          expect(seenCalls).toBe(targetCalls)
        } finally {
          Unlock.prototype.transact = origTransact
          webauthn.config.nextGetError = undefined
          setup.close()
          lock.close()
        }
      }
    }

    // 13a. Vault.sign(passkey) reads credentialId once before the close() guard so a closing getter never prompts
    {
      const name = uniqueDbName('close-passkey-getter')
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const pk = await vault.generate('passkey')
      let reads = 0
      const getsBefore = webauthn.getCalls
      const trickyRef = {
        ...pk,
        get credentialId() {
          reads += 1
          lock.close()
          return pk.credentialId
        },
      }
      await expect(vault.sign(trickyRef, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
      expect(reads).toBe(1)
      expect(webauthn.getCalls).toBe(getsBefore)
      lock.close()
    }

    // 13b. Successful Vault.sign(passkey) must read credentialId at most once (throwing on 2nd access catches duplicate reads)
    {
      const name = uniqueDbName('single-read-passkey-sign')
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, 'app')
      const pk = await vault.generate('passkey')
      let reads = 0
      const onceRef = {
        ...pk,
        get credentialId() {
          reads += 1
          if (reads > 1) throw new Error('duplicate credentialId getter read')
          return pk.credentialId
        },
      }
      const sig = await vault.sign(onceRef, new Uint8Array([4, 5, 6]))
      expect(sig.type).toBe('passkey')
      expect(reads).toBe(1)
      lock.close()
    }
  })

  it('rejects with InvalidStateError rather than unavailable when close() races the final conflicting protect() attempt', async () => {
    const origTx = IDBDatabase.prototype.transaction
    const name = uniqueDbName('close-final-conflict-protect')
    const tabA = await Lock.open({ name })
    const tabB = await Lock.open({ name })
    const k1 = await new Vault(tabA, 'app').generate('ed25519')
    const k2 = await new Vault(tabA, 'app').generate('ed25519')
    const k3 = await new Vault(tabA, 'app').generate('ed25519')
    const keysToMutate = [k1, k2, k3]

    let rwAttempt = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName: string) => {
          const store = origStore(storeName)
          if (storeName === KEYS_STORE) {
            const origGetAllKeys = store.getAllKeys.bind(store)
            store.getAllKeys = (...keysArgs: Parameters<IDBObjectStore['getAllKeys']>) => {
              // Delete a key before `getAllKeys` reads the store so every readwrite attempt sees a
              // snapshot mismatch ('changed'), and close tabB on the 3rd (final) attempt.
              const victim = keysToMutate[rwAttempt]
              rwAttempt += 1
              if (victim) {
                store.delete(['app', victim.id])
              }
              if (rwAttempt === 3) {
                tabB.close()
              }
              return origGetAllKeys(...keysArgs)
            }
          }
          return store
        }
      }
      return tx
    }

    try {
      await expect(tabB.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(rwAttempt).toBe(3)
    } finally {
      IDBDatabase.prototype.transaction = origTx
      tabA.close()
      tabB.close()
    }
  })

  it('rejects with InvalidStateError when close() runs after tryProtect() exhausts its final attempt', async () => {
    const origTx = IDBDatabase.prototype.transaction
    const name = uniqueDbName('close-after-final-tryprotect')
    const tabA = await Lock.open({ name })
    const tabB = await Lock.open({ name })
    const k1 = await new Vault(tabA, 'app').generate('ed25519')
    const k2 = await new Vault(tabA, 'app').generate('ed25519')
    const k3 = await new Vault(tabA, 'app').generate('ed25519')
    const keysToMutate = [k1, k2, k3]

    let rwAttempt = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName: string) => {
          const store = origStore(storeName)
          if (storeName === KEYS_STORE) {
            const origGetAllKeys = store.getAllKeys.bind(store)
            store.getAllKeys = (...keysArgs: Parameters<IDBObjectStore['getAllKeys']>) => {
              const victim = keysToMutate[rwAttempt]
              rwAttempt += 1
              if (victim) {
                store.delete(['app', victim.id])
              }
              if (rwAttempt === 3) {
                // Close after the last attempt found the keys changed, right before `protectLock()`
                // gives up.
                tx.addEventListener('complete', () => {
                  void Promise.resolve()
                    .then(() => {})
                    .then(() => {})
                    .then(() => {})
                    .then(() => {
                      tabB.close()
                    })
                })
              }
              return origGetAllKeys(...keysArgs)
            }
          }
          return store
        }
      }
      return tx
    }

    try {
      await expect(tabB.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(rwAttempt).toBe(3)
    } finally {
      IDBDatabase.prototype.transaction = origTx
      tabA.close()
      tabB.close()
    }
  })

  it('rejects with InvalidStateError when close() runs after generate() exhausts its final retry attempt', async () => {
    const origTx = IDBDatabase.prototype.transaction
    const name = uniqueDbName('close-after-final-generate-retry')
    const tabA = await Lock.open({ name })
    const tabB = await Lock.open({ name })

    // Capture two real unprotected headers, so every readwrite attempt finds another one than it
    // sealed the key to.
    await new Vault(tabA, 'app').generate('ed25519')
    const hdr1 = await readRawHeader(name)
    await tabA.wipe()
    await new Vault(tabA, 'app').generate('ed25519')
    const hdr2 = await readRawHeader(name)
    const alternatingHeaders = [hdr1, hdr2, hdr1]

    let rwAttempt = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName: string) => {
          const store = origStore(storeName)
          if (storeName === META_STORE) {
            const origGet = store.get.bind(store)
            store.get = (...getArgs: Parameters<IDBObjectStore['get']>) => {
              const replacement = alternatingHeaders[rwAttempt]
              rwAttempt += 1
              if (replacement !== undefined) {
                store.put(replacement, 'header')
              }
              if (rwAttempt === 3) {
                // Close after the last attempt found the header changed, right before `#store()`
                // gives up.
                tx.addEventListener('complete', () => {
                  void Promise.resolve()
                    .then(() => {})
                    .then(() => {})
                    .then(() => {})
                    .then(() => {
                      tabB.close()
                    })
                })
              }
              return origGet(...getArgs)
            }
          }
          return store
        }
      }
      return tx
    }

    try {
      await expect(new Vault(tabB, 'app').generate('ed25519')).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
      expect(rwAttempt).toBe(3)
    } finally {
      IDBDatabase.prototype.transaction = origTx
      tabA.close()
      tabB.close()
    }
  })
})
