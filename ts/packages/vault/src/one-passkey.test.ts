import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, copyBytes, equalBytes, toBase64Url } from './bytes.js'
import { type KeyInfo, Lock, type Signature, type UnlockMethod, Vault } from './index.js'
import { internalsOf } from './lock.js'
import { publicKeyCandidates, signedBytes } from './key-types/passkey.js'
import { P256_SPKI_PREFIX } from './p256-spki.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  passkeyOf,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
} from './test-helpers.js'

const VAULT = 'passkeys'
const ACCOUNT = new Uint8Array(20).fill(0xac)
const DIGEST = sha256(new Uint8Array([1, 2, 3]))
const HORSE: UnlockMethod = { type: 'password', password: 'correct horse' }
const using = (use: KeyInfo<'passkey'>): UnlockMethod => ({ type: 'passkey', use })

describe('One passkey that unlocks and signs', { timeout: 30_000 }, () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
    vi.restoreAllMocks()
  })

  const prompts = () => webauthn.createCalls + webauthn.getCalls
  const last = () => webauthn.credentials.at(-1)!

  /** Signs a digest with `key`, and verifies it. */
  async function signs(lock: Lock, key: KeyInfo<'passkey'>): Promise<boolean> {
    return verifies(key, await new Vault(lock, VAULT).sign(key, DIGEST, { prehashed: true }))
  }

  /** Verifies a signature of `DIGEST` without this package, as a contract would. */
  function verifies(
    key: KeyInfo<'passkey'>,
    { authenticatorData, clientDataJSON, signature }: Signature<'passkey'>,
  ): boolean {
    const { challenge } = JSON.parse(new TextDecoder().decode(clientDataJSON))
    expect(challenge).toBe(toBase64Url(DIGEST))
    const point = key.publicKey.subarray(P256_SPKI_PREFIX.byteLength)
    const signed = concatBytes(authenticatorData, sha256(clientDataJSON))
    return p256.verify(signature, signed, point, { prehash: true, lowS: false, format: 'der' })
  }

  it('has a passkey that is a key unlock too, with a prompt of its own', async () => {
    const lock = await Lock.open({ name: uniqueDbName('both'), requireProtection: true })
    const vault = new Vault(lock, VAULT)
    // The passkey comes first even so: it has nothing to seal
    const key = await vault.generate('passkey', { label: '@alice', appData: ACCOUNT })
    expect(await lock.state()).toBe('unprotected')
    await expect(vault.generate('ed25519')).rejects.toMatchObject({ code: 'unprotected' })
    expect(prompts()).toBe(1)

    const get = vi.spyOn(navigator.credentials, 'get')
    const protecting = lock.protect(using(key))
    expect(get).toHaveBeenCalledTimes(1) // Before any await, so within the user gesture
    expect(await protecting).toBeUndefined()
    expect(prompts()).toBe(2)
    expect((await vault.list()).keys).toEqual([key])
    expect(await lock.unlockMethods()).toEqual([
      { id: expect.any(String), type: 'passkey', credentialId: key.credentialId, rpId: key.rpId },
    ])

    const device = await vault.generate('ed25519')
    lock.lock()
    expect(await signs(lock, key)).toBe(true) // A passkey asks the user itself
    await expect(vault.sign(device, DIGEST)).rejects.toMatchObject({ code: 'locked' })
    await lock.unlock()
    await vault.sign(device, DIGEST)

    // Each goes on without the other
    await vault.delete(key)
    lock.lock()
    await lock.unlock()
    await vault.sign(device, DIGEST)
    lock.close()
  })

  it('protects the lock of a new device with the passkey of another one', async () => {
    const first = await Lock.open({ name: uniqueDbName('old-device') })
    const original = await new Vault(first, VAULT).generate('passkey', { appData: ACCOUNT })
    first.close()

    const lock = await Lock.open({ name: uniqueDbName('new-device'), requireProtection: true })
    const vault = new Vault(lock, VAULT)
    const key = await vault.add('passkey', { label: '@alice' })
    expect(key).toEqual({ ...original, createdAt: key.createdAt, label: '@alice' })
    await lock.protect(using(key))
    expect(webauthn.getCalls).toBe(3)
    const device = await vault.generate('ed25519')
    lock.lock()
    await lock.unlock()
    await vault.sign(device, DIGEST)
    lock.close()
  })

  it('leaves the lock as it was if the passkey does not do', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unusable') })
    const vault = new Vault(lock, VAULT)
    const key = await vault.generate('passkey')
    const rejects = async (code: string) => {
      await expect(lock.protect(using(key))).rejects.toMatchObject({ code })
      expect(await lock.state()).toBe('unprotected')
      expect((await vault.list()).keys).toEqual([key])
    }
    webauthn.config.prfMode = 'unsupported'
    await rejects('unsupported')
    webauthn.config.prfMode = 'inline'
    webauthn.config.rpIdOverride = 'elsewhere.example'
    await rejects('unavailable')
    webauthn.config.rpIdOverride = undefined

    // Another passkey answers than the one that was asked for
    await new Vault(lock, 'elsewhere').generate('passkey')
    const get = navigator.credentials.get.bind(navigator.credentials)
    const answering = vi.spyOn(navigator.credentials, 'get').mockImplementation((options) => {
      const allowCredentials = [{ type: 'public-key' as const, id: last().id }]
      return get({ ...options, publicKey: { ...options!.publicKey!, allowCredentials } })
    })
    await rejects('unavailable')
    answering.mockRestore()

    webauthn.deleteCredential(copyBytes(key.credentialId))
    await rejects('cancelled')
    expect(webauthn.forgotten).toEqual([])
    lock.close()
  })

  it('signs and unlocks the lock with one prompt', async () => {
    const name = uniqueDbName('sign-unlock')
    const first = await Lock.open({ name })
    const key = await new Vault(first, VAULT).generate('passkey', { appData: ACCOUNT })
    const device = await new Vault(first, 'app').generate('ed25519')
    await first.protect(using(key))
    first.close()

    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    const app = new Vault(lock, 'app')
    await expect(app.sign(device, DIGEST)).rejects.toMatchObject({ code: 'locked' })
    const get = vi.spyOn(navigator.credentials, 'get')
    const signing = vault.sign(key, DIGEST, { prehashed: true, unlock: lock })
    expect(get).toHaveBeenCalledTimes(1) // Before any await, so within the user gesture
    expect(verifies(key, await signing)).toBe(true)
    expect(await lock.state()).toBe('unlocked')
    await app.sign(device, DIGEST) // In another vault of the lock
    expect(get).toHaveBeenCalledTimes(1)

    // Unlocked already, it just signs, and asks for no secret
    await vault.sign(key, DIGEST, { unlock: lock })
    expect(get.mock.calls.map(([options]) => 'extensions' in options!.publicKey!)).toEqual([
      true,
      false,
    ])
    // Without the option, or after lock(), nothing is unlocked
    lock.lock()
    await vault.sign(key, DIGEST)
    expect(await lock.state()).toBe('locked')
    lock.close()
  })

  it('neither signs nor unlocks if one of them fails', async () => {
    const name = uniqueDbName('sign-unlock-fails')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    const key = await vault.generate('passkey')
    const both = () => vault.sign(key, DIGEST, { unlock: lock })
    const get = vi.spyOn(navigator.credentials, 'get')

    // Before any prompt: nothing to unlock, a passkey that does not, and no lock of this vault
    await expect(both()).rejects.toMatchObject({ code: 'unprotected' })
    await lock.protect(HORSE)
    lock.lock()
    await expect(both()).rejects.toMatchObject({ code: 'not-found' })
    const other = await Lock.open({ name })
    for (const unlock of [other, {}, null, true]) {
      const options = { unlock: unlock as Lock }
      await expect(vault.sign(key, DIGEST, options)).rejects.toThrow(TypeError)
    }
    expect(get).not.toHaveBeenCalled()

    // Another tab has it unlock the lock meanwhile
    await other.addUnlockMethod(HORSE, using(key))
    await both()
    expect(await lock.state()).toBe('unlocked')
    lock.lock()

    const fails = async (code: string) => {
      await expect(both()).rejects.toMatchObject({ code })
      expect(await lock.state()).toBe('locked')
    }
    webauthn.config.prfMode = 'unsupported'
    await fails('unsupported')
    webauthn.config.prfMode = 'inline'
    // The signature is not one of the stored key
    const record = (await readRawKey(name, VAULT, key.id)) as object
    const { publicKey } = await new Vault(other, 'elsewhere').generate('passkey')
    await putRawKey(name, { ...record, publicKey })
    await fails('corrupted')
    await putRawKey(name, record)
    // The passkey stops unlocking the lock while it is asked for
    const [password, passkey] = await other.unlockMethods()
    await other.unlock(HORSE)
    let removing: Promise<void> | undefined
    webauthn.config.onGet = () => {
      removing = other.removeUnlockMethod(passkey!.id)
    }
    await fails('not-found')
    await removing
    expect(await lock.unlockMethods()).toEqual([password])
    webauthn.config.onGet = undefined
    await other.addUnlockMethod(HORSE, using(key))
    await lock.state()

    webauthn.config.onGet = () => lock.lock()
    await fails('cancelled')
    webauthn.config.onGet = () => queueMicrotask(() => lock.close())
    await expect(both()).rejects.toMatchObject({ name: 'InvalidStateError' })
    other.close()
  })

  it('adds one next to a password, and does not add it twice', async () => {
    const lock = await Lock.open({ name: uniqueDbName('add-both') })
    await lock.protect(HORSE)
    lock.lock()
    const key = await new Vault(lock, VAULT).generate('passkey')
    await lock.addUnlockMethod(HORSE, using(key))
    expect(await lock.state()).toBe('locked')
    const [password, passkey] = await lock.unlockMethods()

    // The same passkey again replaces itself
    await lock.addUnlockMethod({ type: 'passkey' }, using(key))
    const methods = await lock.unlockMethods()
    expect(methods).toEqual([password, { ...passkey, id: expect.any(String) }])
    await lock.unlock()
    await lock.addUnlockMethod(HORSE, { type: 'password', password: 'next' })
    expect((await lock.unlockMethods()).map(({ type }) => type)).toEqual(['passkey', 'password'])
    lock.close()
  })

  it('asks the same passkey for another secret in every lock', async () => {
    type Extensions = { prf?: { eval?: { first: Uint8Array } } } | undefined
    const create = vi.spyOn(navigator.credentials, 'create')
    const get = vi.spyOn(navigator.credentials, 'get')
    const lock = await Lock.open({ name: uniqueDbName('secrets') })
    const other = await Lock.open({ name: uniqueDbName('secrets-other') })
    const key = await new Vault(lock, VAULT).generate('passkey')
    const inputs: string[] = []
    // The last is what `wipe()` and starting over gives
    for (const opened of [lock, other, lock]) {
      await opened.wipe()
      create.mockClear()
      get.mockClear()
      await opened.protect(using(key))
      opened.lock()
      await opened.unlock()
      const asked = [...create.mock.calls, ...get.mock.calls].flatMap(([options]) => {
        const { prf } = (options?.publicKey?.extensions as Extensions) ?? {}
        return prf?.eval ? [toBase64Url(prf.eval.first)] : []
      })
      expect(asked).toHaveLength(2)
      expect(asked[1]).toBe(asked[0])
      inputs.push(asked[0]!)
    }
    expect(new Set(inputs).size).toBe(3)
    lock.close()
    other.close()
  })

  it('takes no record for the passkey that says something else, even one stored meanwhile', async () => {
    const name = uniqueDbName('conflict')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    const vault = new Vault(lock, VAULT)
    const donorName = uniqueDbName('conflict-donor')
    const donor = await Lock.open({ name: donorName })
    const key = await new Vault(donor, VAULT).generate('passkey')
    const { publicKey } = await new Vault(donor, VAULT).generate('passkey')
    webauthn.deleteCredential(last().id)
    const record = (await readRawKey(donorName, VAULT, key.id)) as object
    const header = await readRawHeader(name)
    for (const wrong of [{ publicKey }, { appData: ACCOUNT }, { rpId: 'other.example' }]) {
      await vault.delete(key)
      // Planted after the vault looked for the key
      let gets = 0
      webauthn.config.onGet = () => {
        gets += 1
        if (gets === 2) void putRawKey(name, { ...record, ...wrong })
      }
      await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
      expect(gets).toBe(2)
      expect(await readRawHeader(name)).toEqual(header)
      // A bad key record breaks only itself
      expect(await lock.state()).toBe('unlocked')
    }
    lock.close()
    donor.close()
  })

  it('does not mind what the app does with the bytes it gets', async () => {
    const lock = await Lock.open({ name: uniqueDbName('shared-bytes') })
    const key = await new Vault(lock, VAULT).generate('passkey')
    const protecting = lock.protect(using(key))
    key.credentialId.fill(0)
    await protecting
    const [method] = await lock.unlockMethods()
    ;(method as typeof key).credentialId.fill(0)
    lock.lock()
    await lock.unlock()
    lock.close()
  })

  it('never has a passkey forgotten that may still sign elsewhere', async () => {
    const lock = await Lock.open({ name: uniqueDbName('keep') })
    const key = await new Vault(lock, VAULT).generate('passkey')
    await lock.protect(using(key))
    lock.lock()
    await lock.unlock()
    await lock.addUnlockMethod({ type: 'passkey' }, HORSE)
    const [method] = await lock.unlockMethods()
    await lock.removeUnlockMethod(method!.id)
    expect(await signs(lock, key)).toBe(true)
    await lock.wipe()
    expect(webauthn.forgotten).toEqual([])

    // Nor when protecting fails
    const failing = vi.spyOn(crypto.subtle, 'wrapKey').mockRejectedValue(new Error('failed'))
    await expect(lock.protect(using(key))).rejects.toMatchObject({ code: 'unavailable' })
    expect(webauthn.forgotten).toEqual([])
    // But the one it created for nothing
    await expect(lock.protect()).rejects.toMatchObject({ code: 'unavailable' })
    failing.mockRestore()
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    lock.close()
  })

  it('adds the passkey that unlocks the lock as a key, with one prompt', async () => {
    for (const mode of ['inline', 'two-step'] as const) {
      const name = uniqueDbName(`promote-${mode}`)
      webauthn.config.prfMode = mode
      const lock = await Lock.open({ name })
      const vault = new Vault(lock, VAULT)
      /** Adds the passkey, and returns the key and how many prompts that took. */
      const add = async (to = vault) => {
        const before = prompts()
        return [await to.add('passkey', { label: 'mine' }), prompts() - before] as const
      }
      // Right after it was created for the lock, which says what its public key is
      await lock.protect()
      const [key, count] = await add()
      expect(count).toBe(1)
      expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
      expect(key).not.toHaveProperty('appData')
      expect(await signs(lock, key)).toBe(true)
      expect(await add()).toEqual([key, 1])
      await vault.delete(key)
      lock.close()

      // Later, after unlocking with it, of which locking again takes nothing away
      const later = await Lock.open({ name })
      const again = new Vault(later, VAULT)
      await later.unlock()
      later.lock()
      const [added, prompted] = await add(again)
      expect([added.id, prompted]).toEqual([key.id, 1])
      expect(added.publicKey).toEqual(key.publicKey)
      expect(await signs(later, added)).toBe(true)

      // Any other passkey takes two, and so does this one where it unlocked nothing
      const other = await new Vault(later, 'elsewhere').generate('passkey')
      webauthn.config.forceCredentialId = other.credentialId
      const [, two] = await add(new Vault(later, 'elsewhere'))
      expect(two).toBe(1) // Stored there already
      later.close()
      webauthn.deleteCredential(copyBytes(other.credentialId))
      const stranger = await Lock.open({ name: uniqueDbName('stranger') })
      const [same, full] = await add(new Vault(stranger, VAULT))
      expect([same.id, full]).toEqual([key.id, 2])
      stranger.close()
    }
  })

  it('unlocks the lock and adds its passkey as a key with one prompt', async () => {
    const name = uniqueDbName('unlock-add')
    const [old, created] = [uniqueDbName('unlock-add-old'), uniqueDbName('unlock-add-created')]
    const owner = await Lock.open({ name: old })
    const made = await new Vault(owner, VAULT).generate('passkey', { appData: ACCOUNT })
    owner.close()

    /** Adds the passkey of `lock`, and returns the key and how many prompts that took. */
    const add = async (lock: Lock, vault = VAULT) => {
      const before = prompts()
      const key = await new Vault(lock, vault).add('passkey', { label: 'mine', unlock: lock })
      return [key, prompts() - before] as const
    }
    for (const [database, use, prf] of [
      [created, undefined, 'inline'],
      [`${created}-two-step`, undefined, 'two-step'],
      [name, 'existing', 'inline'],
      [`${name}-named`, made, 'inline'],
    ] as const) {
      webauthn.config.prfMode = prf
      if (use) webauthn.config.forceCredentialId = made.credentialId
      const lock = await Lock.open({ name: database, requireProtection: true })
      await lock.protect({ type: 'passkey', ...(use && { use }) })
      const [stored] = await lock.unlockMethods()
      if (stored?.type !== 'passkey') throw new Error('No passkey')
      // One just created for the lock is known, and one there was takes two signatures
      webauthn.config.forceCredentialId = use && stored.credentialId
      const [key, count] = await add(lock)
      expect(count).toBe(use ? 1 : 0)
      expect(key.credentialId).toEqual(stored.credentialId)
      expect(key.appData).toEqual(use && ACCOUNT)
      expect(await signs(lock, key)).toBe(true)
      await new Vault(lock, VAULT).delete(key)
      lock.close()

      const later = await Lock.open({ name: database })
      const get = vi.spyOn(navigator.credentials, 'get').mockClear()
      const adding = add(later)
      expect(get).toHaveBeenCalledTimes(1) // Before any await, so within the user gesture
      const [again, once] = await adding
      expect(once).toBe(1)
      expect({ ...again, createdAt: key.createdAt }).toEqual(key)
      expect(await later.state()).toBe('unlocked')
      expect(await signs(later, again)).toBe(true)

      // Unlocked by it, it takes none, whether or not the vault has it
      expect(await add(later)).toEqual([again, 0])
      await new Vault(later, VAULT).delete(again)
      const [readded, none] = await add(later)
      expect([readded.id, none]).toEqual([key.id, 0])
      // One of a vault stays in that vault, and what a lock created can be in any
      const elsewhere = add(later, 'elsewhere')
      if (use) await expect(elsewhere).rejects.toMatchObject({ code: 'not-found' })
      else expect((await elsewhere)[1]).toBe(0)
      expect(await later.state()).toBe('unlocked')

      // Without the option, the user picks one
      const before = prompts()
      webauthn.config.forceCredentialId = key.credentialId
      await new Vault(later, VAULT).add('passkey')
      expect(prompts() - before).toBe(1)
      later.close()
    }

    // A record that does not match is noticed even without a prompt
    const lock = await Lock.open({ name })
    const [key] = await add(lock)
    const record = (await readRawKey(name, VAULT, key.id)) as object
    const publicKey = webauthn.credentials.find(({ id }) => !equalBytes(id, key.credentialId))!
    for (const edit of [
      { publicKey: publicKey.publicKeySpki },
      { rpId: 'other.example' },
      { appData: new Uint8Array(1) },
    ]) {
      await putRawKey(name, { ...record, ...edit })
      await expect(add(lock)).rejects.toMatchObject({ code: 'corrupted' })
    }

    // Nothing is left to go by after a wipe
    await lock.wipe()
    await lock.protect(HORSE)
    webauthn.config.forceCredentialId = made.credentialId
    expect((await add(lock))[1]).toBe(2)
    lock.close()
  })

  it('takes one prompt for a new account, and none for more of them in the same popup', async () => {
    const name = uniqueDbName('new-account')
    const lock = await Lock.open({ name, requireProtection: true })
    const appData = copyBytes(ACCOUNT)
    const create = vi.spyOn(navigator.credentials, 'create')
    const protecting = lock.protect({ type: 'passkey', label: '@alice', appData })
    appData.fill(0)
    await protecting
    const key = await new Vault(lock, VAULT).add('passkey', { label: '@alice', unlock: lock })
    expect(prompts()).toBe(1)
    expect(create.mock.lastCall![0]!.publicKey!.user.name).toBe('@alice')
    expect(key).toMatchObject({ appData: ACCOUNT, label: '@alice' })
    expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
    lock.close()

    // A later popup that starts with a signature, which unlocks too
    const later = await Lock.open({ name })
    let before = prompts()
    await new Vault(later, VAULT).sign(key, DIGEST, { unlock: later })
    const again = await new Vault(later, VAULT).add('passkey', { unlock: later })
    const second = await new Vault(later, 'second').add('passkey', { unlock: later })
    const device = await new Vault(later, 'second').generate('ed25519')
    await new Vault(later, 'second').sign(device, DIGEST)
    expect(prompts() - before).toBe(1)
    expect(again).toEqual(key)
    expect(second.publicKey).toEqual(key.publicKey)
    expect(second.id).not.toBe(key.id)

    // An unlock method added to a lock is no different
    before = prompts()
    await later.addUnlockMethod({ type: 'passkey' }, { type: 'passkey', appData: ACCOUNT })
    const added = await new Vault(later, VAULT).add('passkey', { unlock: later })
    expect(prompts() - before).toBe(2)
    expect(added.credentialId).toEqual(last().id)
    later.close()

    // Another device learns whose passkey it is
    const other = await Lock.open({ name: uniqueDbName('new-account-other') })
    webauthn.config.forceCredentialId = key.credentialId
    const found = await new Vault(other, VAULT).add('passkey')
    expect(found).toMatchObject({ id: key.id, publicKey: key.publicKey, appData: ACCOUNT })
    other.close()
  })

  it('adds the passkey of the lock and no other', async () => {
    const old = await Lock.open({ name: uniqueDbName('only-that-old') })
    const mine = await new Vault(old, VAULT).generate('passkey', { appData: ACCOUNT })
    const other = await new Vault(old, VAULT).generate('passkey')
    old.close()
    const name = uniqueDbName('only-that')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    webauthn.config.forceCredentialId = mine.credentialId
    await lock.protect({ type: 'passkey', use: 'existing' })

    // Its key is not settled yet, so it is asked for by name, right within the user gesture
    const get = vi.spyOn(navigator.credentials, 'get').mockClear()
    const adding = vault.add('passkey', { unlock: lock })
    expect(get).toHaveBeenCalledTimes(1)
    const { allowCredentials } = get.mock.lastCall![0]!.publicKey!
    expect(allowCredentials!.map(({ id }) => id)).toEqual([mine.credentialId])
    const added = await adding
    expect(added.id).toBe(mine.id)

    // What the app does with the bytes it got does not reach the lock
    const id = copyBytes(added.credentialId)
    added.credentialId.fill(0)
    added.publicKey.fill(0)
    await vault.delete(added)
    lock.lock()
    await lock.unlock()
    const first = await vault.add('passkey', { unlock: lock })
    first.credentialId.fill(0)
    first.publicKey.fill(0)
    await vault.delete(first)
    const before = prompts()
    const again = await vault.add('passkey', { unlock: lock })
    expect(prompts() - before).toBe(0)
    expect(again.credentialId).toEqual(id)
    expect(await signs(lock, again)).toBe(true)
    lock.lock()
    await vault.sign(again, DIGEST, { unlock: lock })
    await vault.delete(again)
    ;(await vault.add('passkey', { unlock: lock })).publicKey.fill(0)
    await vault.delete(again)
    expect((await vault.add('passkey', { unlock: lock })).publicKey).toEqual(again.publicKey)
    await vault.delete(again)
    lock.close()

    // An authenticator that names no user has to be asked without naming the passkey
    webauthn.config.omitUserHandle = true
    const silent = await Lock.open({ name })
    webauthn.config.onGet = () => {
      webauthn.config.onGet = () => {
        webauthn.config.forceCredentialId = other.credentialId
      }
    }
    await expect(new Vault(silent, VAULT).add('passkey', { unlock: silent })).rejects.toMatchObject(
      { code: 'not-found' },
    )
    webauthn.config.onGet = undefined
    expect((await new Vault(silent, VAULT).list()).keys).toEqual([])
    silent.close()
  })

  it('adds nothing once the lock is locked or wiped meanwhile', async () => {
    for (const end of ['lock', 'wipe'] as const) {
      const old = await Lock.open({ name: uniqueDbName('ended-old') })
      const mine = await new Vault(old, VAULT).generate('passkey')
      old.close()
      const lock = await Lock.open({ name: uniqueDbName(`ended-${end}`) })
      webauthn.config.forceCredentialId = mine.credentialId
      await lock.protect({ type: 'passkey', use: 'existing' })
      const { get } = navigator.credentials
      navigator.credentials.get = async (options) => {
        const credential = await get(options)
        await lock[end]()
        return credential
      }
      const adding = new Vault(lock, VAULT).add('passkey', { unlock: lock })
      await expect(adding).rejects.toMatchObject({ code: 'cancelled' })
      navigator.credentials.get = get
      expect(await lock.state()).toBe(end === 'lock' ? 'locked' : 'empty')
      expect((await new Vault(lock, VAULT).list()).keys).toEqual([])
      lock.close()
    }
  })

  it('stores what creating a passkey said about its key, also if it took two steps', async () => {
    for (const mode of ['inline', 'two-step'] as const) {
      const name = uniqueDbName(`known-${mode}`)
      webauthn.config.prfMode = mode
      const lock = await Lock.open({ name })
      await lock.protect()
      const { publicKeys } = passkeyOf(await readRawHeader(name))
      expect(publicKeys).toHaveLength(1)
      expect(equalBytes(publicKeys[0]!, last().publicKeySpki)).toBe(true)
      lock.close()
    }
  })

  it('keeps out a passkey whose id the lock could not be read with', async () => {
    const name = uniqueDbName('bad-id')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    await new Vault(lock, VAULT).generate('passkey')
    for (const length of [0, 1024]) {
      webauthn.credentials.push({ ...last(), id: new Uint8Array(length) })
      const adding = lock.addUnlockMethod(HORSE, { type: 'passkey', use: 'existing' })
      await expect(adding).rejects.toMatchObject({ code: 'unavailable' })
    }
    expect(await lock.unlockMethods()).toHaveLength(1)
    lock.close()
  })

  it('prompts again if the unlocking passkey does not say which key it is', async () => {
    for (const omitted of [true, 'empty'] as const) {
      const name = uniqueDbName(`unlock-add-silent-${omitted}`)
      webauthn.config.omitUserHandle = omitted
      const protecting = await Lock.open({ name })
      await protecting.protect()
      protecting.close()
      const lock = await Lock.open({ name })
      const before = prompts()
      const key = await new Vault(lock, VAULT).add('passkey', { unlock: lock })
      expect(prompts() - before).toBe(2)
      expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
      lock.close()
    }
  })

  it('does not take a passkey that was removed from the lock for its own', async () => {
    const name = uniqueDbName('removed')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    await lock.protect()
    await lock.addUnlockMethod({ type: 'passkey' }, HORSE)
    await other.unlock()
    const [method] = await lock.unlockMethods()
    await lock.removeUnlockMethod(method!.id)
    await other.state()
    for (const opened of [lock, other]) {
      // Unlocked still, so that the user is asked, as if a password had unlocked it
      webauthn.config.nextGetError = new DOMException('Closed', 'NotAllowedError')
      const adding = new Vault(opened, VAULT).add('passkey', { unlock: opened })
      await expect(adding).rejects.toMatchObject({ code: 'cancelled' })
      opened.close()
    }
  })

  it('adds only a passkey that unlocks the lock by now, if any does', async () => {
    const name = uniqueDbName('by-now')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    const add = () => vault.add('passkey', { unlock: lock })
    await lock.protect()
    const first = last()
    await lock.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const second = last()
    const ids = async () => (await lock.unlockMethods()).map(({ id }) => id)

    // The one it remembers is removed here, so the user picks: the other one of the lock will do
    await lock.removeUnlockMethod((await ids())[1]!)
    webauthn.config.forceCredentialId = second.id
    await expect(add()).rejects.toMatchObject({ code: 'not-found' })
    webauthn.config.forceCredentialId = first.id
    expect((await add()).credentialId).toEqual(first.id)

    // The one it remembers is removed in another tab, which it finds out by itself
    await vault.delete((await vault.list()).keys[0]!)
    await lock.addUnlockMethod({ type: 'passkey' }, HORSE)
    const other = await Lock.open({ name })
    await other.unlock(HORSE)
    await other.removeUnlockMethod((await ids())[0]!)
    await expect(add()).rejects.toMatchObject({ code: 'not-found' })
    expect((await vault.list()).keys).toEqual([])

    // Nor does the next lock bring back what it remembers, even if it has the same passkey
    await lock.addUnlockMethod(HORSE, { type: 'passkey' })
    const { id: credentialId, rpId } = last()
    await lock.wipe()
    const next = await Lock.open({ name })
    await next.protect(HORSE)
    await next.addUnlockMethod(HORSE, { type: 'passkey', use: { credentialId, rpId } })
    await lock.unlock(HORSE)
    webauthn.config.forceCredentialId = undefined
    webauthn.config.nextGetError = new DOMException('Closed', 'NotAllowedError')
    await expect(add()).rejects.toMatchObject({ code: 'cancelled' })
    for (const opened of [lock, other, next]) opened.close()
  })

  it('remembers what it learned of a passkey, whatever it was asked for', async () => {
    // Who it is for is said at creation, even if the authenticator leaves it out later
    const lock = await Lock.open({ name: uniqueDbName('remember-user') })
    await lock.protect({ type: 'passkey', appData: ACCOUNT })
    lock.lock()
    webauthn.config.omitUserHandle = true
    let before = prompts()
    const key = await new Vault(lock, VAULT).add('passkey', { unlock: lock })
    expect(prompts() - before).toBe(1)
    expect(key.appData).toEqual(ACCOUNT)
    webauthn.config.omitUserHandle = false

    // Two signatures say which key it is, also if the second one was for adding a password
    const device = await Lock.open({ name: uniqueDbName('remember-proof') })
    await device.protect(using(key))
    await device.addUnlockMethod({ type: 'passkey' }, HORSE)
    before = prompts()
    const added = await new Vault(device, VAULT).add('passkey', { unlock: device })
    expect(prompts() - before).toBe(0)
    expect(added.publicKey).toEqual(key.publicKey)
    lock.close()
    device.close()
  })

  it('adds no passkey that another tab removes from the lock during the second prompt', async () => {
    const name = uniqueDbName('removed-between')
    const other = await Lock.open({ name })
    await other.protect()
    const { id } = last()
    await other.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    await other.addUnlockMethod({ type: 'passkey' }, HORSE)
    const lock = await Lock.open({ name })
    await lock.unlock(HORSE)
    const { get } = navigator.credentials
    let asked = 0
    webauthn.config.forceCredentialId = id
    navigator.credentials.get = async (options) => {
      if (++asked === 2) {
        const methods = await other.unlockMethods()
        const method = methods.find(
          (one) => one.type === 'passkey' && equalBytes(one.credentialId, id),
        )
        await other.removeUnlockMethod(method!.id)
      }
      return get(options)
    }
    const adding = new Vault(lock, VAULT).add('passkey', { unlock: lock })
    await expect(adding).rejects.toMatchObject({ code: 'not-found' })
    navigator.credentials.get = get
    expect(asked).toBe(2)
    expect((await new Vault(lock, VAULT).list()).keys).toEqual([])
    lock.close()
    other.close()
  })

  it('remembers a passkey by bytes of its own, not those of a signature it returned', async () => {
    const lock = await Lock.open({ name: uniqueDbName('returned-bytes') })
    const vault = new Vault(lock, VAULT)
    await lock.protect()
    const key = await vault.add('passkey', { unlock: lock })
    lock.lock()
    const signature = await vault.sign(key, DIGEST, { unlock: lock })
    signature.signature.fill(0)
    structuredClone(signature, {
      transfer: [signature.authenticatorData.buffer, signature.clientDataJSON.buffer],
    })
    const before = prompts()
    const elsewhere = await new Vault(lock, 'elsewhere').add('passkey', { unlock: lock })
    expect(prompts() - before).toBe(0)
    expect(elsewhere.publicKey).toEqual(key.publicKey)
    lock.close()
  })

  it('asks only once for what one prompt tells, however many vaults it is for', async () => {
    const name = uniqueDbName('learned')
    const made = await Lock.open({ name })
    await made.protect({ type: 'passkey', appData: ACCOUNT })
    made.close()
    const count = async (lock: Lock, vault: string) => {
      const before = prompts()
      const key = await new Vault(lock, vault).add('passkey', { unlock: lock })
      expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
      expect(key.appData).toEqual(ACCOUNT)
      return prompts() - before
    }

    // The user handle, which an authenticator left out while it was asked for this passkey
    webauthn.config.omitUserHandle = true
    const lock = await Lock.open({ name })
    await lock.unlock()
    expect([await count(lock, 'a'), await count(lock, 'b')]).toEqual([1, 0])
    webauthn.config.omitUserHandle = undefined
    lock.close()

    // The public key, which takes two signatures if the passkey was made elsewhere
    webauthn.config.forceCredentialId = last().id
    const device = await Lock.open({ name: uniqueDbName('learned-existing') })
    await device.protect({ type: 'passkey', use: 'existing' })
    expect([await count(device, 'a'), await count(device, 'b')]).toEqual([1, 0])
    device.close()

    // Also from a call that let the user pick
    const plain = await Lock.open({ name: uniqueDbName('learned-plain') })
    await plain.protect({ type: 'passkey', use: 'existing' })
    await new Vault(plain, 'a').add('passkey')
    expect(await count(plain, 'b')).toBe(0)

    // But not of a passkey that is no longer the last one
    const { unlock } = internalsOf(plain)
    const older = unlock.seen!
    webauthn.config.forceCredentialId = undefined
    await plain.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    unlock.learn(older)
    expect(unlock.seen!.credentialId).toEqual(last().id)
    plain.close()
  })

  it('does not add another passkey of the lock than the one that unlocked it', async () => {
    const name = uniqueDbName('other-of-the-lock')
    const made = await Lock.open({ name })
    await made.protect()
    const first = last().id
    await made.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const second = last().id
    made.close()

    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    // Without the user handle, `add()` has to ask, and cannot say for which passkey
    webauthn.config.omitUserHandle = true
    webauthn.config.forceCredentialId = second
    await lock.unlock()
    webauthn.config.omitUserHandle = undefined

    webauthn.config.forceCredentialId = first
    await expect(vault.add('passkey', { unlock: lock })).rejects.toMatchObject({
      code: 'not-found',
    })
    expect((await vault.list()).keys).toEqual([])
    webauthn.config.forceCredentialId = second
    expect((await vault.add('passkey', { unlock: lock })).credentialId).toEqual(second)
    lock.close()
  })

  it('takes no word of a stored key for the public key of the passkey', async () => {
    const name = uniqueDbName('edited-key')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    await lock.protect()
    const key = await vault.add('passkey', { unlock: lock })
    // A signature that repeats fits the other key it could be from just as well
    webauthn.config.deterministic = true
    const candidates = publicKeyCandidates(signedBytes(await vault.sign(key, DIGEST)))
    const wrong = candidates.find((other) => !equalBytes(other, key.publicKey))
    await putRawKey(name, {
      ...((await readRawKey(name, VAULT, key.id)) as object),
      publicKey: wrong,
    })
    lock.lock()
    await vault.sign(key, DIGEST, { unlock: lock })
    const elsewhere = await new Vault(lock, 'elsewhere').add('passkey', { unlock: lock })
    expect(elsewhere.publicKey).toEqual(key.publicKey)
    await expect(vault.add('passkey', { unlock: lock })).rejects.toMatchObject({
      code: 'corrupted',
    })
    lock.close()
  })

  it('says that adding was cancelled, whenever the lock is locked', async () => {
    const lock = await Lock.open({ name: uniqueDbName('cancelled') })
    const vault = new Vault(lock, VAULT)
    const add = () => vault.add('passkey', { unlock: lock })
    await lock.protect()

    // Between unlocking and adding
    lock.lock()
    const unlocking = internalsOf(lock)
      .unlock.unlockByPasskey()
      .then(() => lock.lock())
    await expect(add()).rejects.toMatchObject({ code: 'cancelled' })
    await unlocking
    expect((await vault.list()).keys).toEqual([])

    // With the passkey in the vault already
    await add()
    const adding = add()
    lock.lock()
    await expect(adding).rejects.toMatchObject({ code: 'cancelled' })

    // While the key is written
    const [added] = (await vault.list()).keys
    await vault.delete(added!)
    const { transaction } = IDBDatabase.prototype
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction')
    spy.mockImplementation(function (this: IDBDatabase, stores, mode, options) {
      if (mode === 'readwrite') queueMicrotask(() => lock.lock())
      return transaction.call(this, stores, mode, options)
    })
    await expect(add()).rejects.toMatchObject({ code: 'cancelled' })
    spy.mockRestore()
    expect((await vault.list()).keys).toEqual([])

    // With a second call of the same kind, whose key the first one stored
    const off = lock.onChange(() => lock.lock())
    await lock.unlock()
    const both = await Promise.allSettled([add(), add()])
    off()
    expect(both.map((one) => (one.status === 'rejected' ? one.reason.code : 'added'))).toEqual([
      'added',
      'cancelled',
    ])

    // With the page out of focus, which looks like a prompt that could not start
    const device = await Lock.open({ name: uniqueDbName('cancelled-focus') })
    await device.protect({ type: 'passkey', use: 'existing' })
    let focused = true
    vi.stubGlobal('document', { hasFocus: () => focused })
    webauthn.config.onGet = () => {
      focused = false
      device.lock()
    }
    const unfocused = new Vault(device, VAULT).add('passkey', { unlock: device })
    await expect(unfocused).rejects.toMatchObject({ code: 'cancelled' })
    vi.unstubAllGlobals()
    webauthn.config.onGet = undefined
    lock.close()
    device.close()
  })

  it('adds nothing with a lock that no passkey unlocks, or that is not the one of the vault', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unlock-add-refused') })
    const other = await Lock.open({ name: uniqueDbName('unlock-add-other') })
    const vault = new Vault(lock, VAULT)
    const add = (unlock: unknown) => vault.add('passkey', { unlock: unlock as Lock })
    for (const bad of [other, null, true, {}]) await expect(add(bad)).rejects.toThrow(TypeError)
    // @ts-expect-error only for add()
    await expect(vault.generate('passkey', { unlock: lock })).rejects.toThrow(TypeError)
    await expect(add(lock)).rejects.toMatchObject({ code: 'unprotected' })
    await lock.protect(HORSE)
    lock.lock()
    await expect(add(lock)).rejects.toMatchObject({ code: 'not-found' })
    expect(prompts()).toBe(0)

    await lock.addUnlockMethod(HORSE, { type: 'passkey' })
    webauthn.config.nextGetError = new DOMException('Closed', 'NotAllowedError')
    await expect(add(lock)).rejects.toMatchObject({ code: 'cancelled' })
    expect(await lock.state()).toBe('locked')
    expect((await vault.list()).keys).toEqual([])
    lock.close()
    other.close()
  })

  it('takes one prompt to protect a new device with a passkey there is, and one to add it', async () => {
    const old = await Lock.open({ name: uniqueDbName('old') })
    const made = await new Vault(old, VAULT).generate('passkey', { appData: ACCOUNT })
    await old.protect(using(made))
    for (const original of [
      made,
      // One that a lock created, which carries nothing
      await (async () => {
        await old.addUnlockMethod(using(made), { type: 'passkey' })
        return new Vault(old, VAULT).add('passkey')
      })(),
    ]) {
      const lock = await Lock.open({ name: uniqueDbName('new'), requireProtection: true })
      const vault = new Vault(lock, VAULT)
      const pick = () => {
        webauthn.config.forceCredentialId = original.credentialId
        return prompts()
      }
      let before = pick()
      await lock.protect({ type: 'passkey', use: 'existing' })
      expect(prompts() - before).toBe(1)
      expect((await vault.list()).keys).toEqual([])
      before = pick()
      const key = await vault.add('passkey')
      expect(prompts() - before).toBe(1)
      expect(key).toEqual({ ...original, createdAt: key.createdAt })
      expect(await signs(lock, key)).toBe(true)
      lock.lock()
      await vault.sign(key, DIGEST, { unlock: lock })
      expect(await lock.state()).toBe('unlocked')
      await lock.wipe()
      lock.close()
    }
    // It may still be in use on the old device
    expect(webauthn.forgotten).toEqual([])

    // Without one, or one that cannot unlock, nothing changes
    webauthn.credentials.length = 0
    const lock = await Lock.open({ name: uniqueDbName('none') })
    const existing = { type: 'passkey', use: 'existing' } as const
    await expect(lock.protect(existing)).rejects.toMatchObject({ code: 'cancelled' })
    webauthn.config.prfMode = 'unsupported'
    await new Vault(old, VAULT).generate('passkey')
    await expect(lock.protect(existing)).rejects.toMatchObject({ code: 'unsupported' })
    expect(await lock.state()).toBe('empty')
    expect(webauthn.forgotten).toEqual([])
    lock.close()
    old.close()
  })

  it('uses the relying party it is given for every passkey', async () => {
    const name = uniqueDbName('rp')
    const rpId = 'wallet.example'
    const lock = await Lock.open({ name, rpId })
    const key = await new Vault(lock, VAULT).generate('passkey')
    await lock.protect(using(key))
    expect(last().rpId).toBe(rpId)
    lock.lock()
    await lock.unlock()
    expect(await signs(lock, key)).toBe(true)
    const fresh = uniqueDbName('rp-add')
    const adopting = await Lock.open({ name: fresh, rpId })
    expect((await new Vault(adopting, VAULT).add('passkey')).id).toBe(key.id)

    // One stored next to the passkey that is not its own is noticed
    const record = (await readRawKey(fresh, VAULT, key.id)) as object
    await putRawKey(fresh, { ...record, rpId: 'lock.example' })
    await expect(signs(adopting, key)).rejects.toMatchObject({ code: 'corrupted' })
    await expect(new Vault(adopting, VAULT).add('passkey')).rejects.toMatchObject({
      code: 'corrupted',
    })
    await adopting.wipe()

    adopting.close()

    // An app that moves to another one keeps the passkeys it has, and adds new ones there
    const moved = await Lock.open({ name })
    await moved.unlock()
    expect(await signs(moved, key)).toBe(true)
    await expect(new Vault(moved, VAULT).add('passkey')).rejects.toMatchObject({
      code: 'cancelled',
    })
    await moved.addUnlockMethod({ type: 'passkey' }, using(key))
    await moved.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const [before, after] = await moved.unlockMethods()
    expect([before, after]).toMatchObject([{ rpId }, { rpId: 'lock.example' }])
    const get = vi.spyOn(navigator.credentials, 'get')
    for (const [opened, asked] of [
      [moved, last()],
      [lock, webauthn.credentials[0]!],
    ] as const) {
      opened.lock()
      await opened.unlock()
      const { publicKey } = get.mock.lastCall![0]!
      expect(publicKey!.rpId).toBe(asked.rpId)
      expect(publicKey!.allowCredentials!.map(({ id }) => id)).toEqual([asked.id])
    }
    moved.close()

    webauthn.config.rpIdOverride = 'lock.example'
    await expect(signs(lock, key)).rejects.toMatchObject({ code: 'corrupted' })
    await expect(signs(lock, { ...key, rpId: '' })).rejects.toThrow(TypeError)
    await expect(new Vault(lock, VAULT).generate('passkey')).rejects.toMatchObject({
      code: 'unavailable',
    })
    webauthn.config.rpIdOverride = undefined
    lock.close()
    for (const bad of [
      '',
      1,
      null,
      'ex ample',
      'bücher.example',
      'Wallet.example',
      '.wallet.example',
      'https://wallet.example',
      'a'.repeat(254),
    ]) {
      await expect(Lock.open({ name, rpId: bad as string })).rejects.toThrow(TypeError)
    }
  })

  it('carries app data in the passkey, and compares it with what is stored', async () => {
    const name = uniqueDbName('app-data')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, VAULT)
    const data = new Uint8Array(40).fill(7)
    const pending = vault.generate('passkey', { appData: data })
    data.fill(0)
    const key = await pending
    expect(key.appData).toEqual(new Uint8Array(40).fill(7))
    expect(last().userId).toHaveLength(64)
    expect(await vault.add('passkey')).toEqual(key)

    const record = (await readRawKey(name, VAULT, key.id)) as Record<string, unknown>
    for (const appData of [new Uint8Array(40), new Uint8Array(1)]) {
      await putRawKey(name, { ...record, appData })
      await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
      await expect(signs(lock, key)).rejects.toMatchObject({ code: 'corrupted' })
    }
    const { appData: _, ...without } = record
    await putRawKey(name, without)
    await expect(vault.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    await expect(signs(lock, key)).rejects.toMatchObject({ code: 'corrupted' })
    // An authenticator may leave out what it carries
    webauthn.config.omitUserHandle = true
    expect(await signs(lock, key)).toBe(true)
    for (const appData of [new Uint8Array(), new Uint8Array(41), 'text', undefined]) {
      await putRawKey(name, { ...record, appData })
      expect((await vault.list()).unreadable).toHaveLength(1)
    }

    const plain = await new Vault(lock, 'plain').generate('passkey')
    expect(plain).not.toHaveProperty('appData')
    expect(last().userId).toHaveLength(24)
    lock.close()
  })

  it('refuses malformed options before any prompt', async () => {
    const lock = await Lock.open({ name: uniqueDbName('malformed') })
    const vault = new Vault(lock, VAULT)
    const bad = (value: unknown) => value as never
    for (const appData of [new Uint8Array(), new Uint8Array(41), 'text', null]) {
      await expect(vault.generate('passkey', bad({ appData }))).rejects.toThrow(TypeError)
    }
    // @ts-expect-error only a passkey carries app data
    await expect(vault.generate('ed25519', { appData: ACCOUNT })).rejects.toThrow(TypeError)
    await expect(vault.add('passkey', bad({ appData: ACCOUNT }))).rejects.toThrow(TypeError)
    const use = { credentialId: new Uint8Array(32), rpId: 'lock.example' }
    for (const options of [
      { use: null },
      { use: 'other' },
      { use: 'existing', external: true },
      { use: 'existing', label: '@alice' },
      { use: 'existing', appData: ACCOUNT },
      { label: '' },
      { appData: new Uint8Array(41) },
      { appData: 'text' },
      { use: [] },
      { use: { ...use, credentialId: 'id' } },
      { use: { ...use, credentialId: new Uint8Array() } },
      { use: { ...use, credentialId: new Uint8Array(1024) } },
      { use: { ...use, rpId: '' } },
      { use, external: true },
      { key: { vault: VAULT } },
    ]) {
      await expect(lock.protect(bad({ type: 'passkey', ...options }))).rejects.toThrow(TypeError)
    }
    await expect(lock.protect(bad({ ...HORSE, use }))).rejects.toThrow(TypeError)
    expect(prompts()).toBe(0)
    expect(await lock.state()).toBe('empty')
    lock.close()
  })

  it('reads the public key only from well-formed attested data for the same passkey', async () => {
    const lock = await Lock.open({ name: uniqueDbName('attested') })
    const KEY = 16 + 2 + 32
    const edit = (offset: number) => (data: Uint8Array) =>
      data.map((byte, i) => (i === offset ? byte ^ 1 : byte))
    const edits: ((data: Uint8Array) => Uint8Array)[] = [
      () => new Uint8Array(),
      (data) => data.subarray(0, -1),
      edit(17), // Length of the id
      edit(18), // Id
      edit(KEY + 2), // Key type
      edit(KEY + 4), // Algorithm
      edit(KEY + 12), // x, off the curve
      edit(KEY + 43), // y's label
    ]
    for (const [i, attestedData] of edits.entries()) {
      webauthn.config.attestedData = attestedData
      await expect(new Vault(lock, VAULT).generate('passkey'), `${i}`).rejects.toMatchObject({
        code: 'unavailable',
      })
    }
    // One that unlocks does without, but takes two prompts to add then
    await lock.protect()
    const before = prompts()
    const added = await new Vault(lock, VAULT).add('passkey')
    expect(prompts() - before).toBe(2)
    expect(equalBytes(added.publicKey, last().publicKeySpki)).toBe(true)
    // Extension outputs may follow
    webauthn.config.attestedData = (data) => concatBytes(data, new Uint8Array([0xa0]))
    const key = await new Vault(lock, VAULT).generate('passkey')
    expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
    lock.close()
  })

  it('stores nothing when closed while a passkey is asked for', async () => {
    const name = uniqueDbName('close-existing')
    const donor = await Lock.open({ name: uniqueDbName('close-donor') })
    const key = await new Vault(donor, VAULT).generate('passkey')
    donor.close()
    for (const [closeAt, start] of [
      [1, (lock: Lock) => lock.protect(using(key))],
      [1, (lock: Lock) => new Vault(lock, VAULT).add('passkey')],
      [2, (lock: Lock) => new Vault(lock, VAULT).add('passkey')],
    ] as const) {
      const lock = await Lock.open({ name })
      let gets = 0
      webauthn.config.onGet = () => {
        gets += 1
        if (gets === closeAt) queueMicrotask(() => lock.close())
      }
      await expect(start(lock)).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(gets).toBe(closeAt)
      expect(await readRawHeader(name)).toBeUndefined()
    }
    expect(webauthn.forgotten).toEqual([])
  })
})
