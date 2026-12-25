import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, equalBytes, toBase64Url } from './bytes.js'
import { Vault } from './index.js'
import { publicKeyCandidates, sharedPublicKey } from './key-types/passkey.js'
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

  it('supports adding multiple passkey keys to one scope and signing with independent P-256 verification', async () => {
    const vault = await Vault.open({ name: uniqueDbName('multi-passkey') })
    const scope = vault.scope('https://app.example')

    // Prompt starts synchronously before first await
    const p1 = scope.generate('passkey', { label: 'Laptop' })
    expect(webauthn.createCalls).toBe(1)
    const pk1 = await p1

    const pk2 = await scope.generate('passkey', { label: 'YubiKey 1' })
    const pk3 = await scope.generate('passkey', { label: 'YubiKey 2' })

    expect(webauthn.credentials).toHaveLength(3)
    expect(new Set([pk1.id, pk2.id, pk3.id]).size).toBe(3)
    expect((await scope.list()).keys).toHaveLength(3)

    // Sign with pk2 (prompt starts before first await)
    const data = new TextEncoder().encode('authorize transfer')
    const getsBefore = webauthn.getCalls
    const sigPromise = scope.sign(pk2, data)
    expect(webauthn.getCalls).toBe(getsBefore + 1)
    const assertion = await sigPromise

    expect(assertion.type).toBe('passkey')
    // Independent verification without Vault: of this message, by this key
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
    vault.close()
  })

  it('signs a prehashed digest as the challenge itself', async () => {
    const vault = await Vault.open({ name: uniqueDbName('passkey-prehashed') })
    const scope = vault.scope('app')
    const key = await scope.generate('passkey')
    const digest = sha256(new TextEncoder().encode('user operation'))
    const challenge = async (options?: { prehashed: boolean }) => {
      const { clientDataJSON } = await scope.sign(key, digest, options)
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
      await expect(scope.sign(key, data, options)).rejects.toThrow(TypeError)
    }
    expect(webauthn.getCalls).toBe(gets)
    vault.close()
  })

  it('adopts an existing passkey on a fresh device via 2-signature key recovery with identical id and publicKey', async () => {
    const scopeName = 'https://wallet.example'
    const device1 = await Vault.open({ name: uniqueDbName('device-1') })
    const original = await device1.scope(scopeName).generate('passkey', { label: 'Roaming Key' })
    device1.close()

    // Fresh device with a completely empty IndexedDB
    const device2 = await Vault.open({ name: uniqueDbName('device-2') })
    const scope2 = device2.scope(scopeName)
    expect((await scope2.list()).keys).toEqual([])

    const getsBefore = webauthn.getCalls
    const addPromise = scope2.add('passkey', { label: 'Recovered' })
    // Prompt starts synchronously before first await
    expect(webauthn.getCalls).toBe(getsBefore + 1)
    const adopted = await addPromise

    // Took 2 prompts to recover the exact SPKI public key
    expect(webauthn.getCalls).toBe(getsBefore + 2)
    expect(adopted.id).toBe(original.id)
    expect(equalBytes(adopted.publicKey, original.publicKey)).toBe(true)
    expect(equalBytes(adopted.credentialId, original.credentialId)).toBe(true)
    expect(adopted.label).toBe('Recovered')

    // Calling add() again when the scope already holds the key takes only 1 prompt and preserves stored label
    const again = await scope2.add('passkey', { label: 'Ignored' })
    expect(webauthn.getCalls).toBe(getsBefore + 3)
    expect(again.id).toBe(original.id)
    expect(again.label).toBe('Recovered')

    // Presenting a passkey belonging to another scope fails with `not-found`
    await expect(device2.scope('https://other.example').add('passkey')).rejects.toMatchObject({
      code: 'not-found',
      retryable: false,
    })

    // Can sign on the fresh device immediately
    const assertion = await scope2.sign(adopted, new TextEncoder().encode('fresh device sign'))
    expect(assertion.type).toBe('passkey')
    device2.close()
  })

  it('converges cleanly when two contexts call add("passkey") concurrently for the same credential', async () => {
    const dbName = uniqueDbName('concurrent-add')
    const scopeName = 'https://app.example'
    const seedVault = await Vault.open({ name: uniqueDbName('seed') })
    const original = await seedVault.scope(scopeName).generate('passkey')
    seedVault.close()

    const tab1 = await Vault.open({ name: dbName })
    const tab2 = await Vault.open({ name: dbName })
    const [a, b] = await Promise.all([
      tab1.scope(scopeName).add('passkey', { label: 'Tab 1' }),
      tab2.scope(scopeName).add('passkey', { label: 'Tab 2' }),
    ])

    expect(a.id).toBe(original.id)
    expect(b.id).toBe(original.id)
    expect(equalBytes(a.publicKey, original.publicKey)).toBe(true)
    expect(equalBytes(b.publicKey, original.publicKey)).toBe(true)
    expect((await tab1.scope(scopeName).list()).keys).toHaveLength(1)

    tab1.close()
    tab2.close()
  })

  it('enforces user verification on create and sign, catches swapped passkey publicKey on add, and classifies lost passkeys', async () => {
    const dbName = uniqueDbName('uv-check')
    const vault = await Vault.open({ name: dbName })
    const scope = vault.scope('app')

    // Missing UV on generate('passkey') -> unsupported
    webauthn.config.userVerified = false
    await expect(scope.generate('passkey')).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.userVerified = true

    // Missing getAuthenticatorData() on create() -> fail closed as unsupported for both passkey and protect()
    webauthn.config.omitAuthenticatorDataOnCreate = true
    await expect(scope.generate('passkey')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(vault.protect()).rejects.toMatchObject({ code: 'unsupported' })
    webauthn.config.omitAuthenticatorDataOnCreate = false

    const pk = await scope.generate('passkey')
    const pk2 = await scope.generate('passkey')

    // Mismatched { id: pk.id, credentialId: pk2.credentialId } fails with TypeError BEFORE prompting!
    const getsBeforeMismatch = webauthn.getCalls
    await expect(
      scope.sign({ ...pk, credentialId: pk2.credentialId }, new Uint8Array([1])),
    ).rejects.toThrow(TypeError)
    expect(webauthn.getCalls).toBe(getsBeforeMismatch)

    // Synchronous NotSupportedError, SecurityError, and TypeError from credentials.{create,get}() classify cleanly
    webauthn.config.nextGetSyncThrow = new DOMException('No support', 'NotSupportedError')
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.nextGetSyncThrow = new DOMException('Invalid domain', 'SecurityError')
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    webauthn.config.nextGetSyncThrow = new TypeError('Invalid request options')
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toThrow(TypeError)
    webauthn.config.nextCreateSyncThrow = new TypeError('Invalid creation options')
    await expect(scope.generate('passkey')).rejects.toThrow(TypeError)

    // Mismatched rpIdHash fails closed on create, protect, sign, and add
    webauthn.config.rpIdOverride = 'evil.example'
    await expect(scope.generate('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(vault.protect()).rejects.toMatchObject({ code: 'unavailable' })
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    webauthn.config.rpIdOverride = undefined

    // Empty and >1023-byte credential rawId rejected before persisting on create, protect, AND add
    for (const badId of [new Uint8Array(0), new Uint8Array(1024)]) {
      webauthn.config.rawIdOverride = badId
      await expect(scope.generate('passkey')).rejects.toMatchObject({ code: 'unavailable' })
      await expect(vault.protect()).rejects.toMatchObject({ code: 'unavailable' })
      webauthn.config.rawIdOverride = undefined
      // The simulated authenticator still holds the bad credential from the rejected create;
      // add('passkey') must ALSO reject it instead of persisting an unparseable record!
      webauthn.config.forceCredentialId = badId
      await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'unavailable' })
    }

    // Authenticator responds without UV flag on sign -> unsupported
    webauthn.config.userVerified = false
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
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
      await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    }
    webauthn.config.clientData = undefined

    // Tampered stored publicKey for passkey is caught by add('passkey') instead of silently returning it
    const raw = (await readRawKey(dbName, 'app', pk.id)) as Record<string, unknown>
    const decoy = p256.keygen()
    const decoySpki = p256PointToSpki(p256.getPublicKey(decoy.secretKey, false))
    await putRawKey(dbName, { ...raw, publicKey: decoySpki })
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    // Nor does sign() return a signature that this public key does not verify
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({ code: 'corrupted' })
    // Nor does add() accept such a record that appears during its second prompt
    await scope.delete(pk)
    const { get } = navigator.credentials
    let prompts = 0
    navigator.credentials.get = async (options) => {
      const credential = await get(options)
      if (++prompts === 2) await putRawKey(dbName, { ...raw, publicKey: decoySpki })
      return credential
    }
    webauthn.config.forceCredentialId = pk.credentialId
    await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    expect(prompts).toBe(2)
    navigator.credentials.get = get
    await putRawKey(dbName, raw)

    // Deleted/lost passkey at provider -> stays listed, sign fails with cancelled
    webauthn.deleteCredential(pk.credentialId)
    expect((await scope.list()).keys).toHaveLength(2)
    await expect(scope.sign(pk, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
    })
    vault.close()
  })

  it('requires user verification and a fresh challenge in every prompt, and names passkeys by label', async () => {
    const vault = await Vault.open({ name: uniqueDbName('prompt-options') })
    const scope = vault.scope('app')
    const create = vi.spyOn(navigator.credentials, 'create')
    const get = vi.spyOn(navigator.credentials, 'get')
    webauthn.config.prfMode = 'two-step'
    await vault.protect()
    vault.lock()
    await vault.unlock()
    const key = await scope.generate('passkey', { label: 'Laptop' })
    await scope.sign(key, new Uint8Array([1]))
    await scope.delete(key)
    await scope.add('passkey')

    const creations = create.mock.calls.map(([options]) => options!.publicKey!)
    const requests = get.mock.calls.map(([options]) => options!.publicKey!)
    expect([creations.length, requests.length]).toEqual([2, 5])
    expect(creations[1]!.user.name).toBe('Laptop')
    // How `add()` recognizes this scope's passkeys. Authenticators keep it, so it can never change.
    const userId = new Uint8Array(creations[1]!.user.id as ArrayBuffer)
    expect(toHex(userId.subarray(0, 16))).toBe('d0bbc217a994f0d401ecbefe56086501')
    for (const { authenticatorSelection } of creations) {
      expect(authenticatorSelection?.userVerification).toBe('required')
    }
    for (const { userVerification } of requests) expect(userVerification).toBe('required')
    const challenges = [...creations, ...requests].map(({ challenge }) => String(challenge))
    expect(new Set(challenges).size).toBe(7)
    vault.close()
  })

  it('refuses to generate a passkey whose credential id is taken', async () => {
    const vault = await Vault.open({ name: uniqueDbName('id-taken') })
    webauthn.config.rawIdOverride = new Uint8Array(16).fill(3)
    await vault.scope('app').generate('passkey')
    await expect(vault.scope('app').generate('passkey')).rejects.toMatchObject({
      code: 'unavailable',
    })
    vault.close()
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

  it('handles malformed DER and mismatched signatures cleanly in publicKeyCandidates/sharedPublicKey', () => {
    expect(
      publicKeyCandidates({ signed: new Uint8Array([1]), signature: new Uint8Array([0xff]) }),
    ).toEqual([])

    const k1 = p256.keygen()
    const k2 = p256.keygen()
    const m1 = new Uint8Array([1, 2, 3])
    const m2 = new Uint8Array([4, 5, 6])
    const s1 = p256.sign(m1, k1.secretKey, { prehash: true, format: 'der' })
    const s2 = p256.sign(m2, k2.secretKey, { prehash: true, format: 'der' })
    expect(sharedPublicKey({ signed: m1, signature: s1 }, { signed: m2, signature: s2 })).toBe(
      undefined,
    )
  })
})
