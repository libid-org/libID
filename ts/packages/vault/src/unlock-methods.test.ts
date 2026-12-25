import { argon2id } from '@noble/hashes/argon2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyBytes, encode, toBase64Url } from './bytes.js'
import { type UnlockMethod, Vault } from './index.js'
import { methodAad } from './protection.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  passkeyOf,
  putRawHeader,
  readRawHeader,
  uniqueDbName,
} from './test-helpers.js'
import type { PasswordIdentity, ProtectedHeader, WrappedPrivateKey } from './types.js'

const PASSKEY: UnlockMethod = { type: 'passkey' }
const password = (value: string | Uint8Array): UnlockMethod => ({
  type: 'password',
  password: value,
})
const HORSE = password('correct horse')
const MESSAGE = new Uint8Array([1, 2, 3])

// Argon2id takes a noticeable part of a second each time.
describe('Unlock methods', { timeout: 30_000 }, () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
  })

  const prompts = () => webauthn.createCalls + webauthn.getCalls
  const types = async (vault: Vault) => (await vault.unlockMethods()).map(({ type }) => type)
  const lastPasskey = () => toBase64Url(webauthn.credentials.at(-1)!.id)

  /** Whether a vault object opened just now unlocks with `method`. */
  async function opens(name: string, method: UnlockMethod): Promise<boolean> {
    const vault = await Vault.open({ name })
    try {
      await vault.unlock(method)
      return true
    } catch {
      return false
    } finally {
      vault.close()
    }
  }

  it('signs with no stored key until the vault is protected', async () => {
    const vault = await Vault.open({ name: uniqueDbName('sign-unprotected') })
    const scope = vault.scope('app')
    const keys = [
      await scope.generate('ed25519'),
      await scope.generate('secp256k1'),
      await scope.generate('ml-dsa-65'),
    ]
    for (const key of keys) {
      await expect(scope.sign(key, MESSAGE)).rejects.toMatchObject({
        code: 'unprotected',
        retryable: false,
      })
    }
    // A passkey asks the user itself, and nothing of it is stored here
    await scope.sign(await scope.generate('passkey'), MESSAGE)

    await vault.protect()
    for (const key of keys) await scope.sign(key, MESSAGE)
    vault.close()
  })

  it('protects and unlocks with a password, without any prompt', async () => {
    const name = uniqueDbName('password')
    const vault = await Vault.open({ name })
    const key = await vault.scope('app').generate('ed25519')
    expect(await vault.unlockMethods()).toEqual([])
    await vault.protect(HORSE)
    expect(await vault.state()).toBe('unlocked')
    expect(await types(vault)).toEqual(['password'])
    await vault.scope('app').sign(key, MESSAGE)

    const other = await Vault.open({ name })
    const scope = other.scope('app')
    const whileLocked = await scope.generate('secp256k1')
    await expect(other.unlock(password('correct house'))).rejects.toMatchObject({
      code: 'wrong-password',
      retryable: false,
    })
    // There is no passkey to ask for
    await expect(other.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await other.state()).toBe('locked')
    await expect(scope.sign(key, MESSAGE)).rejects.toMatchObject({ code: 'locked' })
    await other.unlock(HORSE)
    for (const stored of [key, whileLocked]) await scope.sign(stored, MESSAGE)
    expect(prompts()).toBe(0)

    await expect(vault.protect(HORSE)).rejects.toMatchObject({ code: 'protected' })
    vault.close()
    other.close()
  })

  it('takes any password that is not empty, however it was typed', async () => {
    const name = uniqueDbName('password-forms')
    const vault = await Vault.open({ name })
    await vault.protect(password('caf\u00e9'))
    expect(await opens(name, password('cafe\u0301'))).toBe(true)
    expect(await opens(name, password(new TextEncoder().encode('caf\u00e9')))).toBe(true)
    // Bytes are taken as they are
    expect(await opens(name, password(new TextEncoder().encode('cafe\u0301')))).toBe(false)
    vault.close()

    const short = uniqueDbName('password-short')
    const other = await Vault.open({ name: short })
    await other.protect(password(' '))
    expect(await opens(short, password(' '))).toBe(true)
    other.close()
  })

  it('refuses malformed unlock methods before any prompt or write', async () => {
    const vault = await Vault.open({ name: uniqueDbName('malformed-methods') })
    const malformed = [
      null,
      'passkey',
      [],
      {},
      { type: 'pin' },
      { type: 'password' },
      password(''),
      password(new Uint8Array()),
      { type: 'password', password: 1234 },
      { ...HORSE, external: true },
      { type: 'passkey', external: 'yes' },
      { type: 'passkey', password: 'x' },
    ] as UnlockMethod[]
    for (const method of malformed) {
      await expect(vault.protect(method)).rejects.toThrow(TypeError)
      await expect(vault.unlock(method)).rejects.toThrow(TypeError)
      await expect(vault.addUnlockMethod(method, HORSE)).rejects.toThrow(TypeError)
      await expect(vault.addUnlockMethod(HORSE, method)).rejects.toThrow(TypeError)
    }
    await expect(vault.removeUnlockMethod(1 as unknown as string)).rejects.toThrow(TypeError)
    const unprotected = { code: 'unprotected' }
    await expect(vault.unlock(HORSE)).rejects.toMatchObject(unprotected)
    await expect(vault.addUnlockMethod(PASSKEY, HORSE)).rejects.toMatchObject(unprotected)
    await expect(vault.removeUnlockMethod('x')).rejects.toMatchObject(unprotected)
    expect(prompts()).toBe(0)
    expect(await vault.state()).toBe('empty')
    vault.close()
  })

  it('creates the unlock passkey on this device unless asked for an external one', async () => {
    for (const [method, attachment] of [
      [undefined, 'platform'],
      [PASSKEY, 'platform'],
      [{ type: 'passkey', external: true }, 'cross-platform'],
    ] as const) {
      const vault = await Vault.open({ name: uniqueDbName('attachment') })
      await vault.protect(method)
      expect(webauthn.attachments.at(-1)).toBe(attachment)
      // Passkeys used as keys are left to the browser
      await vault.scope('app').generate('passkey')
      expect(webauthn.attachments.at(-1)).toBeUndefined()
      vault.close()
    }
  })

  it('stores a v1 password that another implementation opens', async () => {
    const name = uniqueDbName('password-format')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    vault.close()
    const header = (await readRawHeader(name)) as ProtectedHeader
    const method = header.methods[0] as PasswordIdentity & WrappedPrivateKey
    expect(method).toMatchObject({ type: 'password', memory: 65536, passes: 3 })
    expect(method.key.extractable).toBe(false)

    const stretched = argon2id('correct horse', method.salt, { m: 65536, t: 3, p: 1, dkLen: 32 })
    const secret = new Uint8Array(
      await crypto.subtle.sign('HMAC', method.key, copyBytes(stretched)),
    )
    const kek = hkdf(sha256, secret, method.salt, encode('vault/v1/unlock/mlkem'), 32)
    const key = await crypto.subtle.importKey('raw', copyBytes(kek), 'AES-GCM', false, ['decrypt'])
    const seed = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: method.mlKemIv, additionalData: methodAad(header, method) },
      key,
      method.wrappedMlKemSeed,
    )
    expect(ml_kem768.keygen(new Uint8Array(seed)).publicKey).toEqual(
      header.wrappingPublicKey.mlKem768,
    )
  })

  it('adds unlock methods that each open the same vault, in every tab', async () => {
    const name = uniqueDbName('add-method')
    const vault = await Vault.open({ name })
    const key = await vault.scope('app').generate('ed25519')
    await vault.protect()
    vault.lock()
    const other = await Vault.open({ name })

    await vault.addUnlockMethod(PASSKEY, HORSE)
    // Being asked for a method is not unlocking
    expect(await vault.state()).toBe('locked')
    expect(await types(vault)).toEqual(['passkey', 'password'])
    await vault.unlock(HORSE)
    await vault.addUnlockMethod(HORSE, { type: 'passkey', external: true })
    expect(await vault.state()).toBe('unlocked')
    expect(await types(vault)).toEqual(['passkey', 'password', 'passkey'])
    await vault.scope('app').sign(key, MESSAGE)

    // The other tab opened the vault before, and it is still the same vault
    await other.scope('app').generate('ed25519')
    const [first, second] = webauthn.credentials
    for (const credential of [first!, second!]) {
      webauthn.config.forceCredentialId = credential.id
      await other.unlock()
      await other.scope('app').sign(key, MESSAGE)
      other.lock()
    }
    await other.unlock(HORSE)
    vault.close()
    other.close()
  })

  it('asks for a method the vault already has, even while unlocked', async () => {
    const name = uniqueDbName('add-needs-current')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    const before = await readRawHeader(name)
    await expect(vault.addUnlockMethod(password('guess'), PASSKEY)).rejects.toMatchObject({
      code: 'wrong-password',
    })
    await expect(vault.addUnlockMethod(PASSKEY, password('mine'))).rejects.toMatchObject({
      code: 'not-found',
    })
    // No passkey is created for nothing
    expect(prompts()).toBe(0)
    webauthn.config.nextCreateError = new DOMException('Declined', 'NotAllowedError')
    await expect(vault.addUnlockMethod(HORSE, PASSKEY)).rejects.toMatchObject({ code: 'cancelled' })
    expect(await readRawHeader(name)).toEqual(before)
    vault.close()
  })

  it('replaces the password by adding another one', async () => {
    const name = uniqueDbName('change-password')
    const vault = await Vault.open({ name })
    const stale = await Vault.open({ name })
    await vault.protect(HORSE)
    expect(await stale.state()).toBe('locked')
    await vault.addUnlockMethod(HORSE, password('battery staple'))
    expect(await types(vault)).toEqual(['password'])
    expect(await opens(name, HORSE)).toBe(false)
    // This one last saw the old password
    await stale.unlock(password('battery staple'))
    vault.close()
    stale.close()
  })

  it('removes unlock methods while unlocked, but never the last one', async () => {
    const name = uniqueDbName('remove-method')
    const vault = await Vault.open({ name })
    await vault.protect()
    const passkey = lastPasskey()
    await vault.addUnlockMethod(PASSKEY, HORSE)
    const stale = await Vault.open({ name })
    const [first, second] = await vault.unlockMethods()
    vault.lock()
    await expect(vault.removeUnlockMethod(first!.id)).rejects.toMatchObject({ code: 'locked' })
    await vault.unlock(HORSE)
    await expect(vault.removeUnlockMethod('other')).rejects.toMatchObject({ code: 'not-found' })

    let changes = 0
    vault.onChange(() => {
      changes += 1
    })
    await vault.removeUnlockMethod(first!.id)
    expect(changes).toBe(1)
    expect(webauthn.forgotten).toEqual([passkey])
    expect(await vault.unlockMethods()).toEqual([second])
    await expect(vault.removeUnlockMethod(second!.id)).rejects.toMatchObject({
      code: 'last-method',
      retryable: false,
    })
    // A tab that still offers the passkey does not unlock with it
    await expect(stale.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await stale.state()).toBe('locked')
    expect(await opens(name, HORSE)).toBe(true)
    vault.close()
    stale.close()
  })

  it('finds a passkey another tab added to a vault that had none, or that the vault is gone', async () => {
    const name = uniqueDbName('first-passkey')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    const other = await Vault.open({ name })
    const third = await Vault.open({ name })
    await expect(other.unlock()).rejects.toMatchObject({ code: 'not-found' })
    await vault.addUnlockMethod(HORSE, PASSKEY)
    await other.unlock()
    expect(await other.state()).toBe('unlocked')
    await vault.wipe()
    await expect(third.unlock()).rejects.toMatchObject({ code: 'replaced' })
    for (const v of [vault, other, third]) v.close()
  })

  it('never has a passkey forgotten because an edited vault names it', async () => {
    const name = uniqueDbName('planted-method')
    const vault = await Vault.open({ name })
    await vault.protect()
    const own = lastPasskey()
    const key = await vault.scope('app').generate('passkey')
    const header = (await readRawHeader(name)) as ProtectedHeader
    const real = passkeyOf(header)
    const salt = real.salt.map((byte) => byte ^ 0xff)
    const planted = { ...real, salt, credentialId: key.credentialId }

    await putRawHeader(name, { ...header, methods: [real, planted] })
    await vault.removeUnlockMethod(toBase64Url(salt))
    expect(webauthn.forgotten).toEqual([])

    // One that names the passkey still in use would have it forgotten along with the copy
    await putRawHeader(name, { ...header, methods: [real, { ...real, salt }] })
    await expect(vault.unlockMethods()).rejects.toMatchObject({ code: 'corrupted' })

    await putRawHeader(name, { ...header, methods: [real, planted] })
    const reopened = await Vault.open({ name })
    webauthn.config.forceCredentialId = real.credentialId
    await reopened.unlock()
    await reopened.wipe()
    expect(webauthn.forgotten).toEqual([own])
    vault.close()
    reopened.close()
  })

  it('keeps methods that two tabs add at the same time', async () => {
    const name = uniqueDbName('add-race')
    const vault = await Vault.open({ name })
    const other = await Vault.open({ name })
    await vault.protect()
    await Promise.all([
      vault.addUnlockMethod(PASSKEY, HORSE),
      other.addUnlockMethod(PASSKEY, { type: 'passkey', external: true }),
    ])
    expect((await types(vault)).sort()).toEqual(['passkey', 'passkey', 'password'])
    // Neither tab removes the only method the other one leaves
    const ids = (await vault.unlockMethods()).map(({ id }) => id)
    await Promise.all([vault.unlock(HORSE), other.unlock(HORSE)])
    const outcomes = await Promise.allSettled([
      vault.removeUnlockMethod(ids[0]!),
      other.removeUnlockMethod(ids[1]!),
      vault.removeUnlockMethod(ids[2]!),
    ])
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(2)
    expect(await vault.unlockMethods()).toHaveLength(1)
    vault.close()
    other.close()
  })

  it('adds no method of a vault that is gone to the one after it', async () => {
    const name = uniqueDbName('add-after-wipe')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    let next: Promise<unknown> | undefined
    webauthn.config.onCreate = () => {
      webauthn.config.onCreate = undefined
      next = vault.wipe().then(() => vault.protect(password('next')))
    }
    const { create } = navigator.credentials
    navigator.credentials.create = async (options) => {
      const credential = await create(options)
      await next
      return credential
    }
    await expect(vault.addUnlockMethod(HORSE, PASSKEY)).rejects.toMatchObject({ code: 'not-found' })
    navigator.credentials.create = create
    expect(await types(vault)).toEqual(['password'])
    expect(await vault.state()).toBe('unlocked')
    expect(webauthn.forgotten).toEqual([lastPasskey()])
    vault.close()
  })

  it('never unlocks with an edited method, and seals to the same vault meanwhile', async () => {
    const name = uniqueDbName('edited-method')
    const vault = await Vault.open({ name })
    await vault.protect()
    await vault.addUnlockMethod(PASSKEY, HORSE)
    vault.lock()
    const header = (await readRawHeader(name)) as ProtectedHeader
    const [passkey, stored] = header.methods as [
      ProtectedHeader['methods'][number],
      PasswordIdentity & WrappedPrivateKey,
    ]
    const flip = (bytes: Uint8Array) => bytes.map((byte, i) => (i === 0 ? byte ^ 0xff : byte))
    const wrapped = [
      'salt',
      'p256Iv',
      'wrappedP256PrivateKey',
      'mlKemIv',
      'wrappedMlKemSeed',
    ] as const
    const edits: [UnlockMethod, unknown][] = [
      ...wrapped.map((field): [UnlockMethod, unknown] => [
        PASSKEY,
        { ...passkey, [field]: flip(passkey[field]) },
      ]),
      [PASSKEY, { ...passkey, credentialId: flip(passkeyOf(header).credentialId) }],
      // Another passkey of the user's
      [
        PASSKEY,
        { ...passkey, credentialId: (await vault.scope('app').generate('passkey')).credentialId },
      ],
      ...wrapped.map((field): [UnlockMethod, unknown] => [
        HORSE,
        { ...stored, [field]: flip(stored[field]) },
      ]),
      [HORSE, { ...stored, passes: 1 }],
      [HORSE, { ...stored, memory: 1024 }],
      [
        HORSE,
        {
          ...stored,
          key: await crypto.subtle.generateKey(
            { name: 'HMAC', hash: 'SHA-256', length: 256 },
            false,
            ['sign'],
          ),
        },
      ],
    ]
    for (const [i, [method, edited]] of edits.entries()) {
      await putRawHeader(name, { ...header, methods: [edited] })
      await expect(vault.unlock(method), `edit ${i}`).rejects.toMatchObject({
        code: expect.stringMatching(/^(corrupted|cancelled|not-found|wrong-password)$/),
      })
      expect(await vault.state()).toBe('locked')
      expect(await opens(name, method), `edit ${i}`).toBe(false)
    }
    // Generated while an edited method was stored
    const key = await vault.scope('app').generate('ed25519')
    await putRawHeader(name, header)
    await vault.unlock(HORSE)
    await vault.scope('app').sign(key, MESSAGE)
    vault.close()
  })

  it('judges each password by itself, and stays locked after lock()', async () => {
    const vault = await Vault.open({ name: uniqueDbName('password-race') })
    await vault.protect(HORSE)
    vault.lock()
    const outcomes = await Promise.allSettled([
      vault.unlock(password('wrong')),
      vault.unlock(HORSE),
      vault.unlock(HORSE),
    ])
    expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(await vault.state()).toBe('unlocked')

    vault.lock()
    const unlocking = vault.unlock(HORSE)
    vault.lock()
    await expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })
    expect(await vault.state()).toBe('locked')
    vault.close()
  })
})
