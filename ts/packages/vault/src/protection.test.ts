import { ed25519 } from '@noble/curves/ed25519.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyBytes, equalBytes } from './bytes.js'
import { Vault, VaultError } from './index.js'
import { generateWrappingKeyPair } from './seal.js'
import { KEYS_STORE, META_STORE } from './storage.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  putRawHeader,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
  withRawStore,
} from './test-helpers.js'
import type { HeaderRecord } from './types.js'
import { Unlock } from './unlock.js'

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

  it('reports protectionSupport without prompting or writing storage', async () => {
    webauthn.config.clientCapabilityPrf = true
    expect(await Vault.protectionSupport()).toBe('unknown')
    expect(webauthn.createCalls).toBe(0)
    expect(webauthn.getCalls).toBe(0)

    webauthn.config.clientCapabilityPrf = false
    expect(await Vault.protectionSupport()).toBe('unsupported')

    // Missing WebAuthn entirely -> unsupported
    webauthn.uninstall()
    expect(await Vault.protectionSupport()).toBe('unsupported')
    webauthn.install()
  })

  it('upgrades a populated vault atomically, rotates both PQ+P-256 wrapping keys, and isolates unlock per context', async () => {
    const name = uniqueDbName('protect-upgrade')
    const vault = await Vault.open({ name })
    const scope = vault.scope('wallet')

    const edKey = await scope.generate('ed25519', { label: 'Ed' })
    const secpKey = await scope.generate('secp256k1', { label: 'Secp' })
    const pqKey = await scope.generate('ml-dsa-65', { label: 'PQ' })
    const passkeyKey = await scope.generate('passkey', { label: 'Hardware' })

    const oldHeader = (await readRawHeader(name)) as {
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
    }

    // Verify protect() starts credentials.create() synchronously before first await (gesture-safe)
    const beforeCreate = webauthn.createCalls
    const protectPromise = vault.protect()
    expect(webauthn.createCalls).toBe(beforeCreate + 1)
    await protectPromise

    expect(await vault.state()).toBe('unlocked')
    const newHeader = (await readRawHeader(name)) as {
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: { kind: string; credentialId: Uint8Array }
    }
    expect(newHeader.protection.kind).toBe('passkey')
    // Both classical P-256 and post-quantum ML-KEM-768 wrapping keys rotated on protect()
    expect(equalBytes(newHeader.wrappingPublicKey.p256, oldHeader.wrappingPublicKey.p256)).toBe(
      false,
    )
    expect(
      equalBytes(newHeader.wrappingPublicKey.mlKem768, oldHeader.wrappingPublicKey.mlKem768),
    ).toBe(false)

    // Unlocked context signs all sealed keys without additional prompts
    const msg = new TextEncoder().encode('post-protect')
    const getsBefore = webauthn.getCalls
    const edSig = await scope.sign(edKey, msg)
    const secpSig = await scope.sign(secpKey, msg)
    const pqSig = await scope.sign(pqKey, msg)
    expect(webauthn.getCalls).toBe(getsBefore)
    expect(ed25519.verify(edSig.bytes, msg, edKey.publicKey, { zip215: false })).toBe(true)
    expect(secpSig.bytes).toHaveLength(64)
    expect(ml_dsa65.verify(pqSig.bytes, msg, pqKey.publicKey)).toBe(true)

    // Passkey key still prompts on sign even while vault is unlocked
    await scope.sign(passkeyKey, msg)
    expect(webauthn.getCalls).toBe(getsBefore + 1)

    // Second context opens locked (unlocked state is never persisted or shared)
    const otherTab = await Vault.open({ name })
    expect(await otherTab.state()).toBe('locked')
    const otherScope = otherTab.scope('wallet')

    // Cheap to add while locked: generating sealed keys needs zero prompts or unlock!
    const lockedGenerated = await otherScope.generate('ml-dsa-65', { label: 'Added While Locked' })
    expect(webauthn.createCalls).toBe(beforeCreate + 1)
    expect(await otherScope.list()).toHaveLength(5)

    // Signing sealed keys while locked fails with `locked`
    await expect(otherScope.sign(lockedGenerated, msg)).rejects.toMatchObject({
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
    const lockedSig = await otherScope.sign(lockedGenerated, msg)
    expect(ml_dsa65.verify(lockedSig.bytes, msg, lockedGenerated.publicKey)).toBe(true)
    expect(webauthn.getCalls).toBe(getsBeforeUnlock + 1)

    // lock() re-locks only this context
    otherTab.lock()
    expect(await otherTab.state()).toBe('locked')
    expect(await vault.state()).toBe('unlocked')

    vault.close()
    otherTab.close()
  })

  it('supports two-step PRF (hmac-secret security keys) and Safari 27.2 omitted getPublicKey()', async () => {
    webauthn.config.prfMode = 'two-step'
    webauthn.config.omitPublicKeyOnCreateWithExtensions = true

    const name = uniqueDbName('two-step-prf')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ed25519')

    await vault.protect()
    expect(webauthn.createCalls).toBe(1)
    expect(webauthn.getCalls).toBe(1)
    expect(await vault.state()).toBe('unlocked')

    // Subsequent unlock takes exactly 1 prompt
    vault.lock()
    await vault.unlock()
    expect(webauthn.getCalls).toBe(2)
    expect((await scope.sign(key, new Uint8Array([1, 2, 3]))).bytes).toHaveLength(64)
    vault.close()
  })

  it('can protect an empty vault directly and rejects protecting an already-protected vault', async () => {
    const name = uniqueDbName('protect-empty')
    const vault = await Vault.open({ name })
    expect(await vault.state()).toBe('empty')

    await vault.protect()
    expect(await vault.state()).toBe('unlocked')

    const createsBefore = webauthn.createCalls
    await expect(vault.protect()).rejects.toMatchObject({ code: 'protected', retryable: false })
    expect(webauthn.createCalls).toBe(createsBefore)
    vault.close()
  })

  it('leaves the vault unchanged when protect() fails due to unsupported PRF, malformed PRF, missing UV, or cancel', async () => {
    const name = uniqueDbName('protect-fail')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('secp256k1')

    webauthn.config.prfMode = 'unsupported'
    await expect(vault.protect()).rejects.toMatchObject({ code: 'unsupported' })
    expect(await vault.state()).toBe('unprotected')

    // Malformed / wrong-length PRF outputs must fail closed as unsupported (never zero-fill HKDF)
    webauthn.config.prfMode = 'inline'
    for (const badPrf of [{}, 'not-bytes', new Uint8Array(16)]) {
      webauthn.config.prfResultOverride = { value: badPrf }
      await expect(vault.protect()).rejects.toMatchObject({ code: 'unsupported' })
      expect(await vault.state()).toBe('unprotected')
    }
    webauthn.config.prfResultOverride = undefined

    webauthn.config.nextCreateError = new DOMException('User declined', 'NotAllowedError')
    await expect(vault.protect()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await vault.state()).toBe('unprotected')

    // Missing UV on inline create() -> caught in attestation data
    webauthn.config.prfMode = 'inline'
    webauthn.config.userVerified = false
    await expect(vault.protect()).rejects.toMatchObject({ code: 'unsupported' })
    expect(await vault.state()).toBe('unprotected')

    // Missing UV on two-step create() -> also caught
    webauthn.config.prfMode = 'two-step'
    await expect(vault.protect()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.userVerified = true
    expect(await vault.state()).toBe('unprotected')

    // Existing key still signs cleanly
    expect((await scope.sign(key, new Uint8Array([9]))).bytes).toHaveLength(64)
    vault.close()
  })

  it('never downgrades a protected vault on failed/cancelled/lost unlock or tampered header', async () => {
    const name = uniqueDbName('no-downgrade')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ed25519')
    await vault.protect()
    const rawProtectedHeader = structuredClone(await readRawHeader(name)) as {
      protection: { credentialId: Uint8Array; wrappedMlKemSeed: Uint8Array }
    }
    vault.lock()

    // 1. Declined prompt -> cancelled, still locked
    webauthn.config.nextGetError = new DOMException('Declined', 'NotAllowedError')
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await vault.state()).toBe('locked')

    // 2. Wrong authenticator credential -> not-found, still locked
    const decoyKey = await scope.generate('passkey')
    webauthn.config.forceCredentialId = decoyKey.credentialId
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await vault.state()).toBe('locked')

    // 3. No UV or malformed PRF on unlock -> unsupported, still locked
    webauthn.config.userVerified = false
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.userVerified = true
    webauthn.config.prfResultOverride = { value: new Uint8Array(16) }
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.prfResultOverride = undefined
    expect(await vault.state()).toBe('locked')

    // 4. Tampered wrappedMlKemSeed -> corrupted on open context AND fresh context stays locked (never downgraded)
    const tampered = structuredClone(rawProtectedHeader)
    tampered.protection.wrappedMlKemSeed[0] = (tampered.protection.wrappedMlKemSeed[0] ?? 0) ^ 0xff
    await putRawHeader(name, tampered)
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    const freshTab = await Vault.open({ name })
    expect(await freshTab.state()).toBe('locked')
    await expect(freshTab.unlock()).rejects.toMatchObject({ code: 'corrupted' })
    freshTab.close()

    // Restore valid header, then delete unlock passkey at authenticator -> cancelled, still locked
    await putRawHeader(name, rawProtectedHeader)
    webauthn.deleteCredential(rawProtectedHeader.protection.credentialId)
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'cancelled' })
    expect(await vault.state()).toBe('locked')

    // Sealed key stays listed, cannot sign, wipe() is the clean escape hatch
    expect((await scope.list()).some((k) => k.id === key.id)).toBe(true)
    await expect(scope.sign(key, new Uint8Array([1]))).rejects.toMatchObject({ code: 'locked' })
    await vault.wipe()
    expect(await vault.state()).toBe('empty')
    vault.close()
  })

  it('catches a swapped header.wrappingPublicKey immediately in an unlocked context (Review Concern #4)', async () => {
    const name = uniqueDbName('swapped-pk')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    await vault.protect()
    expect(await vault.state()).toBe('unlocked')

    const header = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: Record<string, unknown>
    }
    const attacker = await generateWrappingKeyPair(false)
    try {
      // Attacker replaces ONLY wrappingPublicKey while leaving header.protection intact
      await putRawHeader(name, {
        ...header,
        wrappingPublicKey: {
          p256: copyBytes(attacker.publicKey.p256),
          mlKem768: copyBytes(attacker.publicKey.mlKem768),
        },
      })
    } finally {
      attacker.erase()
    }

    // Unlocked tab immediately catches the swap on generate() BEFORE sealing any new key to the attacker!
    await expect(scope.generate('secp256k1')).rejects.toMatchObject({ code: 'corrupted' })
    // Tamper latch persists on subsequent calls until wipe or full header replacement
    await expect(scope.generate('ed25519')).rejects.toMatchObject({ code: 'corrupted' })
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
    // Raw storage confirms zero keys were ever written to the attacker's public key
    const rawKeys = await withRawStore(name, KEYS_STORE, 'readonly', (store) => store.getAll())
    expect(rawKeys).toEqual([])
    vault.close()
  })

  it('catches a swapped header.wrappingPublicKey even in a locked context and latches until wipe', async () => {
    const name = uniqueDbName('swapped-pk-locked')
    const tabA = await Vault.open({ name })
    await tabA.protect()
    const tabB = await Vault.open({ name })
    expect(await tabB.state()).toBe('locked')

    const header = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: Record<string, unknown>
    }
    const attacker = await generateWrappingKeyPair(false)
    try {
      await putRawHeader(name, {
        ...header,
        wrappingPublicKey: {
          p256: copyBytes(attacker.publicKey.p256),
          mlKem768: copyBytes(attacker.publicKey.mlKem768),
        },
      })
    } finally {
      attacker.erase()
    }

    // Locked context observed the original protected header on open/state and catches the swap on generate()
    await expect(tabB.scope('app').generate('ed25519')).rejects.toMatchObject({ code: 'corrupted' })
    await expect(tabB.scope('app').generate('secp256k1')).rejects.toMatchObject({
      code: 'corrupted',
    })
    const rawKeys = await withRawStore(name, KEYS_STORE, 'readonly', (store) => store.getAll())
    expect(rawKeys).toEqual([])

    // Wipe cleanly clears the tamper latch and recovers the vault
    await tabB.wipe()
    expect(await tabB.state()).toBe('empty')

    tabA.close()
    tabB.close()
  })

  it('preserves the tamper latch across malformed header reads and preserves unlocked state across transient IDB errors', async () => {
    const name = uniqueDbName('latch-survives-read-err')
    const tabA = await Vault.open({ name })
    await tabA.protect()
    const tabB = await Vault.open({ name })
    expect(await tabB.state()).toBe('locked')

    const originalHeader = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: Record<string, unknown>
    }
    const attacker = await generateWrappingKeyPair(false)
    const swappedHeader = {
      ...originalHeader,
      wrappingPublicKey: {
        p256: copyBytes(attacker.publicKey.p256),
        mlKem768: copyBytes(attacker.publicKey.mlKem768),
      },
    }
    attacker.erase()

    // 1. Swapped wrappingPublicKey detected -> corrupted
    await putRawHeader(name, swappedHeader)
    await expect(tabB.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 2. Intervening malformed header causes readHeader() to throw -> must NOT clear observed fingerprint,
    //    AND must wipe held secrets in an unlocked tab whether hit via Vault.state() or Scope.list()!
    await putRawHeader(name, { ...originalHeader, extraField: true })
    await expect(tabB.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(tabA.scope('app').list()).rejects.toMatchObject({ code: 'corrupted' })

    // 3. Restoring the swapped header must STILL fail closed on generate()
    await putRawHeader(name, swappedHeader)
    await expect(tabB.scope('app').generate('ed25519')).rejects.toMatchObject({ code: 'corrupted' })

    // 4. Restore valid header; tabA was locked by the earlier corrupted header read via Scope.list(),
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
      await expect(pendingUnlock).rejects.toMatchObject({ code: 'not-found' })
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

    // 5. Reopen schema corruption (DB deleted & replaced with storeless v1 DB) ALSO wipes held unlock state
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
        req.result.createObjectStore('keys', { keyPath: ['scope', 'id'] })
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

  it('invalidates unlocked state immediately if any protection field is altered while wrappingPublicKey stays unchanged', async () => {
    const name = uniqueDbName('protection-field-tamper')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ed25519')
    await vault.protect()
    expect(await vault.state()).toBe('unlocked')

    const header = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: {
        kind: 'passkey'
        credentialId: Uint8Array
        salt: Uint8Array
        p256Iv: Uint8Array
        wrappedP256PrivateKey: Uint8Array
        mlKemIv: Uint8Array
        wrappedMlKemSeed: Uint8Array
      }
    }

    const tampered = structuredClone(header)
    tampered.protection.credentialId[0] = (tampered.protection.credentialId[0] ?? 0) ^ 0xff
    await putRawHeader(name, tampered)

    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(scope.sign(key, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })

    // Also catch partial downgrade replacing protection with kind:'none' while keeping wrappingPublicKey unchanged
    const unprotectedP256 = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey'],
    )
    const unprotectedWrap = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    await putRawHeader(name, {
      ...header,
      protection: {
        kind: 'none',
        p256PrivateKey: unprotectedP256.privateKey,
        mlKemWrapKey: unprotectedWrap,
        mlKemIv: new Uint8Array(12),
        wrappedMlKemSeed: new Uint8Array(80),
      },
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(scope.generate('ed25519')).rejects.toMatchObject({ code: 'corrupted' })

    // Restore original header -> because tamper wiped held secrets, delete() tamper also wipes #held
    await putRawHeader(name, header)
    await vault.unlock()
    expect(await vault.state()).toBe('unlocked')
    await putRawHeader(name, tampered)
    await expect(scope.delete(key)).rejects.toMatchObject({ code: 'corrupted' })
    await putRawHeader(name, header)
    // Even after restoring valid header, the earlier tamper in delete() wiped held secrets -> locked!
    expect(await vault.state()).toBe('locked')

    vault.close()
  })

  it('prevents stale unlock() completions from clobbering newer unlocks or surviving wipes, classifies transient header unwrap errors as unavailable, and wipes PRF on rejected UV', async () => {
    const name = uniqueDbName('stale-unlock-races')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    await scope.generate('ed25519')
    await vault.protect()
    vault.lock()

    // 1. Stale unlock1 delayed during unwrapKey; lock() + unlock2 completes; releasing unlock1 must keep vault UNLOCKED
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
      const unlock1 = vault.unlock()
      await firstEntered
      vault.lock()
      await vault.unlock()
      expect(await vault.state()).toBe('unlocked')
      releaseFirstUnwrap()
      await unlock1
      expect(await vault.state()).toBe('unlocked')
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 2. Stale unlock delayed during unwrapKey while wipe() + protect() run -> rejects with not-found, leaves new protect unlocked
    vault.lock()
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
      const staleUnlock = vault.unlock()
      await wipeEntered
      await vault.wipe()
      await vault.protect()
      expect(await vault.state()).toBe('unlocked')
      releaseWipeUnwrap()
      await expect(staleUnlock).rejects.toMatchObject({ code: 'not-found' })
      expect(await vault.state()).toBe('unlocked')
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 3. Transient UnknownError during protected header unwrap -> retryable unavailable (NOT corrupted)
    vault.lock()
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
      await expect(vault.unlock()).rejects.toMatchObject({ code: 'unavailable', retryable: true })
      await vault.unlock()
      expect(await vault.state()).toBe('unlocked')
    } finally {
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 4. Missing UV rejects AND wipes returned PRF buffer bytes
    vault.lock()
    const prfBytes = new Uint8Array(32).fill(0xab)
    webauthn.config.userVerified = false
    webauthn.config.prfResultOverride = { value: prfBytes }
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'unsupported' })
    expect(prfBytes.every((b) => b === 0)).toBe(true)
    webauthn.config.userVerified = true
    webauthn.config.prfResultOverride = undefined

    vault.close()
  })

  it('catches concurrent passkey credentialId mutation during protect() and drains batch reseal cleanly on error', async () => {
    // 1. Concurrent passkey credentialId edit during protect() must not be ignored by snapshot check
    const name1 = uniqueDbName('protect-passkey-snapshot')
    const v1 = await Vault.open({ name: name1 })
    const pk = await v1.scope('app').generate('passkey')
    const origGen = crypto.subtle.generateKey.bind(crypto.subtle)
    let mutated = false
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: async (...args: Parameters<typeof crypto.subtle.generateKey>) => {
        const res = await origGen(...args)
        if (!mutated) {
          mutated = true
          const raw = (await readRawKey(name1, 'app', pk.id)) as { credentialId: Uint8Array }
          const edited = structuredClone(raw)
          edited.credentialId[0] = (edited.credentialId[0] ?? 0) ^ 0xff
          await putRawKey(name1, edited)
        }
        return res
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(v1.protect()).rejects.toMatchObject({ code: 'corrupted' })
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGen,
        writable: true,
        configurable: true,
      })
      v1.close()
    }

    // 2. One corrupted record in a multi-key reseal batch drains all siblings before cleaning batch contexts -> corrupted
    const name2 = uniqueDbName('protect-batch-drain')
    const v2 = await Vault.open({ name: name2 })
    const s2 = v2.scope('app')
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
    v2.close()
  })

  it('prevents cold-cache lock() races with unlock()/protect(), caches credentialId on raced protect(), and checks 0-key corrupt headers', async () => {
    // 1. Cold-cache unlock() raced with synchronous lock() -> must stay locked
    const name1 = uniqueDbName('cold-unlock-lock-race')
    const tabA = await Vault.open({ name: name1 })
    const tabB = await Vault.open({ name: name1 })
    await tabA.protect()
    const pendingUnlock = tabB.unlock()
    tabB.lock()
    await pendingUnlock
    expect(await tabB.state()).toBe('locked')
    tabA.close()
    tabB.close()

    // 2. lock() during protect() must still record credentialId so a second protect() creates 0 orphan passkeys
    const name2 = uniqueDbName('protect-lock-caches-cred')
    const v2 = await Vault.open({ name: name2 })
    webauthn.config.onCreate = () => {
      v2.lock()
    }
    await v2.protect()
    webauthn.config.onCreate = undefined
    const createsBefore = webauthn.createCalls
    await expect(v2.protect()).rejects.toMatchObject({ code: 'protected' })
    expect(webauthn.createCalls).toBe(createsBefore)
    v2.close()

    // 3. 0-key unprotected vault with corrupted wrappedMlKemSeed must fail closed on protect()
    const name3 = uniqueDbName('zero-key-corrupt-protect')
    const v3 = await Vault.open({ name: name3 })
    const k3 = await v3.scope('app').generate('ed25519')
    await v3.scope('app').delete(k3)
    const rawHeader3 = (await readRawHeader(name3)) as {
      protection: { wrappedMlKemSeed: Uint8Array }
    }
    rawHeader3.protection.wrappedMlKemSeed[0] =
      (rawHeader3.protection.wrappedMlKemSeed[0] ?? 0) ^ 0xff
    await putRawHeader(name3, rawHeader3)
    await expect(v3.protect()).rejects.toMatchObject({ code: 'corrupted' })
    v3.close()

    // 4. Concurrent same-ID record replacement during protect() must not be silently overwritten
    const name4 = uniqueDbName('same-id-replace-protect')
    const v4 = await Vault.open({ name: name4 })
    const k4 = await v4.scope('app').generate('ed25519', { label: 'Original' })
    const origGen = crypto.subtle.generateKey.bind(crypto.subtle)
    let replaced = false
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: async (...args: Parameters<typeof crypto.subtle.generateKey>) => {
        const res = await origGen(...args)
        if (!replaced) {
          replaced = true
          const raw = (await readRawKey(name4, 'app', k4.id)) as Record<string, unknown>
          await putRawKey(name4, { ...raw, type: 'future-pq-sig' })
        }
        return res
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(v4.protect()).rejects.toMatchObject({ code: 'incompatible' })
      expect(((await readRawKey(name4, 'app', k4.id)) as { type: string }).type).toBe(
        'future-pq-sig',
      )
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGen,
        writable: true,
        configurable: true,
      })
      v4.close()
    }
  })

  it('refreshes cold credential cache on cross-tab protect() followed by unlock()', async () => {
    const name = uniqueDbName('cold-cache-unlock')
    const tabA = await Vault.open({ name })
    // tabB opens BEFORE tabA protects, so tabB has no cached credentialId yet
    const tabB = await Vault.open({ name })
    await tabA.scope('app').generate('ed25519')
    await tabA.protect()

    // Calling unlock() directly on tabB (without calling tabB.state() first) must refresh and succeed
    await tabB.unlock()
    expect(await tabB.state()).toBe('unlocked')

    tabA.close()
    tabB.close()
  })

  it('prevents in-flight unlock() and protect() from reviving state after lock() or close()', async () => {
    const name = uniqueDbName('lock-close-race')
    const vault = await Vault.open({ name })
    await vault.protect()
    vault.lock()

    // 1. lock() while unlock() prompt is in flight -> must stay locked after unlock() settles
    webauthn.config.onGet = () => {
      vault.lock()
    }
    await vault.unlock()
    webauthn.config.onGet = undefined
    expect(await vault.state()).toBe('locked')

    // 2. close() while unlock() prompt is in flight -> must reject with InvalidStateError
    webauthn.config.onGet = () => {
      vault.close()
    }
    await expect(vault.unlock()).rejects.toMatchObject({ name: 'InvalidStateError' })
    webauthn.config.onGet = undefined

    // 3. lock() while protect() is in flight -> vault protects in storage, caller stays locked
    const name2 = uniqueDbName('protect-lock-race')
    const v2 = await Vault.open({ name: name2 })
    await v2.scope('app').generate('ed25519')
    webauthn.config.onCreate = () => {
      v2.lock()
    }
    await v2.protect()
    webauthn.config.onCreate = undefined
    expect(await v2.state()).toBe('locked')

    // 4. close() while protect() is in flight -> rejects with InvalidStateError
    const name3 = uniqueDbName('protect-close-race')
    const v3 = await Vault.open({ name: name3 })
    webauthn.config.onCreate = () => {
      v3.close()
    }
    await expect(v3.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
    webauthn.config.onCreate = undefined
    v2.close()
  })

  it('cleanly re-locks an unlocked tab when another tab legitimately wipes and re-protects', async () => {
    const name = uniqueDbName('reprotect')
    const tabA = await Vault.open({ name })
    const tabB = await Vault.open({ name })
    await tabA.protect()
    expect(await tabA.state()).toBe('unlocked')

    // Tab B legitimately wipes and creates a new protected vault with a new unlock passkey
    await tabB.wipe()
    await tabB.protect()

    // Tab A sees the new protected header (different credentialId & salt), cleanly locks (no false corruption)
    expect(await tabA.state()).toBe('locked')
    // And Tab A can now unlock with the new unlock passkey
    await tabA.unlock()
    expect(await tabA.state()).toBe('unlocked')

    tabA.close()
    tabB.close()
  })

  it('fails unlock() with not-found and zero prompts on empty/unprotected vault, and classifies stale credential cancel as not-found', async () => {
    const name = uniqueDbName('unlock-edge')
    const tabA = await Vault.open({ name })
    const tabB = await Vault.open({ name })

    // Empty vault -> not-found with 0 prompts
    await expect(tabA.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(webauthn.getCalls).toBe(0)

    // Unprotected vault -> not-found with 0 prompts
    await tabA.scope('app').generate('ed25519')
    await expect(tabA.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(webauthn.getCalls).toBe(0)

    // Protect in tabA, refresh tabB so it caches credentialId, then tabA wipes while tabB's prompt cancels -> not-found!
    await tabA.protect()
    expect(await tabB.state()).toBe('locked')
    await tabA.wipe()
    webauthn.config.nextGetError = new DOMException('Cancelled', 'NotAllowedError')
    await expect(tabB.unlock()).rejects.toMatchObject({ code: 'not-found' })

    tabA.close()
    tabB.close()
  })

  it('keeps vault unlocked and concurrent unlock intact when Scope.delete() hits a single corrupted key record', async () => {
    const name = uniqueDbName('corrupt-key-delete')
    const vault = await Vault.open({ name })
    await vault.protect()
    const scope = vault.scope('app')
    const good = await scope.generate('ed25519')
    const bad = await scope.generate('ed25519')

    const rawBad = (await readRawKey(name, 'app', bad.id)) as Record<string, unknown>
    await putRawKey(name, { ...rawBad, createdAt: 'not-a-timestamp' })

    // Deleting a single corrupted key fails closed without deleting it and does NOT lock the vault
    await expect(scope.delete(bad)).rejects.toMatchObject({ code: 'corrupted' })
    expect(await vault.state()).toBe('unlocked')
    expect(await readRawKey(name, 'app', bad.id)).toBeDefined()
    expect((await scope.sign(good, new Uint8Array([1, 2]))).bytes).toHaveLength(64)

    // Nor does it bump headerEpoch and abort a concurrent unlock() with not-found
    vault.lock()
    let releaseGet!: () => void
    const getGate = new Promise<void>((r) => {
      releaseGet = r
    })
    const origGet = navigator.credentials.get.bind(navigator.credentials)
    let paused = false
    navigator.credentials.get = async (...args) => {
      if (!paused) {
        paused = true
        await getGate
      }
      return origGet(...args)
    }
    try {
      const pendingUnlock = vault.unlock()
      await expect(scope.delete(bad)).rejects.toMatchObject({ code: 'corrupted' })
      releaseGet()
      await pendingUnlock
      expect(await vault.state()).toBe('unlocked')
    } finally {
      navigator.credentials.get = origGet
    }

    vault.close()
  })

  it('enforces the tamper latch inside tryProtect() readwrite commit against mid-flight header downgrade', async () => {
    const name = uniqueDbName('protect-commit-tamper')
    const vault = await Vault.open({ name })
    await vault.scope('app').generate('ed25519')
    const hUnprot = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
    }
    const fakeProtHeader = {
      v: 1,
      wrappingPublicKey: {
        p256: copyBytes(hUnprot.wrappingPublicKey.p256),
        mlKem768: copyBytes(hUnprot.wrappingPublicKey.mlKem768),
      },
      protection: {
        kind: 'passkey',
        credentialId: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32))),
        salt: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32))),
        p256Iv: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12))),
        wrappedP256PrivateKey: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(80))),
        mlKemIv: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12))),
        wrappedMlKemSeed: crypto.getRandomValues(new Uint8Array(new ArrayBuffer(80))),
      },
    }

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
      const pendingProtect = vault.protect()
      await enteredP
      // Adversary installs a protected header sharing wp0 (latched by state()), then downgrades back to hUnprot
      await putRawHeader(name, fakeProtHeader)
      expect(await vault.state()).toBe('locked')
      await putRawHeader(name, hUnprot)
      resume()
      await expect(pendingProtect).rejects.toMatchObject({ code: 'corrupted' })
      // Tamper latch must remain latched and storage must not have been overwritten
      await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGenKey,
        writable: true,
        configurable: true,
      })
      vault.close()
    }
  })

  it('never starts WebAuthn prompts or misclassifies sign() as locked after close() races an intermediate read', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 1. Vault.protect() pre-check read racing close() after remote wipe -> 0 orphan passkeys created
    {
      const name = uniqueDbName('close-protect-precheck')
      const tabA = await Vault.open({ name })
      const tabB = await Vault.open({ name })
      await tabA.protect()
      expect(await tabB.state()).toBe('locked')
      await tabA.wipe()
      const createsBefore = webauthn.createCalls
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
        await expect(tabB.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(webauthn.createCalls).toBe(createsBefore)
      } finally {
        IDBDatabase.prototype.transaction = origTx
        tabA.close()
        tabB.close()
      }
    }

    // 2. Scope.add('passkey') #findKey() racing close() -> 0 second prompts started
    {
      const name = uniqueDbName('close-add-passkey')
      const tabA = await Vault.open({ name })
      await tabA.scope('app').generate('passkey')
      await tabA.wipe()
      const tabB = await Vault.open({ name })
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
        await expect(tabB.scope('app').add('passkey')).rejects.toMatchObject({
          name: 'InvalidStateError',
        })
        expect(webauthn.getCalls - getsBefore).toBe(1)
      } finally {
        IDBDatabase.prototype.transaction = origTx
        tabA.close()
        tabB.close()
      }
    }

    // 3. Cold Vault.unlock() readHeaderInto() racing close() -> 0 unlock prompts started
    {
      const name = uniqueDbName('close-cold-unlock')
      const tabA = await Vault.open({ name })
      const tabB = await Vault.open({ name })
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

    // 4. Scope.sign(sealed) racing close() right at the wrappingPrivateKey() lease boundary -> InvalidStateError (not locked)
    {
      const name = uniqueDbName('close-sign-race')
      const vault = await Vault.open({ name })
      await vault.protect()
      const scope = vault.scope('app')
      const key = await scope.generate('ed25519')
      const origLease = Unlock.prototype.wrappingPrivateKey
      let hooked = false
      Unlock.prototype.wrappingPrivateKey = function (header) {
        if (!hooked) {
          hooked = true
          vault.close()
        }
        return origLease.call(this, header)
      }
      try {
        await expect(scope.sign(key, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
          name: 'InvalidStateError',
        })
        expect(hooked).toBe(true)
      } finally {
        Unlock.prototype.wrappingPrivateKey = origLease
        vault.close()
      }
    }

    // 5. Unlock.see() throws InvalidStateError after close(), and onCorruptedHeader() keeps state cleared
    {
      const name = uniqueDbName('unlock-closed-see')
      const vault = await Vault.open({ name })
      await vault.protect()
      const header = (await readRawHeader(name)) as HeaderRecord
      const unlock = new Unlock()
      unlock.see(header)
      expect(unlock.credentialId).toBeDefined()
      unlock.close()
      expect(() => unlock.see(header)).toThrow(/closed/i)
      unlock.onCorruptedHeader()
      expect(unlock.credentialId).toBeUndefined()
      expect(unlock.isUnlocked(header)).toBe(false)
      await expect(unlock.wrappingPrivateKey(header)).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
      expect(new VaultError('locked', 'x').code).toBe('locked')
      vault.close()
    }

    // 6. Two-step protect() and secondPrompt() focus-wait must never fire a 2nd prompt after close()
    {
      webauthn.config.prfMode = 'two-step'
      const name = uniqueDbName('close-two-step-protect')
      const vault = await Vault.open({ name })
      const getsBefore = webauthn.getCalls
      const pending = vault.protect()
      vault.close()
      await expect(pending).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(webauthn.getCalls).toBe(getsBefore)
      webauthn.config.prfMode = 'inline'
    }
    {
      const name = uniqueDbName('close-add-focus-wait')
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      await scope.generate('passkey')
      await vault.wipe()
      let fireFocus!: () => void
      const focusRegistered = new Promise<void>((resolve) => {
        Object.defineProperty(globalThis, 'window', {
          value: {
            addEventListener: (_event: string, cb: () => void) => {
              fireFocus = cb
              resolve()
            },
            removeEventListener: () => {},
          },
          writable: true,
          configurable: true,
        })
      })
      let focused = false
      Object.defineProperty(globalThis, 'document', {
        value: { hasFocus: () => focused },
        writable: true,
        configurable: true,
      })
      const getsBefore = webauthn.getCalls
      try {
        const pending = scope.add('passkey')
        await focusRegistered
        vault.close()
        focused = true
        fireFocus()
        await expect(pending).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(webauthn.getCalls - getsBefore).toBe(1)
      } finally {
        delete (globalThis as Record<string, unknown>).document
        delete (globalThis as Record<string, unknown>).window
      }
    }
  })

  it('aborts tampered reads and pre-write mutations cleanly when close() races in-flight transactions', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 7. close() racing inside an in-flight readwrite/readonly tx on a tampered vault must fail closed
    //    with InvalidStateError and abort deletion rather than bypassing the tamper latch
    {
      const name = uniqueDbName('close-mid-tx-tamper')
      const vault = await Vault.open({ name })
      await vault.protect()
      const scope = vault.scope('app')
      const key = await scope.generate('ed25519')
      const header = (await readRawHeader(name)) as { protection: { salt: Uint8Array } }
      header.protection.salt[0] = (header.protection.salt[0] ?? 0) ^ 1
      await putRawHeader(name, header)
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          hooked = true
          queueMicrotask(() => vault.close())
        }
        return tx
      }
      try {
        await expect(scope.delete(key)).rejects.toMatchObject({ name: 'InvalidStateError' })
        // Deletion MUST have aborted inside the transaction (key still in storage)
        expect(await readRawKey(name, 'app', key.id)).toBeDefined()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }
    {
      const name = uniqueDbName('close-mid-readonly-tamper')
      const vault = await Vault.open({ name })
      await vault.protect()
      const header = (await readRawHeader(name)) as { protection: { salt: Uint8Array } }
      header.protection.salt[0] = (header.protection.salt[0] ?? 0) ^ 1
      await putRawHeader(name, header)
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readonly') {
          hooked = true
          queueMicrotask(() => vault.close())
        }
        return tx
      }
      try {
        await expect(vault.state()).rejects.toMatchObject({ name: 'InvalidStateError' })
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }

    // 8. close() at ANY microtask depth after a readonly tx completes on a tampered vault must
    //    either throw InvalidStateError or corrupted — never silently succeed
    for (const depth of [0, 1, 2, 3, 4, 5]) {
      const name = uniqueDbName(`close-microtask-${depth}`)
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      await scope.generate('ed25519')
      await vault.protect()
      const header = (await readRawHeader(name)) as { protection: { salt: Uint8Array } }
      header.protection.salt[0] = (header.protection.salt[0] ?? 0) ^ 1
      await putRawHeader(name, header)
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        tx.addEventListener('complete', () => {
          let step = 0
          const tick = () => {
            if (step++ === depth) vault.close()
            else queueMicrotask(tick)
          }
          tick()
        })
        return tx
      }
      try {
        const err = await scope.list().then(
          () => undefined,
          (e: unknown) => e,
        )
        expect(err).toBeDefined()
        const validCloseOrCorrupt =
          (err instanceof DOMException && err.name === 'InvalidStateError') ||
          (err instanceof VaultError && err.code === 'corrupted')
        expect(validCloseOrCorrupt).toBe(true)
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }

    // 9. close() during tryProtect()'s readwrite key-snapshot read aborts before writing header
    {
      const name = uniqueDbName('close-protect-rw-getall')
      const vault = await Vault.open({ name })
      await vault.scope('app').generate('ed25519')
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          const origStore = tx.objectStore.bind(tx)
          tx.objectStore = (storeName: string) => {
            const store = origStore(storeName)
            if (storeName === KEYS_STORE) {
              const origGetAll = store.getAll.bind(store)
              store.getAll = (...getAllArgs: Parameters<IDBObjectStore['getAll']>) => {
                const req = origGetAll(...getAllArgs)
                if (!hooked) {
                  hooked = true
                  queueMicrotask(() => vault.close())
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
        await expect(vault.protect()).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        const persisted = (await readRawHeader(name)) as { protection: { kind: string } }
        expect(persisted.protection.kind).toBe('none')
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }

    // 10. Pre-write close guards in Scope.delete() and Scope.#storeGenerated() abort before mutating IDB
    {
      const name = uniqueDbName('close-prewrite-delete')
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const key = await scope.generate('ed25519')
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
                    vault.close()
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
        await expect(scope.delete(key)).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        expect(await readRawKey(name, 'app', key.id)).toBeDefined()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }
    {
      const name = uniqueDbName('close-prewrite-add')
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const existing = await scope.generate('ed25519')
      const pk = await scope.generate('passkey')
      await scope.delete(pk)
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
                    vault.close()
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
        await expect(scope.add('passkey')).rejects.toMatchObject({ name: 'InvalidStateError' })
        expect(hooked).toBe(true)
        const reopened = await Vault.open({ name })
        const list = await reopened.scope('app').list()
        expect(list).toHaveLength(1)
        expect(list[0]?.id).toBe(existing.id)
        reopened.close()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }
  })

  it('preserves committed writes, post-readHeaderInto close guards, and single-read passkey credentialId', async () => {
    const origTx = IDBDatabase.prototype.transaction

    // 11. close() firing on readwrite tx completion must resolve committed writes (protect, wipe, delete, generate)
    for (const op of ['protect', 'wipe', 'delete', 'generate'] as const) {
      const name = uniqueDbName(`close-postcommit-${op}`)
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const initialKey = await scope.generate('ed25519')
      let hooked = false
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = origTx.apply(this, args)
        if (!hooked && args[1] === 'readwrite') {
          hooked = true
          tx.addEventListener('complete', () => vault.close())
        }
        return tx
      }
      try {
        if (op === 'protect') await vault.protect()
        else if (op === 'wipe') await vault.wipe()
        else if (op === 'delete') await scope.delete(initialKey)
        else await scope.generate('ed25519')
        expect(hooked).toBe(true)
        const reopened = await Vault.open({ name })
        if (op === 'protect') expect(await reopened.state()).toBe('locked')
        else if (op === 'wipe') expect(await reopened.state()).toBe('empty')
        else if (op === 'delete') expect(await reopened.scope('app').list()).toHaveLength(0)
        else expect(await reopened.scope('app').list()).toHaveLength(2)
        reopened.close()
      } finally {
        IDBDatabase.prototype.transaction = origTx
        vault.close()
      }
    }

    // 12. close() right after readHeaderInto() settles must throw InvalidStateError (never locked/protected/not-found)
    {
      const origSee = Unlock.prototype.see
      for (const scenario of [
        'state',
        'protect-cached',
        'unlock-cold',
        'unlock-post-prompt',
        'unlock-cancel-replace',
      ] as const) {
        const name = uniqueDbName(`close-after-readheader-${scenario}`)
        const setup = await Vault.open({ name })
        if (scenario !== 'unlock-cold') await setup.protect()
        const vault = await Vault.open({ name })
        if (scenario === 'state' || scenario === 'protect-cached') {
          await vault.state() // populate cached observed header
        } else if (scenario === 'unlock-post-prompt' || scenario === 'unlock-cancel-replace') {
          await vault.state() // warm credential cache
        }
        const targetCalls = 1
        let seenCalls = 0
        if (scenario === 'unlock-cancel-replace') {
          webauthn.config.nextGetError = new DOMException('Cancelled', 'NotAllowedError')
        }
        Unlock.prototype.see = function (header) {
          origSee.call(this, header)
          seenCalls += 1
          if (seenCalls === targetCalls) {
            vault.close()
          }
        }
        try {
          const call =
            scenario === 'state'
              ? vault.state()
              : scenario === 'protect-cached'
                ? vault.protect()
                : vault.unlock()
          await expect(call).rejects.toMatchObject({ name: 'InvalidStateError' })
          expect(seenCalls).toBe(targetCalls)
        } finally {
          Unlock.prototype.see = origSee
          webauthn.config.nextGetError = undefined
          setup.close()
          vault.close()
        }
      }
    }

    // 13a. Scope.sign(passkey) reads credentialId once before the close() guard so a closing getter never prompts
    {
      const name = uniqueDbName('close-passkey-getter')
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const pk = await scope.generate('passkey')
      let reads = 0
      const getsBefore = webauthn.getCalls
      const trickyRef = {
        ...pk,
        get credentialId() {
          reads += 1
          vault.close()
          return pk.credentialId
        },
      }
      await expect(scope.sign(trickyRef, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
      expect(reads).toBe(1)
      expect(webauthn.getCalls).toBe(getsBefore)
      vault.close()
    }

    // 13b. Successful Scope.sign(passkey) must read credentialId at most once (throwing on 2nd access catches duplicate reads)
    {
      const name = uniqueDbName('single-read-passkey-sign')
      const vault = await Vault.open({ name })
      const scope = vault.scope('app')
      const pk = await scope.generate('passkey')
      let reads = 0
      const onceRef = {
        ...pk,
        get credentialId() {
          reads += 1
          if (reads > 1) throw new Error('duplicate credentialId getter read')
          return pk.credentialId
        },
      }
      const sig = await scope.sign(onceRef, new Uint8Array([4, 5, 6]))
      expect(sig.type).toBe('passkey')
      expect(reads).toBe(1)
      vault.close()
    }
  })

  it('rejects with InvalidStateError rather than unavailable when close() races the final conflicting protect() attempt', async () => {
    const origTx = IDBDatabase.prototype.transaction
    const name = uniqueDbName('close-final-conflict-protect')
    const tabA = await Vault.open({ name })
    const tabB = await Vault.open({ name })
    const k1 = await tabA.scope('app').generate('ed25519')
    const k2 = await tabA.scope('app').generate('ed25519')
    const k3 = await tabA.scope('app').generate('ed25519')
    const keysToMutate = [k1, k2, k3]

    let rwAttempt = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName: string) => {
          const store = origStore(storeName)
          if (storeName === KEYS_STORE) {
            const origGetAll = store.getAll.bind(store)
            store.getAll = (...getAllArgs: Parameters<IDBObjectStore['getAll']>) => {
              // Delete a key before `getAll` reads the store so every readwrite attempt sees a
              // snapshot mismatch ('changed'), and close tabB on the 3rd (final) attempt.
              const victim = keysToMutate[rwAttempt]
              rwAttempt += 1
              if (victim) {
                store.delete(['app', victim.id])
              }
              if (rwAttempt === 3) {
                tabB.close()
              }
              return origGetAll(...getAllArgs)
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
    const tabA = await Vault.open({ name })
    const tabB = await Vault.open({ name })
    const k1 = await tabA.scope('app').generate('ed25519')
    const k2 = await tabA.scope('app').generate('ed25519')
    const k3 = await tabA.scope('app').generate('ed25519')
    const keysToMutate = [k1, k2, k3]

    let rwAttempt = 0
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = origTx.apply(this, args)
      if (args[1] === 'readwrite') {
        const origStore = tx.objectStore.bind(tx)
        tx.objectStore = (storeName: string) => {
          const store = origStore(storeName)
          if (storeName === KEYS_STORE) {
            const origGetAll = store.getAll.bind(store)
            store.getAll = (...getAllArgs: Parameters<IDBObjectStore['getAll']>) => {
              const victim = keysToMutate[rwAttempt]
              rwAttempt += 1
              if (victim) {
                store.delete(['app', victim.id])
              }
              if (rwAttempt === 3) {
                // Close after `tryProtect()` sees `connection.closed === false` and returns `undefined`,
                // right before `protectVault()` handles the exhausted retry loop (`if (!written)`).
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
              return origGetAll(...getAllArgs)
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
    const tabA = await Vault.open({ name })
    const tabB = await Vault.open({ name })

    // Capture two real unprotected headers with distinct wrappingPublicKeys so every readwrite
    // attempt sees a genuine wrapping-key conflict (`status: 'retry'`).
    await tabA.scope('app').generate('ed25519')
    const hdr1 = await readRawHeader(name)
    await tabA.wipe()
    await tabA.scope('app').generate('ed25519')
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
                // Close after the 3rd retry attempt finishes `unlock.see()` and returns `undefined`,
                // right before `#storeGenerated()` handles the exhausted retry loop (`if (!outcome)`).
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
      await expect(tabB.scope('app').generate('ed25519')).rejects.toMatchObject({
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
