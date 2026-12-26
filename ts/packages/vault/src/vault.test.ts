import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { VaultError } from './errors.js'
import { type KeyInfo, type KeyTypeName, type Signature, Vault } from './index.js'
import { keyTypes } from './key-types.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  openProtected,
  protectedHeader,
  putRawHeader,
  putRawKey,
  readRawHeader,
  readRawKey,
  toHex,
  uniqueDbName,
} from './test-helpers.js'

describe('Vault core API and key types', () => {
  beforeEach(() => {
    installFakeIndexedDb()
  })

  it('starts empty without writing to storage, and transitions to unprotected on first generate', async () => {
    const name = uniqueDbName('lifecycle')
    const vault = await Vault.open({ name })
    expect(await vault.state()).toBe('empty')
    expect((await vault.list()).keys).toEqual([])
    expect(await vault.state()).toBe('empty')

    const key = await vault.generate('ed25519', { label: 'Primary' })
    expect(await vault.state()).toBe('unprotected')
    expect(key.type).toBe('ed25519')
    expect(key.label).toBe('Primary')
    expect(key.publicKey).toHaveLength(32)
    expect(key.createdAt).toBeInstanceOf(Date)

    const listed = (await vault.list()).keys
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(key.id)
    expect(listed[0]?.label).toBe('Primary')
    vault.close()
  })

  it('generates and signs with ed25519; verifiable outside Vault via WebCrypto and @noble/curves', async () => {
    const vault = await openProtected(uniqueDbName('ed25519'))
    const key = await vault.generate('ed25519')
    const msg = new TextEncoder().encode('hello ed25519')

    const sig = await vault.sign(key, msg)
    expect(sig.type).toBe('ed25519')
    expect(sig.bytes).toHaveLength(64)

    // Verify via WebCrypto without Vault
    const webPub = await crypto.subtle.importKey('raw', key.publicKey, 'Ed25519', false, ['verify'])
    expect(await crypto.subtle.verify('Ed25519', webPub, sig.bytes, msg)).toBe(true)

    // Verify via strict RFC 8032 @noble/curves
    expect(ed25519.verify(sig.bytes, msg, key.publicKey, { zip215: false })).toBe(true)
    expect(
      ed25519.verify(sig.bytes, new TextEncoder().encode('other'), key.publicKey, {
        zip215: false,
      }),
    ).toBe(false)
    vault.close()
  })

  it('generates and signs with secp256k1 (default SHA-256 and prehashed EVM keccak256 + ecrecover)', async () => {
    const vault = await openProtected(uniqueDbName('secp256k1'))
    const key = await vault.generate('secp256k1', { label: 'Session' })
    expect(key.publicKey).toHaveLength(33)

    // 1. Default SHA-256 signing over arbitrary message
    const msg = new TextEncoder().encode('hello secp256k1')
    const sigDefault = await vault.sign(key, msg)
    expect(sigDefault.type).toBe('secp256k1')
    expect(sigDefault.bytes).toHaveLength(64)
    expect(sigDefault.recovery === 0 || sigDefault.recovery === 1).toBe(true)
    expect(
      secp256k1.verify(sigDefault.bytes, msg, key.publicKey, {
        prehash: true,
        lowS: true,
        format: 'compact',
      }),
    ).toBe(true)

    // 2. Ethereum keccak256 prehashed signing + ecrecover verification
    const eip191Payload = new TextEncoder().encode('\x19Ethereum Signed Message:\n5hello')
    const keccakDigest = keccak_256(eip191Payload)
    const sigEth = await vault.sign(key, keccakDigest, { prehashed: true })
    expect(sigEth.type).toBe('secp256k1')
    expect(sigEth.bytes).toHaveLength(64)
    expect(sigEth.recovery === 0 || sigEth.recovery === 1).toBe(true)

    // Verify independently without Vault (prehash: false)
    expect(
      secp256k1.verify(sigEth.bytes, keccakDigest, key.publicKey, {
        prehash: false,
        lowS: true,
        format: 'compact',
      }),
    ).toBe(true)

    // Simulate Solidity ecrecover(keccakDigest, 27 + recovery, r, s) -> exact Ethereum address
    const expectedPoint = secp256k1.Point.fromBytes(key.publicKey)
    const expectedEthAddress = toHex(
      keccak_256(expectedPoint.toBytes(false).subarray(1)).subarray(12),
    )
    const recoveredPoint = secp256k1.Signature.fromBytes(sigEth.bytes, 'compact')
      .addRecoveryBit(sigEth.recovery)
      .recoverPublicKey(keccakDigest)
    const recoveredEthAddress = toHex(
      keccak_256(recoveredPoint.toBytes(false).subarray(1)).subarray(12),
    )
    expect(recoveredEthAddress).toBe(expectedEthAddress)

    // Rejects wrong length when prehashed: true and rejects unknown options
    await expect(vault.sign(key, new Uint8Array(31), { prehashed: true })).rejects.toThrow(
      TypeError,
    )
    await expect(
      vault.sign(key, keccakDigest, { prehash: false } as unknown as { prehashed: boolean }),
    ).rejects.toThrow(TypeError)
    vault.close()
  })

  it('generates and signs with post-quantum ml-dsa-65 (with and without FIPS 204 context)', async () => {
    const vault = await openProtected(uniqueDbName('ml-dsa-65'))
    const key = await vault.generate('ml-dsa-65', { label: 'PQ Root' })
    expect(key.type).toBe('ml-dsa-65')
    expect(key.publicKey).toHaveLength(1952)

    const msg = new TextEncoder().encode('post-quantum authentic message')
    const sig = await vault.sign(key, msg)
    expect(sig.type).toBe('ml-dsa-65')
    expect(sig.bytes).toHaveLength(3309)
    expect(ml_dsa65.verify(sig.bytes, msg, key.publicKey)).toBe(true)

    // With FIPS 204 domain-separation context
    const context = new TextEncoder().encode('libid.vault.v1')
    const ctxSig = await vault.sign(key, msg, { context })
    expect(ml_dsa65.verify(ctxSig.bytes, msg, key.publicKey, { context })).toBe(true)
    expect(ml_dsa65.verify(ctxSig.bytes, msg, key.publicKey)).toBe(false)
    expect(
      ml_dsa65.verify(ctxSig.bytes, msg, key.publicKey, {
        context: new TextEncoder().encode('wrong'),
      }),
    ).toBe(false)

    // Context > 255 bytes and unknown options fail with TypeError
    await expect(vault.sign(key, msg, { context: new Uint8Array(256) })).rejects.toThrow(TypeError)
    await expect(
      vault.sign(key, msg, { ctx: context } as unknown as { context: Uint8Array }),
    ).rejects.toThrow(TypeError)
    vault.close()
  })

  it('keeps vaults apart, supports delete and wipe, and enforces input validation', async () => {
    const name = uniqueDbName('apart')
    const vault = await Vault.open({ name })
    const other = await Vault.open({ name: `${name}-other` })
    const keyA = await vault.generate('ed25519')
    const keyB = await other.generate('secp256k1')
    expect((await vault.list()).keys).toEqual([keyA])
    expect((await other.list()).keys).toEqual([keyB])

    // The other vault does not have it
    const notFound = { name: 'VaultError', code: 'not-found', retryable: false }
    await expect(other.sign(keyA, new Uint8Array([1]))).rejects.toMatchObject(notFound)
    await other.delete(keyA)

    // Nor does it take the record
    await putRawKey(`${name}-other`, await readRawKey(name, keyA.id))
    const { keys, unreadable } = await other.list()
    expect(keys).toEqual([keyB])
    expect(unreadable).toMatchObject([{ id: keyA.id, error: { code: 'corrupted' } }])

    // Delete single key and verify idempotent delete + not-found on sign
    await vault.delete(keyA)
    await vault.delete(keyA)
    expect((await vault.list()).keys).toEqual([])
    await expect(vault.sign(keyA, new Uint8Array([1]))).rejects.toMatchObject(notFound)

    // Wipe removes all keys and the header, of this vault only
    await vault.generate('ed25519')
    await vault.wipe()
    expect(await vault.state()).toBe('empty')
    expect((await vault.list()).keys).toEqual([])
    expect((await other.list()).keys).toEqual([keyB])
    other.close()

    // Invalid vault names, labels, data, and types throw TypeError
    for (const bad of ['', 'a'.repeat(1025), '\ud800', 1]) {
      await expect(Vault.open({ name: bad as string })).rejects.toThrow(TypeError)
    }
    await expect(vault.generate('ed25519', { label: '' })).rejects.toThrow(TypeError)
    await expect(vault.generate('ed25519', { label: 'x'.repeat(257) })).rejects.toThrow(TypeError)
    await expect(vault.generate('ed25519', { label: '\udc00' })).rejects.toThrow(TypeError)
    await expect(vault.generate('unknown' as 'ed25519')).rejects.toThrow(TypeError)
    await expect(vault.add('ed25519' as 'passkey')).rejects.toThrow(TypeError)

    const k = await vault.generate('ed25519')
    await expect(vault.sign(k, 'not-bytes' as unknown as Uint8Array)).rejects.toThrow(TypeError)

    // Closed vault throws InvalidStateError on every call
    vault.close()
    expect(() => vault.lock()).toThrow(DOMException)
    await expect(vault.state()).rejects.toMatchObject({ name: 'InvalidStateError' })
    await expect(vault.list()).rejects.toMatchObject({ name: 'InvalidStateError' })
  })

  it('never names concrete key types inside core vault modules', () => {
    const coreFiles = [
      'vault.ts',
      'keys.ts',
      'storage.ts',
      'records.ts',
      'protect.ts',
      'unlock.ts',
      'seal.ts',
      'db.ts',
      'connection.ts',
    ]
    // A passkey is also an unlock method, which these three do name.
    const unlockMethods = ['vault.ts', 'records.ts', 'unlock.ts']
    for (const file of coreFiles) {
      const source = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), 'utf8')
      for (const name of Object.keys(keyTypes)) {
        if (name === 'passkey' && unlockMethods.includes(file)) continue
        expect(source, `${file} must not branch on key type '${name}'`).not.toContain(`'${name}'`)
        expect(source, `${file} must not branch on key type "${name}"`).not.toContain(`"${name}"`)
      }
    }
  })

  it('handles database deletion (eviction) while open by reopening cleanly as empty', async () => {
    const name = uniqueDbName('evict')
    const vault = await Vault.open({ name })
    await vault.generate('ed25519')
    expect(await vault.state()).toBe('unprotected')

    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })

    expect(await vault.state()).toBe('empty')
    expect((await vault.list()).keys).toEqual([])
    const fresh = await vault.generate('ml-dsa-65')
    expect((await vault.list()).keys.map((k) => k.id)).toEqual([fresh.id])
    vault.close()
  })

  it('returns only VaultError instances with retryable set exclusively on unavailable', () => {
    expect(new VaultError('unavailable', 'x').retryable).toBe(true)
    for (const code of [
      'corrupted',
      'incompatible',
      'not-found',
      'cancelled',
      'unsupported',
      'locked',
      'protected',
      'unprotected',
      'replaced',
    ] as const) {
      expect(new VaultError(code, 'x').retryable).toBe(false)
    }
  })

  it('rejects sign options where there are none', async () => {
    const vault = await Vault.open({ name: uniqueDbName('no-options') })
    const key = await vault.generate('ed25519')
    const options = [{ prehashed: true }] as unknown as []
    await expect(vault.sign(key, new Uint8Array(32), ...options)).rejects.toThrow(TypeError)
    vault.close()
  })

  it('opens only where WebCrypto is available', async () => {
    vi.stubGlobal('crypto', { getRandomValues: () => {} })
    try {
      await expect(Vault.open()).rejects.toMatchObject({ code: 'unsupported', retryable: false })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not open when its first header read fails', async () => {
    const name = uniqueDbName('open-hiccup')
    ;(await Vault.open({ name })).close()
    const { transaction } = IDBDatabase.prototype
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args
    ) {
      // The first one, while opening the database, checks its schema
      if (spy.mock.calls.length > 1) throw new DOMException('Transient IDB hiccup', 'UnknownError')
      return transaction.apply(this, args)
    })
    await expect(Vault.open({ name })).rejects.toMatchObject({ code: 'unavailable' })
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
  })

  it('rejects unknown OpenOptions, null key refs, and closed-vault passkey ops before prompting', async () => {
    await expect(Vault.open({ unknown: 1 } as never)).rejects.toThrow(TypeError)

    const webauthn = new FakeWebAuthn()
    webauthn.install()
    try {
      const vault = await Vault.open({ name: uniqueDbName('closed-passkey') })
      const pk = await vault.generate('passkey')
      await expect(vault.sign(null as never, new Uint8Array([1]))).rejects.toThrow(TypeError)
      await expect(vault.delete(null as never)).rejects.toThrow(TypeError)

      const createsBefore = webauthn.createCalls
      const getsBefore = webauthn.getCalls
      vault.close()

      await expect(vault.generate('passkey')).rejects.toMatchObject({ name: 'InvalidStateError' })
      await expect(vault.add('passkey')).rejects.toMatchObject({ name: 'InvalidStateError' })
      await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
        name: 'InvalidStateError',
      })
      expect(webauthn.createCalls).toBe(createsBefore)
      expect(webauthn.getCalls).toBe(getsBefore)
    } finally {
      webauthn.uninstall()
    }
  })

  it('snapshots non-zero byteOffset subarrays and accepts cross-realm Uint8Array inputs', async () => {
    const vault = await openProtected(uniqueDbName('bytes-edge'))
    const ed = await vault.generate('ed25519')
    const pq = await vault.generate('ml-dsa-65')

    // Non-zero byteOffset subarray mutated immediately after calling sign()
    const backing = new Uint8Array([0, 0, 10, 20, 30, 40, 0, 0])
    const view = backing.subarray(2, 6)
    const snapshot = new Uint8Array(view)
    const pending = vault.sign(ed, view)
    view.fill(0xff)
    const sig = await pending
    expect(ed25519.verify(sig.bytes, snapshot, ed.publicKey, { zip215: false })).toBe(true)

    // Cross-realm Uint8Array from another VM realm (fails `instanceof Uint8Array` across realms)
    const crossData = vm.runInNewContext('new Uint8Array([1, 2, 3, 4])') as Uint8Array
    const crossCtx = vm.runInNewContext('new Uint8Array([7, 8, 9])') as Uint8Array
    const pqSig = await vault.sign(pq, crossData, { context: crossCtx })
    expect(
      ml_dsa65.verify(pqSig.bytes, new Uint8Array([1, 2, 3, 4]), pq.publicKey, {
        context: new Uint8Array([7, 8, 9]),
      }),
    ).toBe(true)

    // Compile-time type check: generic KeyInfo<T> forwarding + unnarrowed union + readonly sig bytes
    async function signGeneric<T extends KeyTypeName>(k: KeyInfo<T>): Promise<Signature<T>> {
      return vault.sign(k, snapshot)
    }
    async function deleteGeneric<T extends KeyTypeName>(k: KeyInfo<T>): Promise<void> {
      return vault.delete(k)
    }
    void deleteGeneric
    const genericEdSig = await signGeneric(ed)
    expect(genericEdSig.type).toBe('ed25519')
    if (false as boolean) {
      // @ts-expect-error ed25519 signature bytes are readonly
      genericEdSig.bytes = new Uint8Array(64)
    }

    const keys: KeyInfo[] = (await vault.list()).keys
    for (const k of keys) {
      await vault.sign(k, snapshot)
      if (false as boolean) {
        // @ts-expect-error options are disallowed when signing an unnarrowed KeyInfo union
        await vault.sign(k, snapshot, { prehashed: true })
        // @ts-expect-error ed25519 does not accept options
        await vault.sign(ed, snapshot, {})
      }
    }
    vault.close()
  })

  it('deletes readable and unreadable records, but nothing under a header other than the pinned one, and emits zero onChange for missing keys', async () => {
    const name = uniqueDbName('delete-guards')
    const vault = await Vault.open({ name, rpId: 'vault.example' })
    const key = await vault.generate('ed25519')
    const other = await vault.generate('ed25519')

    // Malformed, tampered (id mismatch), and future records are all deleted without being parsed
    const raw = (await readRawKey(name, key.id)) as Record<string, unknown>
    for (const bad of [{ extraField: true }, { publicKey: other.publicKey }, { type: 'future' }]) {
      await putRawKey(name, { ...raw, ...bad })
      await vault.delete(key)
      expect(await readRawKey(name, key.id)).toBeUndefined()
    }
    await putRawKey(name, raw)

    // Missing key delete emits zero onChange events (local notifications are synchronous)
    let changes = 0
    vault.onChange(() => {
      changes += 1
    })
    await vault.delete({ ...key, id: 'does-not-exist' })
    expect(changes).toBe(0)

    await vault.delete(other)
    expect(changes).toBe(1)

    // A header other than the pinned one aborts delete() BEFORE removing the key!
    const webauthn = new FakeWebAuthn()
    webauthn.install()
    try {
      await vault.protect()
      const header = (await readRawHeader(name)) as object
      const { id, wrappingPublicKey } = await protectedHeader()
      const changesBefore = changes
      for (const another of [{ id }, { wrappingPublicKey }]) {
        await putRawHeader(name, { ...header, ...another })
        await expect(vault.delete(key)).rejects.toMatchObject({ code: 'replaced' })
      }
      expect(await readRawKey(name, key.id)).toBeDefined()
      expect(changes).toBe(changesBefore)
    } finally {
      webauthn.uninstall()
    }

    vault.close()
  })
})
