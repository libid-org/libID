import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, equalBytes, toBase64Url } from './bytes.js'
import { Lock, Vault } from './index.js'
import { narrow, publicKeyCandidates } from './key-types/passkey.js'
import { P256_SPKI_PREFIX, p256PointToSpki } from './p256-spki.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  putRawKey,
  readRawKey,
  toHex,
  uniqueDbName,
} from './test-helpers.js'
import { secondPrompt } from './webauthn.js'

describe('Passkey keys: multi-passkey, UV verification, and fresh-device recovery', () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
  })

  it('supports adding multiple passkey keys to one vault and signing with independent P-256 verification', async () => {
    const lock = await Lock.open({ name: uniqueDbName('multi-passkey') })
    const vault = new Vault(lock, 'https://app.example')

    // Prompt starts synchronously before first await
    const p1 = vault.generate('passkey', { label: 'Laptop' })
    expect(webauthn.createCalls).toBe(1)
    const pk1 = await p1

    const pk2 = await vault.generate('passkey', { label: 'YubiKey 1' })
    const pk3 = await vault.generate('passkey', { label: 'YubiKey 2' })

    expect(webauthn.credentials).toHaveLength(3)
    expect(new Set([pk1.id, pk2.id, pk3.id]).size).toBe(3)
    expect((await vault.list()).keys).toHaveLength(3)

    // Sign with pk2 (prompt starts before first await)
    const data = new TextEncoder().encode('authorize transfer')
    const getsBefore = webauthn.getCalls
    const sigPromise = vault.sign(pk2, data)
    expect(webauthn.getCalls).toBe(getsBefore + 1)
    const assertion = await sigPromise

    expect(assertion.type).toBe('passkey')
    // Independent verification without this package: of this message, by this key
    const { challenge } = JSON.parse(new TextDecoder().decode(assertion.clientDataJSON))
    expect(challenge).toBe(toBase64Url(sha256(data)))
    const signed = concatBytes(assertion.authenticatorData, sha256(assertion.clientDataJSON))
    const rawPoint = pk2.publicKey.subarray(P256_SPKI_PREFIX.byteLength)
    expect(
      p256.verify(assertion.signature, signed, rawPoint, {
        prehash: true,
        lowS: false,
        format: 'der',
      }),
    ).toBe(true)
    lock.close()
  })

  it('signs a prehashed digest as the challenge itself', async () => {
    const lock = await Lock.open({ name: uniqueDbName('passkey-prehashed') })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('passkey')
    const digest = sha256(new TextEncoder().encode('user operation'))
    const challenge = async (options?: { prehashed: boolean }) => {
      const { clientDataJSON } = await vault.sign(key, digest, options)
      return JSON.parse(new TextDecoder().decode(clientDataJSON)).challenge
    }
    expect(await challenge({ prehashed: true })).toBe(toBase64Url(digest))
    expect(await challenge({ prehashed: false })).toBe(toBase64Url(sha256(digest)))
    expect(await challenge()).toBe(toBase64Url(sha256(digest)))

    const gets = webauthn.getCalls
    for (const [data, options] of [
      [new Uint8Array(31), { prehashed: true }],
      [new Uint8Array(33), { prehashed: true }],
      [digest, { prehashed: 'yes' }],
      [digest, { prehash: true }],
      [digest, null],
    ] as unknown as [Uint8Array, { prehashed: boolean }][]) {
      await expect(vault.sign(key, data, options)).rejects.toThrow(TypeError)
    }
    expect(webauthn.getCalls).toBe(gets)
    lock.close()
  })

  it('adopts an existing passkey on a fresh device via 2-signature key recovery with identical id and publicKey', async () => {
    const vaultName = 'https://wallet.example'
    const device1 = await Lock.open({ name: uniqueDbName('device-1') })
    const original = await new Vault(device1, vaultName).generate('passkey', {
      label: 'Roaming Key',
    })
    device1.close()

    // Fresh device with a completely empty IndexedDB
    const device2 = await Lock.open({ name: uniqueDbName('device-2') })
    const vault2 = new Vault(device2, vaultName)
    expect((await vault2.list()).keys).toEqual([])

    const getsBefore = webauthn.getCalls
    const addPromise = vault2.add('passkey', { label: 'Recovered' })
    // Prompt starts synchronously before first await
    expect(webauthn.getCalls).toBe(getsBefore + 1)
    const adopted = await addPromise

    // Took 2 prompts to recover the exact SPKI public key
    expect(webauthn.getCalls).toBe(getsBefore + 2)
    expect(adopted.id).toBe(original.id)
    expect(equalBytes(adopted.publicKey, original.publicKey)).toBe(true)
    expect(equalBytes(adopted.credentialId, original.credentialId)).toBe(true)
    expect(adopted.label).toBe('Recovered')

    // Calling add() again when the vault already holds the key takes only 1 prompt and preserves stored label
    const again = await vault2.add('passkey', { label: 'Ignored' })
    expect(webauthn.getCalls).toBe(getsBefore + 3)
    expect(again.id).toBe(original.id)
    expect(again.label).toBe('Recovered')

    // Presenting a passkey belonging to another vault fails with `not-found`
    await expect(new Vault(device2, 'https://other.example').add('passkey')).rejects.toMatchObject({
      code: 'not-found',
      retryable: false,
    })

    // Can sign on the fresh device immediately
    const assertion = await vault2.sign(adopted, new TextEncoder().encode('fresh device sign'))
    expect(assertion.type).toBe('passkey')
    device2.close()
  })

  it('converges cleanly when two contexts call add("passkey") concurrently for the same credential', async () => {
    const dbName = uniqueDbName('concurrent-add')
    const vaultName = 'https://app.example'
    const seedLock = await Lock.open({ name: uniqueDbName('seed') })
    const original = await new Vault(seedLock, vaultName).generate('passkey')
    seedLock.close()

    const tab1 = await Lock.open({ name: dbName })
    const tab2 = await Lock.open({ name: dbName })
    const [a, b] = await Promise.all([
      new Vault(tab1, vaultName).add('passkey', { label: 'Tab 1' }),
      new Vault(tab2, vaultName).add('passkey', { label: 'Tab 2' }),
    ])

    expect(a.id).toBe(original.id)
    expect(b.id).toBe(original.id)
    expect(equalBytes(a.publicKey, original.publicKey)).toBe(true)
    expect(equalBytes(b.publicKey, original.publicKey)).toBe(true)
    expect((await new Vault(tab1, vaultName).list()).keys).toHaveLength(1)

    tab1.close()
    tab2.close()
  })

  it('enforces user verification on create and sign, catches swapped passkey publicKey on add, and classifies lost passkeys', async () => {
    const dbName = uniqueDbName('uv-check')
    const lock = await Lock.open({ name: dbName })
    const vault = new Vault(lock, 'app')

    // Missing UV on generate('passkey') -> unsupported
    webauthn.config.userVerified = false
    await expect(vault.generate('passkey')).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.userVerified = true

    // Missing getAuthenticatorData() on create() -> fail closed as unsupported for both passkey and protect()
    webauthn.config.omitAuthenticatorDataOnCreate = true
    await expect(vault.generate('passkey')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.omitAuthenticatorDataOnCreate = false

    const pk = await vault.generate('passkey')
    const pk2 = await vault.generate('passkey')

    // Mismatched { id: pk.id, credentialId: pk2.credentialId } fails with TypeError BEFORE prompting!
    const getsBeforeMismatch = webauthn.getCalls
    await expect(
      vault.sign({ ...pk, credentialId: pk2.credentialId }, new Uint8Array([1])),
    ).rejects.toThrow(TypeError)
    expect(webauthn.getCalls).toBe(getsBeforeMismatch)

    // Synchronous NotSupportedError, SecurityError, and TypeError from credentials.{create,get}() classify cleanly
    webauthn.config.nextGetSyncThrow = new DOMException('No support', 'NotSupportedError')
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.nextGetSyncThrow = new DOMException('Invalid domain', 'SecurityError')
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.nextGetSyncThrow = new TypeError('Invalid request options')
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toThrow(TypeError)
    webauthn.config.nextCreateSyncThrow = new TypeError('Invalid creation options')
    await expect(vault.generate('passkey')).rejects.toThrow(TypeError)

    // Mismatched rpIdHash fails closed on create, protect, sign, and add
    webauthn.config.rpIdOverride = 'evil.example'
    await expect(vault.generate('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unavailable' })
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    webauthn.config.rpIdOverride = undefined

    // Empty and >1023-byte credential rawId rejected before persisting on create, protect, AND add
    for (const badId of [new Uint8Array(0), new Uint8Array(1024)]) {
      webauthn.config.rawIdOverride = badId
      await expect(vault.generate('passkey')).rejects.toMatchObject({ code: 'unavailable' })
      await expect(lock.protect()).rejects.toMatchObject({ code: 'unavailable' })
      webauthn.config.rawIdOverride = undefined
      // The simulated authenticator still holds the bad credential from the rejected create;
      // add('passkey') must ALSO reject it instead of persisting an unparseable record!
      webauthn.config.forceCredentialId = badId
      await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    }

    // Authenticator responds without UV flag on sign -> unsupported
    webauthn.config.userVerified = false
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.userVerified = true

    // Wrong origin, type, or challenge in clientDataJSON -> corrupted
    for (const clientData of [
      { origin: 'https://evil.example' },
      { type: 'webauthn.create' },
      { challenge: 'AAAA' },
    ]) {
      webauthn.config.clientData = clientData
      await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    }
    webauthn.config.clientData = undefined

    // Tampered stored publicKey for passkey is caught by add('passkey') instead of silently returning it
    const raw = (await readRawKey(dbName, 'app', pk.id)) as Record<string, unknown>
    const decoy = p256.keygen()
    const decoySpki = p256PointToSpki(p256.getPublicKey(decoy.secretKey, false))
    await putRawKey(dbName, { ...raw, publicKey: decoySpki })
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    // Nor does sign() return a signature that this public key does not verify
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    // Nor does add() accept such a record that appears during its second prompt
    await vault.delete(pk)
    const { get } = navigator.credentials
    let prompts = 0
    navigator.credentials.get = async (options) => {
      const credential = await get(options)
      if (++prompts === 2) await putRawKey(dbName, { ...raw, publicKey: decoySpki })
      return credential
    }
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    expect(prompts).toBe(2)
    navigator.credentials.get = get
    await putRawKey(dbName, raw)

    // Deleted/lost passkey at provider -> stays listed, sign fails with cancelled
    webauthn.deleteCredential(pk.credentialId)
    expect((await vault.list()).keys).toHaveLength(2)
    await expect(vault.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
    })
    lock.close()
  })

  it('requires user verification and a fresh challenge in every prompt, and names passkeys by label', async () => {
    const lock = await Lock.open({ name: uniqueDbName('prompt-options') })
    const vault = new Vault(lock, 'app')
    const create = vi.spyOn(navigator.credentials, 'create')
    const get = vi.spyOn(navigator.credentials, 'get')
    webauthn.config.prfMode = 'two-step'
    await lock.protect()
    lock.lock()
    await lock.unlock()
    const key = await vault.generate('passkey', { label: 'Laptop' })
    await vault.sign(key, new Uint8Array([1]))
    await vault.delete(key)
    await vault.add('passkey')

    const creations = create.mock.calls.map(([options]) => options!.publicKey!)
    const requests = get.mock.calls.map(([options]) => options!.publicKey!)
    expect([creations.length, requests.length]).toEqual([2, 5])
    expect(creations[1]!.user.name).toBe('Laptop')
    // How `add()` recognizes this vault's passkeys. Authenticators keep it, so it can never change.
    const userId = new Uint8Array(creations[1]!.user.id as ArrayBuffer)
    expect(toHex(userId.subarray(0, 16))).toBe('4266c8f34b67a078c746c34ca9bf7720')
    for (const { authenticatorSelection } of creations) {
      expect(authenticatorSelection?.userVerification).toBe('required')
    }
    for (const { userVerification } of requests) expect(userVerification).toBe('required')
    const challenges = [...creations, ...requests].map(({ challenge }) => String(challenge))
    expect(new Set(challenges).size).toBe(7)
    lock.close()
  })

  it('refuses to generate a passkey whose credential id is taken', async () => {
    const lock = await Lock.open({ name: uniqueDbName('id-taken') })
    webauthn.config.rawIdOverride = new Uint8Array(16).fill(3)
    await new Vault(lock, 'app').generate('passkey')
    await expect(new Vault(lock, 'app').generate('passkey')).rejects.toMatchObject({
      code: 'unavailable',
    })
    lock.close()
  })

  it('waits for window focus in secondPrompt and throws unavailable if focus never returns', async () => {
    const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const savedWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const listeners = new Set<() => void>()
    let focused = false

    Object.defineProperty(globalThis, 'document', {
      value: { hasFocus: () => focused },
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: (event: string, fn: () => void) => {
          if (event === 'focus') listeners.add(fn)
        },
        removeEventListener: (event: string, fn: () => void) => {
          if (event === 'focus') listeners.delete(fn)
        },
      },
      writable: true,
      configurable: true,
    })

    try {
      // 1. Focus arrives within window -> starts prompt and resolves
      const expected = { id: 'ok' } as unknown as Credential
      const pending = secondPrompt(() => Promise.resolve(expected), new AbortController().signal)
      focused = true
      for (const fn of listeners) fn()
      expect(await pending).toBe(expected)
      expect(listeners.size).toBe(0)

      // 2. Focus never returns -> rejects with retryable unavailable after FOCUS_WAIT_MS
      vi.useFakeTimers()
      focused = false
      const timedOut = secondPrompt(() => Promise.resolve(expected), new AbortController().signal)
      const assertion = expect(timedOut).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
      })
      await vi.advanceTimersByTimeAsync(2500)
      await assertion
      expect(listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
      if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc)
      else delete (globalThis as Record<string, unknown>).document
      if (savedWin) Object.defineProperty(globalThis, 'window', savedWin)
      else delete (globalThis as Record<string, unknown>).window
    }
  })

  it('handles malformed DER and mismatched signatures cleanly in publicKeyCandidates', () => {
    expect(
      publicKeyCandidates({ signed: new Uint8Array([1]), signature: new Uint8Array([0xff]) }),
    ).toEqual([])

    const k1 = p256.keygen()
    const k2 = p256.keygen()
    const m1 = new Uint8Array([1, 2, 3])
    const m2 = new Uint8Array([4, 5, 6])
    const s1 = p256.sign(m1, k1.secretKey, { prehash: true, format: 'der' })
    const s2 = p256.sign(m2, k2.secretKey, { prehash: true, format: 'der' })
    const ofK1 = publicKeyCandidates({ signed: m1, signature: s1 })
    const ofK2 = publicKeyCandidates({ signed: m2, signature: s2 })
    expect([ofK1, ofK2].map((keys) => keys.length)).toEqual([2, 2])
    expect(narrow(ofK1, ofK2)).toEqual(ofK1)
    expect(narrow(ofK1, ofK1.slice(1))).toEqual(ofK1.slice(1))
  })
})
