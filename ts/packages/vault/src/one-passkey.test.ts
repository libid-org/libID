import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, copyBytes, equalBytes, toBase64Url } from './bytes.js'
import { type KeyInfo, Lock, type UnlockMethod, type UnlockPasskeyKey, Vault } from './index.js'
import { P256_SPKI_PREFIX } from './p256-spki.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
} from './test-helpers.js'

const VAULT = 'passkeys'
const ACCOUNT = new Uint8Array(20).fill(0xac)
const DIGEST = sha256(new Uint8Array([1, 2, 3]))
const HORSE: UnlockMethod = { type: 'password', password: 'correct horse' }
const asKey = (key: object = {}): UnlockMethod => ({
  type: 'passkey',
  key: { vault: VAULT, ...key } as UnlockPasskeyKey,
})
const EXISTING = asKey({ existing: true })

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

  /** Signs a digest with `key`, and verifies it without this package, as a contract would. */
  async function signs(lock: Lock, key: KeyInfo<'passkey'>): Promise<boolean> {
    const { authenticatorData, clientDataJSON, signature } = await new Vault(lock, VAULT).sign(
      key,
      DIGEST,
      { prehashed: true },
    )
    const { challenge } = JSON.parse(new TextDecoder().decode(clientDataJSON))
    expect(challenge).toBe(toBase64Url(DIGEST))
    const point = key.publicKey.subarray(P256_SPKI_PREFIX.byteLength)
    const signed = concatBytes(authenticatorData, sha256(clientDataJSON))
    return p256.verify(signature, signed, point, { prehash: true, lowS: false, format: 'der' })
  }

  it('creates the key and the unlock method from one prompt', async () => {
    const lock = await Lock.open({ name: uniqueDbName('both') })
    const device = await new Vault(lock, 'app').generate('ed25519')
    const create = vi.spyOn(navigator.credentials, 'create')
    const key = (await lock.protect(asKey({ label: '@alice', appData: ACCOUNT })))!
    expect(prompts()).toBe(1)
    expect(create.mock.calls[0]![0]!.publicKey!.user.name).toBe('@alice')
    expect(key).toMatchObject({ type: 'passkey', vault: VAULT, label: '@alice', appData: ACCOUNT })
    expect((await new Vault(lock, VAULT).list()).keys).toEqual([key])
    expect(await lock.unlockMethods()).toEqual([
      {
        id: expect.any(String),
        type: 'passkey',
        credentialId: key.credentialId,
        rpId: key.rpId,
      },
    ])

    lock.lock()
    expect(await signs(lock, key)).toBe(true) // A passkey asks the user itself
    await lock.unlock()
    await new Vault(lock, 'app').sign(device, DIGEST)
    lock.close()
  })

  it('protects the lock of a new device with the passkey of another one', async () => {
    const first = await Lock.open({ name: uniqueDbName('old-device') })
    const original = (await first.protect(asKey({ appData: ACCOUNT })))!
    first.close()

    const lock = await Lock.open({ name: uniqueDbName('new-device'), requireProtection: true })
    const before = prompts()
    const key = (await lock.protect(asKey({ existing: true, label: '@alice' })))!
    expect(prompts() - before).toBe(2)
    const { createdAt } = key
    expect(key).toEqual({ ...original, createdAt, label: '@alice' })
    expect(await signs(lock, key)).toBe(true)
    const device = await new Vault(lock, 'app').generate('ed25519')
    lock.lock()
    await lock.unlock()
    await new Vault(lock, 'app').sign(device, DIGEST)
    lock.close()
  })

  it('leaves an empty lock empty if the presented passkey does not do', async () => {
    const lock = await Lock.open({ name: uniqueDbName('unusable') })
    const rejects = async (code: string) => {
      await expect(lock.protect(EXISTING)).rejects.toMatchObject({ code })
      expect(await lock.state()).toBe('empty')
    }
    await rejects('cancelled') // There is none

    const other = await Lock.open({ name: uniqueDbName('other') })
    await new Vault(other, 'elsewhere').generate('passkey')
    await rejects('not-found')
    await other.protect() // One that only unlocks
    await rejects('not-found')
    await new Vault(other, VAULT).generate('passkey')
    webauthn.config.prfMode = 'unsupported'
    await rejects('unsupported')
    // It still signs, next to a password
    await lock.protect(HORSE)
    expect(await signs(lock, await new Vault(lock, VAULT).add('passkey'))).toBe(true)
    expect(webauthn.forgotten).toEqual([])
    lock.close()
    other.close()
  })

  it('has a passkey key that is stored already unlock, with one prompt', async () => {
    const lock = await Lock.open({ name: uniqueDbName('stored') })
    const key = await new Vault(lock, VAULT).generate('passkey', {
      label: 'mine',
      appData: ACCOUNT,
    })
    const before = prompts()
    expect(await lock.protect(EXISTING)).toEqual(key)
    expect(prompts() - before).toBe(1)
    lock.lock()
    await lock.unlock()
    expect(await signs(lock, key)).toBe(true)
    lock.close()
  })

  it('adds one next to a password, and does not add it twice', async () => {
    const name = uniqueDbName('add-both')
    const lock = await Lock.open({ name })
    await lock.protect(HORSE)
    lock.lock()
    const key = (await lock.addUnlockMethod(HORSE, asKey()))!
    expect(await lock.state()).toBe('locked')
    const [password, passkey] = await lock.unlockMethods()

    // Another tab stores the same passkey while it is being presented here
    const fresh = await Lock.open({ name: uniqueDbName('add-both-fresh') })
    await fresh.protect(HORSE)
    let racing: Promise<KeyInfo<'passkey'>> | undefined
    webauthn.config.onGet = () => {
      webauthn.config.onGet = undefined
      racing = new Vault(fresh, VAULT).add('passkey', { label: 'raced' })
    }
    const adopted = (await fresh.addUnlockMethod(HORSE, EXISTING))!
    expect([adopted.id, (await racing!).id]).toEqual([key.id, key.id])
    expect((await new Vault(fresh, VAULT).list()).keys).toHaveLength(1)
    fresh.close()

    // The same passkey again replaces itself
    await lock.addUnlockMethod({ type: 'passkey' }, EXISTING)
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
    const inputs: string[] = []
    // The first makes the passkey; the last is what `wipe()` and starting over gives
    for (const [opened, method] of [
      [lock, asKey()],
      [other, EXISTING],
      [lock, EXISTING],
    ] as const) {
      await opened.wipe()
      create.mockClear()
      get.mockClear()
      await opened.protect(method)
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
    const donorName = uniqueDbName('conflict-donor')
    const donor = await Lock.open({ name: donorName })
    const key = await new Vault(donor, VAULT).generate('passkey')
    const { publicKey } = await new Vault(donor, VAULT).generate('passkey')
    webauthn.deleteCredential(last().id)
    const record = (await readRawKey(donorName, VAULT, key.id)) as object
    const header = await readRawHeader(name)
    for (const wrong of [{ publicKey }, { appData: ACCOUNT }, { rpId: 'other.example' }]) {
      for (const use of [
        () => lock.addUnlockMethod(HORSE, EXISTING),
        () => new Vault(lock, VAULT).add('passkey'),
      ]) {
        await new Vault(lock, VAULT).delete(key)
        // Planted after the lock looked for the key
        let gets = 0
        webauthn.config.onGet = () => {
          gets += 1
          if (gets === 2) void putRawKey(name, { ...record, ...wrong })
        }
        await expect(use()).rejects.toMatchObject({ code: 'corrupted' })
        expect(gets).toBe(2)
        expect(await readRawHeader(name)).toEqual(header)
        // A bad key record breaks only itself
        expect(await lock.state()).toBe('unlocked')
      }
    }
    lock.close()
    donor.close()
  })

  it('does not mind what the app does with the bytes it gets', async () => {
    const lock = await Lock.open({ name: uniqueDbName('shared-bytes') })
    const key = (await lock.protect(asKey()))!
    for (const given of [
      async () => key,
      async () => (await lock.unlockMethods())[0] as typeof key,
    ]) {
      const { credentialId } = await given()
      credentialId.fill(0)
      lock.lock()
      await lock.unlock()
    }
    lock.close()
  })

  it('never has a passkey forgotten that may still sign elsewhere', async () => {
    const lock = await Lock.open({ name: uniqueDbName('keep') })
    const key = (await lock.protect(asKey()))!
    lock.lock()
    await lock.unlock()
    await lock.addUnlockMethod({ type: 'passkey' }, HORSE)
    const [method] = await lock.unlockMethods()
    await lock.removeUnlockMethod(method!.id)
    expect(await signs(lock, key)).toBe(true)
    await lock.wipe()
    expect(webauthn.forgotten).toEqual([])

    // Nor one it was only shown, when protecting fails
    await new Vault(lock, VAULT).add('passkey')
    const failing = vi.spyOn(crypto.subtle, 'wrapKey').mockRejectedValue(new Error('failed'))
    await expect(lock.protect(EXISTING)).rejects.toMatchObject({ code: 'unavailable' })
    expect(webauthn.forgotten).toEqual([])
    // But the one it created for nothing
    await expect(lock.protect(asKey())).rejects.toMatchObject({ code: 'unavailable' })
    failing.mockRestore()
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    lock.close()
  })

  it('does not have one forgotten that another tab stored as a key before protect() failed', async () => {
    const name = uniqueDbName('adopted-meanwhile')
    const lock = await Lock.open({ name })
    const other = await Lock.open({ name })
    const failing = vi.spyOn(crypto.subtle, 'wrapKey').mockImplementation(async () => {
      await new Vault(other, VAULT).add('passkey') // The passkey that was created just now
      throw new Error('failed')
    })
    await expect(lock.protect(asKey())).rejects.toMatchObject({ code: 'unavailable' })
    failing.mockRestore()
    expect(webauthn.forgotten).toEqual([])
    const { keys } = await new Vault(other, VAULT).list()
    expect(await signs(other, keys[0] as KeyInfo<'passkey'>)).toBe(true)
    lock.close()
    other.close()
  })

  it('has one forgotten that only unlocks, if the authenticator says so', async () => {
    const name = uniqueDbName('says-so')
    const lock = await Lock.open({ name })
    await lock.protect()
    const id = toBase64Url(last().id)
    lock.close()
    const silent = await Lock.open({ name })
    webauthn.config.omitUserHandle = true
    await silent.unlock()
    await silent.wipe()
    expect(webauthn.forgotten).toEqual([])
    silent.close()

    webauthn.config.omitUserHandle = false
    const telling = await Lock.open({ name })
    await telling.protect()
    telling.close()
    const reopened = await Lock.open({ name })
    await reopened.unlock()
    await reopened.wipe()
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    expect(webauthn.forgotten).not.toEqual([id])
    reopened.close()
  })

  it('uses the relying party it is given for every passkey', async () => {
    const name = uniqueDbName('rp')
    const rpId = 'wallet.example'
    const lock = await Lock.open({ name, rpId })
    const key = (await lock.protect(asKey()))!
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

    // The browser is asked to forget a passkey where it belongs
    await adopting.protect()
    adopting.close()
    const elsewhere = await Lock.open({ name: fresh })
    await elsewhere.unlock()
    await elsewhere.wipe()
    expect(webauthn.forgotten.splice(0)).toEqual([toBase64Url(last().id)])
    elsewhere.close()
    webauthn.credentials.pop()

    // An app that moves to another one keeps the passkeys it has, and adds new ones there
    const moved = await Lock.open({ name })
    await moved.unlock()
    expect(await signs(moved, key)).toBe(true)
    await expect(new Vault(moved, VAULT).add('passkey')).rejects.toMatchObject({
      code: 'cancelled',
    })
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
    await moved.removeUnlockMethod(after!.id)
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    webauthn.forgotten.length = 0
    moved.close()

    webauthn.config.rpIdOverride = 'lock.example'
    await expect(signs(lock, key)).rejects.toMatchObject({ code: 'corrupted' })
    await expect(signs(lock, { ...key, rpId: '' })).rejects.toThrow(TypeError)
    await expect(new Vault(lock, VAULT).generate('passkey')).rejects.toMatchObject({
      code: 'unavailable',
    })
    webauthn.config.rpIdOverride = undefined
    await lock.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const [, unlockOnly] = await lock.unlockMethods()
    await lock.removeUnlockMethod(unlockOnly!.id)
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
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
      await expect(lock.protect(asKey({ appData }))).rejects.toThrow(TypeError)
    }
    // @ts-expect-error only a passkey carries app data
    await expect(vault.generate('ed25519', { appData: ACCOUNT })).rejects.toThrow(TypeError)
    await expect(vault.add('passkey', bad({ appData: ACCOUNT }))).rejects.toThrow(TypeError)
    for (const key of [
      null,
      [],
      {},
      { vault: '' },
      { vault: VAULT, label: '' },
      { vault: VAULT, existing: 1 },
      { vault: VAULT, existing: true, appData: ACCOUNT },
      { vault: VAULT, other: 1 },
    ]) {
      await expect(lock.protect(bad({ type: 'passkey', key }))).rejects.toThrow(TypeError)
    }
    await expect(lock.protect(bad({ ...HORSE, key: { vault: VAULT } }))).rejects.toThrow(TypeError)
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
      const code = 'unavailable'
      await expect(new Vault(lock, VAULT).generate('passkey'), `${i}`).rejects.toMatchObject({
        code,
      })
      await expect(lock.protect(asKey()), `${i}`).rejects.toMatchObject({ code })
    }
    // One that only unlocks does without
    await lock.protect()
    // Extension outputs may follow
    webauthn.config.attestedData = (data) => concatBytes(data, new Uint8Array([0xa0]))
    const key = await new Vault(lock, VAULT).generate('passkey')
    expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
    lock.close()
  })

  it('stores nothing when closed while an existing passkey is asked for', async () => {
    const name = uniqueDbName('close-existing')
    const donor = await Lock.open({ name: uniqueDbName('close-donor') })
    await new Vault(donor, VAULT).generate('passkey')
    donor.close()
    for (const closeAt of [1, 2]) {
      const lock = await Lock.open({ name })
      let gets = 0
      webauthn.config.onGet = () => {
        gets += 1
        if (gets === closeAt) queueMicrotask(() => lock.close())
      }
      await expect(lock.protect(EXISTING)).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(gets).toBe(closeAt)
      expect(await readRawHeader(name)).toBeUndefined()
    }
    expect(copyBytes(last().id)).toHaveLength(32)
    expect(webauthn.forgotten).toEqual([])
  })
})
