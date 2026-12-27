import { argon2id } from '@noble/hashes/argon2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyBytes, encode } from './bytes.js'
import { Lock, type UnlockMethod, Vault } from './index.js'
import { internalsOf } from './lock.js'
import { methodAad } from './protection.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  passkeyOf,
  putRawHeader,
  putRawPasswordKey,
  readRawHeader,
  readRawPasswordKey,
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
  const types = async (lock: Lock) => (await lock.unlockMethods()).map(({ type }) => type)

  /** Whether a lock object opened just now unlocks with `method`. */
  async function opens(name: string, method: UnlockMethod): Promise<boolean> {
    const lock = await Lock.open({ name })
    try {
      await lock.unlock(method)
      return true
    } catch {
      return false
    } finally {
      lock.close()
    }
  }

  it('signs with no stored key until the lock is protected', async () => {
    const lock = await Lock.open({ name: uniqueDbName('sign-unprotected') })
    const vault = new Vault(lock, 'app')
    const keys = [
      await vault.generate('ed25519'),
      await vault.generate('secp256k1'),
      await vault.generate('ml-dsa-65'),
    ]
    for (const key of keys) {
      await expect(vault.sign(key, MESSAGE)).rejects.toMatchObject({
        code: 'unprotected',
        retryable: false,
      })
    }
    // A passkey asks the user itself, and nothing of it is stored here
    await vault.sign(await vault.generate('passkey'), MESSAGE)

    await lock.protect()
    for (const key of keys) await vault.sign(key, MESSAGE)
    lock.close()
  })

  it('protects and unlocks with a password, without any prompt', async () => {
    const name = uniqueDbName('password')
    const lock = await Lock.open({ name })
    const key = await new Vault(lock, 'app').generate('ed25519')
    expect(await lock.unlockMethods()).toEqual([])
    await lock.protect(HORSE)
    expect(await lock.state()).toBe('unlocked')
    expect(await types(lock)).toEqual(['password'])
    await new Vault(lock, 'app').sign(key, MESSAGE)

    const other = await Lock.open({ name })
    const vault = new Vault(other, 'app')
    const whileLocked = await vault.generate('secp256k1')
    await expect(other.unlock(password('correct house'))).rejects.toMatchObject({
      code: 'wrong-password',
      retryable: false,
    })
    // There is no passkey to ask for
    await expect(other.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await other.state()).toBe('locked')
    await expect(vault.sign(key, MESSAGE)).rejects.toMatchObject({ code: 'locked' })
    await other.unlock(HORSE)
    for (const stored of [key, whileLocked]) await vault.sign(stored, MESSAGE)
    expect(prompts()).toBe(0)

    await expect(lock.protect(HORSE)).rejects.toMatchObject({ code: 'protected' })
    lock.close()
    other.close()
  })

  it('takes any password that is not empty, however it was typed', async () => {
    const name = uniqueDbName('password-forms')
    const lock = await Lock.open({ name })
    await lock.protect(password('caf\u00e9'))
    expect(await opens(name, password('cafe\u0301'))).toBe(true)
    expect(await opens(name, password(new TextEncoder().encode('caf\u00e9')))).toBe(true)
    // Bytes are taken as they are
    expect(await opens(name, password(new TextEncoder().encode('cafe\u0301')))).toBe(false)
    lock.close()

    const short = uniqueDbName('password-short')
    const other = await Lock.open({ name: short })
    await other.protect(password(' '))
    expect(await opens(short, password(' '))).toBe(true)
    other.close()
  })

  it('refuses malformed unlock methods before any prompt or write', async () => {
    const lock = await Lock.open({ name: uniqueDbName('malformed-methods') })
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
      await expect(lock.protect(method)).rejects.toThrow(TypeError)
      await expect(lock.unlock(method)).rejects.toThrow(TypeError)
      await expect(lock.addUnlockMethod(method, HORSE)).rejects.toThrow(TypeError)
      await expect(lock.addUnlockMethod(HORSE, method)).rejects.toThrow(TypeError)
    }
    await expect(lock.removeUnlockMethod(1 as unknown as string)).rejects.toThrow(TypeError)
    const unprotected = { code: 'unprotected' }
    await expect(lock.unlock(HORSE)).rejects.toMatchObject(unprotected)
    await expect(lock.addUnlockMethod(PASSKEY, HORSE)).rejects.toMatchObject(unprotected)
    await expect(lock.removeUnlockMethod('x')).rejects.toMatchObject(unprotected)
    expect(prompts()).toBe(0)
    expect(await lock.state()).toBe('empty')
    lock.close()
  })

  it('creates the unlock passkey on this device unless asked for an external one', async () => {
    for (const [method, attachment] of [
      [undefined, 'platform'],
      [PASSKEY, 'platform'],
      [{ type: 'passkey', external: true }, 'cross-platform'],
    ] as const) {
      const lock = await Lock.open({ name: uniqueDbName('attachment') })
      await lock.protect(method)
      expect(webauthn.attachments.at(-1)).toBe(attachment)
      // Passkeys used as keys are left to the browser
      await new Vault(lock, 'app').generate('passkey')
      expect(webauthn.attachments.at(-1)).toBeUndefined()
      lock.close()
    }
  })

  it('stores a v1 password that another implementation opens', async () => {
    const name = uniqueDbName('password-format')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    lock.close()
    const header = (await readRawHeader(name)) as ProtectedHeader
    const method = header.methods[0] as PasswordIdentity & WrappedPrivateKey
    expect(method).toMatchObject({ type: 'password', memory: 65536, passes: 3 })
    // Not in the header, which a browser that cannot restore the key would lose with it
    const passwordKey = (await readRawPasswordKey(name)) as CryptoKey
    expect(passwordKey.extractable).toBe(false)

    const stretched = argon2id('correct horse', method.salt, { m: 65536, t: 3, p: 1, dkLen: 32 })
    const secret = new Uint8Array(
      await crypto.subtle.sign('HMAC', passwordKey, copyBytes(stretched)),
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

  it('adds unlock methods that each open the same lock, in every tab', async () => {
    const name = uniqueDbName('add-method')
    const lock = await Lock.open({ name })
    const key = await new Vault(lock, 'app').generate('ed25519')
    await lock.protect()
    lock.lock()
    const other = await Lock.open({ name })

    await lock.addUnlockMethod(PASSKEY, HORSE)
    // Being asked for a method is not unlocking
    expect(await lock.state()).toBe('locked')
    expect(await types(lock)).toEqual(['passkey', 'password'])
    await lock.unlock(HORSE)
    await lock.addUnlockMethod(HORSE, { type: 'passkey', external: true })
    expect(await lock.state()).toBe('unlocked')
    expect(await types(lock)).toEqual(['passkey', 'password', 'passkey'])
    await new Vault(lock, 'app').sign(key, MESSAGE)

    // The other tab opened the lock before, and it is still the same lock
    await new Vault(other, 'app').generate('ed25519')
    const [first, second] = webauthn.credentials
    for (const credential of [first!, second!]) {
      webauthn.config.forceCredentialId = credential.id
      await other.unlock()
      await new Vault(other, 'app').sign(key, MESSAGE)
      other.lock()
    }
    await other.unlock(HORSE)
    lock.close()
    other.close()
  })

  it('asks for a method the lock already has, even while unlocked', async () => {
    const name = uniqueDbName('add-needs-current')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    const before = await readRawHeader(name)
    await expect(lock.addUnlockMethod(password('guess'), PASSKEY)).rejects.toMatchObject({
      code: 'wrong-password',
    })
    await expect(lock.addUnlockMethod(PASSKEY, password('mine'))).rejects.toMatchObject({
      code: 'not-found',
    })
    // No passkey is created for nothing
    expect(prompts()).toBe(0)
    webauthn.config.nextCreateError = new DOMException('Declined', 'NotAllowedError')
    await expect(lock.addUnlockMethod(HORSE, PASSKEY)).rejects.toMatchObject({ code: 'cancelled' })
    expect(await readRawHeader(name)).toEqual(before)
    lock.close()
  })

  it('replaces the password by adding another one', async () => {
    const name = uniqueDbName('change-password')
    const lock = await Lock.open({ name })
    const stale = await Lock.open({ name })
    await lock.protect(HORSE)
    expect(await stale.state()).toBe('locked')
    await lock.addUnlockMethod(HORSE, password('battery staple'))
    expect(await types(lock)).toEqual(['password'])
    expect(await opens(name, HORSE)).toBe(false)
    // This one last saw the old password
    await stale.unlock(password('battery staple'))
    lock.close()
    stale.close()
  })

  it('removes unlock methods while unlocked, but never the last one', async () => {
    const name = uniqueDbName('remove-method')
    const lock = await Lock.open({ name })
    await lock.protect()
    await lock.addUnlockMethod(PASSKEY, HORSE)
    const stale = await Lock.open({ name })
    const [first, second] = await lock.unlockMethods()
    lock.lock()
    await expect(lock.removeUnlockMethod(first!.id)).rejects.toMatchObject({ code: 'locked' })
    await lock.unlock(HORSE)
    await expect(lock.removeUnlockMethod('other')).rejects.toMatchObject({ code: 'not-found' })

    let changes = 0
    lock.onChange(() => {
      changes += 1
    })
    await lock.removeUnlockMethod(first!.id)
    expect(changes).toBe(1)
    expect(await lock.unlockMethods()).toEqual([second])
    await expect(lock.removeUnlockMethod(second!.id)).rejects.toMatchObject({
      code: 'last-method',
      retryable: false,
    })
    // A tab that still offers the passkey does not unlock with it
    await expect(stale.unlock()).rejects.toMatchObject({ code: 'not-found' })
    expect(await stale.state()).toBe('locked')
    expect(await opens(name, HORSE)).toBe(true)
    lock.close()
    stale.close()
  })

  it('finds a passkey another tab added to a lock that had none, or that the lock is gone', async () => {
    const name = uniqueDbName('first-passkey')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    const other = await Lock.open({ name })
    const third = await Lock.open({ name })
    await expect(other.unlock()).rejects.toMatchObject({ code: 'not-found' })
    await lock.addUnlockMethod(HORSE, PASSKEY)
    await other.unlock()
    expect(await other.state()).toBe('unlocked')
    await lock.wipe()
    await expect(third.unlock()).rejects.toMatchObject({ code: 'replaced' })
    for (const v of [lock, other, third]) v.close()
  })

  it('reads no lock that names a passkey twice', async () => {
    const name = uniqueDbName('named-twice')
    const lock = await Lock.open({ name })
    await lock.protect()
    const header = (await readRawHeader(name)) as ProtectedHeader
    const real = passkeyOf(header)
    const salt = real.salt.map((byte) => byte ^ 0xff)
    await putRawHeader(name, { ...header, methods: [real, { ...real, salt }] })
    await expect(lock.unlockMethods()).rejects.toMatchObject({ code: 'corrupted' })
    lock.close()
  })

  it('keeps methods that two tabs add at the same time', async () => {
    const name = uniqueDbName('add-race')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    await lock.protect()
    await Promise.all([
      lock.addUnlockMethod(PASSKEY, HORSE),
      other.addUnlockMethod(PASSKEY, { type: 'passkey', external: true }),
    ])
    expect((await types(lock)).sort()).toEqual(['passkey', 'passkey', 'password'])
    // Neither tab removes the only method the other one leaves
    const ids = (await lock.unlockMethods()).map(({ id }) => id)
    await Promise.all([lock.unlock(HORSE), other.unlock(HORSE)])
    const outcomes = await Promise.allSettled([
      lock.removeUnlockMethod(ids[0]!),
      other.removeUnlockMethod(ids[1]!),
      lock.removeUnlockMethod(ids[2]!),
    ])
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(2)
    expect(await lock.unlockMethods()).toHaveLength(1)
    lock.close()
    other.close()
  })

  it('adds no method of a lock that is gone to the one after it', async () => {
    const name = uniqueDbName('add-after-wipe')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    let next: Promise<unknown> | undefined
    webauthn.config.onCreate = () => {
      webauthn.config.onCreate = undefined
      next = lock.wipe().then(() => lock.protect(password('next')))
    }
    const { create } = navigator.credentials
    navigator.credentials.create = async (options) => {
      const credential = await create(options)
      await next
      return credential
    }
    await expect(lock.addUnlockMethod(HORSE, PASSKEY)).rejects.toMatchObject({ code: 'cancelled' })
    navigator.credentials.create = create
    expect(await types(lock)).toEqual(['password'])
    expect(await lock.state()).toBe('unlocked')
    // As with `close()`: once the prompt is of no interest, nor is what it made
    expect(webauthn.forgotten).toEqual([])
    lock.close()
  })

  it('never unlocks with an edited method, and seals to the same lock meanwhile', async () => {
    const name = uniqueDbName('edited-method')
    const lock = await Lock.open({ name })
    await lock.protect()
    await lock.addUnlockMethod(PASSKEY, HORSE)
    lock.lock()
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
      // The key of another passkey, which `add()` would take for this one's
      [PASSKEY, { ...passkey, publicKeys: [header.wrappingPublicKey.p256] }],
      // Another passkey of the user's
      [
        PASSKEY,
        {
          ...passkey,
          credentialId: (await new Vault(lock, 'app').generate('passkey')).credentialId,
        },
      ],
      ...wrapped.map((field): [UnlockMethod, unknown] => [
        HORSE,
        { ...stored, [field]: flip(stored[field]) },
      ]),
      [HORSE, { ...stored, passes: 1 }],
      [HORSE, { ...stored, memory: 1024 }],
    ]
    for (const [i, [method, edited]] of edits.entries()) {
      await putRawHeader(name, { ...header, methods: [edited] })
      await expect(lock.unlock(method), `edit ${i}`).rejects.toMatchObject({
        code: expect.stringMatching(/^(method-failed|cancelled|not-found|wrong-password)$/),
      })
      expect(await lock.state()).toBe('locked')
      expect(await opens(name, method), `edit ${i}`).toBe(false)
    }
    // Generated while an edited method was stored
    const key = await new Vault(lock, 'app').generate('ed25519')
    await putRawHeader(name, header)
    await lock.unlock(HORSE)
    await new Vault(lock, 'app').sign(key, MESSAGE)
    lock.close()
  })

  it('opens the lock with a passkey although the browser lost the key next to the password', async () => {
    const hmac = (extractable: boolean, usages: KeyUsage[], length = 256, hash = 'SHA-256') =>
      crypto.subtle.generateKey({ name: 'HMAC', hash, length }, extractable, usages)
    const name = uniqueDbName('lost-password-key')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    await lock.protect()
    await lock.addUnlockMethod(PASSKEY, HORSE)
    const key = await vault.generate('ed25519')
    const good = await readRawPasswordKey(name)
    lock.lock()

    for (const [stored, code] of [
      // What WebKit returns if the Keychain does not have, or give, the key it encrypts them under
      [null, 'method-failed'],
      [await hmac(true, ['sign']), 'method-failed'],
      [await hmac(false, ['verify']), 'method-failed'],
      [await hmac(false, ['sign', 'verify']), 'method-failed'],
      [await hmac(false, ['sign'], 512), 'method-failed'],
      [await hmac(false, ['sign'], 256, 'SHA-512'), 'method-failed'],
      [await hmac(false, ['sign']), 'wrong-password'],
    ] as const) {
      await putRawPasswordKey(name, stored)
      await expect(lock.unlock(HORSE)).rejects.toMatchObject({ code, retryable: false })
      expect(await lock.state()).toBe('locked')
      await lock.unlock()
      await vault.sign(key, MESSAGE)
      lock.lock()
    }
    // The passkey is the only way left then, although the password is still listed
    await putRawPasswordKey(name, null)
    await lock.unlock()
    const [{ id: passkeyId }] = (await lock.unlockMethods()) as [{ id: string }, unknown]
    await expect(lock.removeUnlockMethod(passkeyId)).rejects.toMatchObject({
      code: 'method-failed',
    })
    expect(await types(lock)).toEqual(['passkey', 'password'])
    lock.lock()
    // It may be back after a restart
    await putRawPasswordKey(name, good)
    await lock.unlock(HORSE)

    // A new password brings a new key, and takes it along when it goes
    await putRawPasswordKey(name, null)
    await lock.addUnlockMethod(PASSKEY, HORSE)
    lock.lock()
    await lock.unlock(HORSE)
    const [, { id }] = (await lock.unlockMethods()) as [unknown, { id: string }]
    await lock.removeUnlockMethod(id)
    expect(await readRawPasswordKey(name)).toBeUndefined()
    lock.close()
  })

  it('does not call the lock damaged when a passkey gives another secret', async () => {
    const lock = await Lock.open({ name: uniqueDbName('other-secret') })
    const vault = new Vault(lock, 'app')
    await lock.protect()
    await lock.addUnlockMethod(PASSKEY, HORSE)
    const passkey = await vault.add('passkey', { unlock: lock })
    const key = await vault.generate('ed25519')
    lock.lock()

    webauthn.config.prfResultOverride = { value: new Uint8Array(32).fill(7) }
    for (const call of [
      () => lock.unlock(),
      () => lock.addUnlockMethod(PASSKEY, password('another')),
      () => vault.sign(passkey, MESSAGE, { unlock: lock }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'method-failed', retryable: false })
      expect(await lock.state()).toBe('locked')
    }
    await lock.unlock(HORSE)
    await vault.sign(key, MESSAGE)
    lock.close()
  })

  it('stores no unlock method next to a lock that it does not open', async () => {
    const name = uniqueDbName('another-lock')
    const lock = await Lock.open({ name })
    await lock.protect()
    const before = (await readRawHeader(name)) as ProtectedHeader
    await lock.wipe()
    await lock.protect()
    // `wipe()` ends such a call by its signal. Storage is checked as well, as the models assume.
    const { signal } = new AbortController()
    const { unlock } = internalsOf(lock)
    await expect(
      unlock.addMethod(before, before.methods[0]!, undefined, signal),
    ).rejects.toMatchObject({ code: 'not-found' })
    await lock.unlock()
    lock.close()
  })

  it('judges each password by itself, and stays locked after lock()', async () => {
    const lock = await Lock.open({ name: uniqueDbName('password-race') })
    await lock.protect(HORSE)
    lock.lock()
    const outcomes = await Promise.allSettled([
      lock.unlock(password('wrong')),
      lock.unlock(HORSE),
      lock.unlock(HORSE),
    ])
    expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(await lock.state()).toBe('unlocked')

    lock.lock()
    const unlocking = lock.unlock(HORSE)
    lock.lock()
    await expect(unlocking).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('locked')
    lock.close()
  })
})
