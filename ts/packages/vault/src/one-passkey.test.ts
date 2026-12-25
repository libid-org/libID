import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, copyBytes, equalBytes, toBase64Url } from './bytes.js'
import { type KeyInfo, type UnlockMethod, type UnlockPasskeyKey, Vault } from './index.js'
import { P256_SPKI_PREFIX } from './p256-spki.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
} from './test-helpers.js'

const SCOPE = 'passkeys'
const ACCOUNT = new Uint8Array(20).fill(0xac)
const DIGEST = sha256(new Uint8Array([1, 2, 3]))
const HORSE: UnlockMethod = { type: 'password', password: 'correct horse' }
const asKey = (key: object = {}): UnlockMethod => ({
  type: 'passkey',
  key: { scope: SCOPE, ...key } as UnlockPasskeyKey,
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

  /** Signs a digest with `key`, and verifies it without Vault, as a contract would. */
  async function signs(vault: Vault, key: KeyInfo<'passkey'>): Promise<boolean> {
    const { authenticatorData, clientDataJSON, signature } = await vault
      .scope(SCOPE)
      .sign(key, DIGEST, { prehashed: true })
    const { challenge } = JSON.parse(new TextDecoder().decode(clientDataJSON))
    expect(challenge).toBe(toBase64Url(DIGEST))
    const point = key.publicKey.subarray(P256_SPKI_PREFIX.byteLength)
    const signed = concatBytes(authenticatorData, sha256(clientDataJSON))
    return p256.verify(signature, signed, point, { prehash: true, lowS: false, format: 'der' })
  }

  it('creates the key and the unlock method from one prompt', async () => {
    const vault = await Vault.open({ name: uniqueDbName('both') })
    const device = await vault.scope('app').generate('ed25519')
    const create = vi.spyOn(navigator.credentials, 'create')
    const key = (await vault.protect(asKey({ label: '@alice', appData: ACCOUNT })))!
    expect(prompts()).toBe(1)
    expect(create.mock.calls[0]![0]!.publicKey!.user.name).toBe('@alice')
    expect(key).toMatchObject({ type: 'passkey', scope: SCOPE, label: '@alice', appData: ACCOUNT })
    expect((await vault.scope(SCOPE).list()).keys).toEqual([key])
    expect(await vault.unlockMethods()).toEqual([
      {
        id: expect.any(String),
        type: 'passkey',
        credentialId: key.credentialId,
        rpId: key.rpId,
      },
    ])

    vault.lock()
    expect(await signs(vault, key)).toBe(true) // A passkey asks the user itself
    await vault.unlock()
    await vault.scope('app').sign(device, DIGEST)
    vault.close()
  })

  it('protects the vault of a new device with the passkey of another one', async () => {
    const first = await Vault.open({ name: uniqueDbName('old-device') })
    const original = (await first.protect(asKey({ appData: ACCOUNT })))!
    first.close()

    const vault = await Vault.open({ name: uniqueDbName('new-device'), requireProtection: true })
    const before = prompts()
    const key = (await vault.protect(asKey({ existing: true, label: '@alice' })))!
    expect(prompts() - before).toBe(2)
    const { createdAt } = key
    expect(key).toEqual({ ...original, createdAt, label: '@alice' })
    expect(await signs(vault, key)).toBe(true)
    const device = await vault.scope('app').generate('ed25519')
    vault.lock()
    await vault.unlock()
    await vault.scope('app').sign(device, DIGEST)
    vault.close()
  })

  it('leaves an empty vault empty if the presented passkey does not do', async () => {
    const vault = await Vault.open({ name: uniqueDbName('unusable') })
    const rejects = async (code: string) => {
      await expect(vault.protect(EXISTING)).rejects.toMatchObject({ code })
      expect(await vault.state()).toBe('empty')
    }
    await rejects('cancelled') // There is none

    const other = await Vault.open({ name: uniqueDbName('other') })
    await other.scope('elsewhere').generate('passkey')
    await rejects('not-found')
    await other.protect() // One that only unlocks
    await rejects('not-found')
    await other.scope(SCOPE).generate('passkey')
    webauthn.config.prfMode = 'unsupported'
    await rejects('unsupported')
    // It still signs, next to a password
    await vault.protect(HORSE)
    expect(await signs(vault, await vault.scope(SCOPE).add('passkey'))).toBe(true)
    expect(webauthn.forgotten).toEqual([])
    vault.close()
    other.close()
  })

  it('has a passkey key that is stored already unlock, with one prompt', async () => {
    const vault = await Vault.open({ name: uniqueDbName('stored') })
    const key = await vault.scope(SCOPE).generate('passkey', { label: 'mine', appData: ACCOUNT })
    const before = prompts()
    expect(await vault.protect(EXISTING)).toEqual(key)
    expect(prompts() - before).toBe(1)
    vault.lock()
    await vault.unlock()
    expect(await signs(vault, key)).toBe(true)
    vault.close()
  })

  it('adds one next to a password, and does not add it twice', async () => {
    const name = uniqueDbName('add-both')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    vault.lock()
    const key = (await vault.addUnlockMethod(HORSE, asKey()))!
    expect(await vault.state()).toBe('locked')
    const [password, passkey] = await vault.unlockMethods()

    // Another tab stores the same passkey while it is being presented here
    const fresh = await Vault.open({ name: uniqueDbName('add-both-fresh') })
    await fresh.protect(HORSE)
    let racing: Promise<KeyInfo<'passkey'>> | undefined
    webauthn.config.onGet = () => {
      webauthn.config.onGet = undefined
      racing = fresh.scope(SCOPE).add('passkey', { label: 'raced' })
    }
    const adopted = (await fresh.addUnlockMethod(HORSE, EXISTING))!
    expect([adopted.id, (await racing!).id]).toEqual([key.id, key.id])
    expect((await fresh.scope(SCOPE).list()).keys).toHaveLength(1)
    fresh.close()

    // The same passkey again replaces itself
    await vault.addUnlockMethod({ type: 'passkey' }, EXISTING)
    const methods = await vault.unlockMethods()
    expect(methods).toEqual([password, { ...passkey, id: expect.any(String) }])
    await vault.unlock()
    await vault.addUnlockMethod(HORSE, { type: 'password', password: 'next' })
    expect((await vault.unlockMethods()).map(({ type }) => type)).toEqual(['passkey', 'password'])
    vault.close()
  })

  it('asks the same passkey for another secret in every vault', async () => {
    type Extensions = { prf?: { eval?: { first: Uint8Array } } } | undefined
    const create = vi.spyOn(navigator.credentials, 'create')
    const get = vi.spyOn(navigator.credentials, 'get')
    const vault = await Vault.open({ name: uniqueDbName('secrets') })
    const other = await Vault.open({ name: uniqueDbName('secrets-other') })
    const inputs: string[] = []
    // The first makes the passkey; the last is what `wipe()` and starting over gives
    for (const [opened, method] of [
      [vault, asKey()],
      [other, EXISTING],
      [vault, EXISTING],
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
    vault.close()
    other.close()
  })

  it('takes no record for the passkey that says something else, even one stored meanwhile', async () => {
    const name = uniqueDbName('conflict')
    const vault = await Vault.open({ name })
    await vault.protect(HORSE)
    const donorName = uniqueDbName('conflict-donor')
    const donor = await Vault.open({ name: donorName })
    const key = await donor.scope(SCOPE).generate('passkey')
    const { publicKey } = await donor.scope(SCOPE).generate('passkey')
    webauthn.deleteCredential(last().id)
    const record = (await readRawKey(donorName, SCOPE, key.id)) as object
    const header = await readRawHeader(name)
    for (const wrong of [{ publicKey }, { appData: ACCOUNT }, { rpId: 'other.example' }]) {
      for (const use of [
        () => vault.addUnlockMethod(HORSE, EXISTING),
        () => vault.scope(SCOPE).add('passkey'),
      ]) {
        await vault.scope(SCOPE).delete(key)
        // Planted after the vault looked for the key
        let gets = 0
        webauthn.config.onGet = () => {
          gets += 1
          if (gets === 2) void putRawKey(name, { ...record, ...wrong })
        }
        await expect(use()).rejects.toMatchObject({ code: 'corrupted' })
        expect(gets).toBe(2)
        expect(await readRawHeader(name)).toEqual(header)
        // A bad key record breaks only itself
        expect(await vault.state()).toBe('unlocked')
      }
    }
    vault.close()
    donor.close()
  })

  it('does not mind what the app does with the bytes it gets', async () => {
    const vault = await Vault.open({ name: uniqueDbName('shared-bytes') })
    const key = (await vault.protect(asKey()))!
    for (const given of [
      async () => key,
      async () => (await vault.unlockMethods())[0] as typeof key,
    ]) {
      const { credentialId } = await given()
      credentialId.fill(0)
      vault.lock()
      await vault.unlock()
    }
    vault.close()
  })

  it('never has a passkey forgotten that may still sign elsewhere', async () => {
    const vault = await Vault.open({ name: uniqueDbName('keep') })
    const key = (await vault.protect(asKey()))!
    vault.lock()
    await vault.unlock()
    await vault.addUnlockMethod({ type: 'passkey' }, HORSE)
    const [method] = await vault.unlockMethods()
    await vault.removeUnlockMethod(method!.id)
    expect(await signs(vault, key)).toBe(true)
    await vault.wipe()
    expect(webauthn.forgotten).toEqual([])

    // Nor one it was only shown, when protecting fails
    await vault.scope(SCOPE).add('passkey')
    const failing = vi.spyOn(crypto.subtle, 'wrapKey').mockRejectedValue(new Error('failed'))
    await expect(vault.protect(EXISTING)).rejects.toMatchObject({ code: 'unavailable' })
    expect(webauthn.forgotten).toEqual([])
    // But the one it created for nothing
    await expect(vault.protect(asKey())).rejects.toMatchObject({ code: 'unavailable' })
    failing.mockRestore()
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    vault.close()
  })

  it('does not have one forgotten that another tab stored as a key before protect() failed', async () => {
    const name = uniqueDbName('adopted-meanwhile')
    const vault = await Vault.open({ name })
    const other = await Vault.open({ name })
    const failing = vi.spyOn(crypto.subtle, 'wrapKey').mockImplementation(async () => {
      await other.scope(SCOPE).add('passkey') // The passkey that was created just now
      throw new Error('failed')
    })
    await expect(vault.protect(asKey())).rejects.toMatchObject({ code: 'unavailable' })
    failing.mockRestore()
    expect(webauthn.forgotten).toEqual([])
    const { keys } = await other.scope(SCOPE).list()
    expect(await signs(other, keys[0] as KeyInfo<'passkey'>)).toBe(true)
    vault.close()
    other.close()
  })

  it('has one forgotten that only unlocks, if the authenticator says so', async () => {
    const name = uniqueDbName('says-so')
    const vault = await Vault.open({ name })
    await vault.protect()
    const id = toBase64Url(last().id)
    vault.close()
    const silent = await Vault.open({ name })
    webauthn.config.omitUserHandle = true
    await silent.unlock()
    await silent.wipe()
    expect(webauthn.forgotten).toEqual([])
    silent.close()

    webauthn.config.omitUserHandle = false
    const telling = await Vault.open({ name })
    await telling.protect()
    telling.close()
    const reopened = await Vault.open({ name })
    await reopened.unlock()
    await reopened.wipe()
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    expect(webauthn.forgotten).not.toEqual([id])
    reopened.close()
  })

  it('uses the relying party it is given for every passkey', async () => {
    const name = uniqueDbName('rp')
    const rpId = 'wallet.example'
    const vault = await Vault.open({ name, rpId })
    const key = (await vault.protect(asKey()))!
    expect(last().rpId).toBe(rpId)
    vault.lock()
    await vault.unlock()
    expect(await signs(vault, key)).toBe(true)
    const fresh = uniqueDbName('rp-add')
    const adopting = await Vault.open({ name: fresh, rpId })
    expect((await adopting.scope(SCOPE).add('passkey')).id).toBe(key.id)

    // One stored next to the passkey that is not its own is noticed
    const record = (await readRawKey(fresh, SCOPE, key.id)) as object
    await putRawKey(fresh, { ...record, rpId: 'vault.example' })
    await expect(signs(adopting, key)).rejects.toMatchObject({ code: 'corrupted' })
    await expect(adopting.scope(SCOPE).add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    await adopting.wipe()

    // The browser is asked to forget a passkey where it belongs
    await adopting.protect()
    adopting.close()
    const elsewhere = await Vault.open({ name: fresh })
    await elsewhere.unlock()
    await elsewhere.wipe()
    expect(webauthn.forgotten.splice(0)).toEqual([toBase64Url(last().id)])
    elsewhere.close()
    webauthn.credentials.pop()

    // An app that moves to another one keeps the passkeys it has, and adds new ones there
    const moved = await Vault.open({ name })
    await moved.unlock()
    expect(await signs(moved, key)).toBe(true)
    await expect(moved.scope(SCOPE).add('passkey')).rejects.toMatchObject({ code: 'cancelled' })
    await moved.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const [before, after] = await moved.unlockMethods()
    expect([before, after]).toMatchObject([{ rpId }, { rpId: 'vault.example' }])
    const get = vi.spyOn(navigator.credentials, 'get')
    for (const [opened, asked] of [
      [moved, last()],
      [vault, webauthn.credentials[0]!],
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

    webauthn.config.rpIdOverride = 'vault.example'
    await expect(signs(vault, key)).rejects.toMatchObject({ code: 'corrupted' })
    await expect(signs(vault, { ...key, rpId: '' })).rejects.toThrow(TypeError)
    await expect(vault.scope(SCOPE).generate('passkey')).rejects.toMatchObject({
      code: 'unavailable',
    })
    webauthn.config.rpIdOverride = undefined
    await vault.addUnlockMethod({ type: 'passkey' }, { type: 'passkey' })
    const [, unlockOnly] = await vault.unlockMethods()
    await vault.removeUnlockMethod(unlockOnly!.id)
    expect(webauthn.forgotten).toEqual([toBase64Url(last().id)])
    vault.close()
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
      await expect(Vault.open({ name, rpId: bad as string })).rejects.toThrow(TypeError)
    }
  })

  it('carries app data in the passkey, and compares it with what is stored', async () => {
    const name = uniqueDbName('app-data')
    const vault = await Vault.open({ name })
    const scope = vault.scope(SCOPE)
    const data = new Uint8Array(40).fill(7)
    const pending = scope.generate('passkey', { appData: data })
    data.fill(0)
    const key = await pending
    expect(key.appData).toEqual(new Uint8Array(40).fill(7))
    expect(last().userId).toHaveLength(64)
    expect(await scope.add('passkey')).toEqual(key)

    const record = (await readRawKey(name, SCOPE, key.id)) as Record<string, unknown>
    for (const appData of [new Uint8Array(40), new Uint8Array(1)]) {
      await putRawKey(name, { ...record, appData })
      await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
      await expect(signs(vault, key)).rejects.toMatchObject({ code: 'corrupted' })
    }
    const { appData: _, ...without } = record
    await putRawKey(name, without)
    await expect(scope.add('passkey')).rejects.toMatchObject({ code: 'corrupted' })
    await expect(signs(vault, key)).rejects.toMatchObject({ code: 'corrupted' })
    // An authenticator may leave out what it carries
    webauthn.config.omitUserHandle = true
    expect(await signs(vault, key)).toBe(true)
    for (const appData of [new Uint8Array(), new Uint8Array(41), 'text', undefined]) {
      await putRawKey(name, { ...record, appData })
      expect((await scope.list()).unreadable).toHaveLength(1)
    }

    const plain = await vault.scope('plain').generate('passkey')
    expect(plain).not.toHaveProperty('appData')
    expect(last().userId).toHaveLength(24)
    vault.close()
  })

  it('refuses malformed options before any prompt', async () => {
    const vault = await Vault.open({ name: uniqueDbName('malformed') })
    const scope = vault.scope(SCOPE)
    const bad = (value: unknown) => value as never
    for (const appData of [new Uint8Array(), new Uint8Array(41), 'text', null]) {
      await expect(scope.generate('passkey', bad({ appData }))).rejects.toThrow(TypeError)
      await expect(vault.protect(asKey({ appData }))).rejects.toThrow(TypeError)
    }
    // @ts-expect-error only a passkey carries app data
    await expect(scope.generate('ed25519', { appData: ACCOUNT })).rejects.toThrow(TypeError)
    await expect(scope.add('passkey', bad({ appData: ACCOUNT }))).rejects.toThrow(TypeError)
    for (const key of [
      null,
      [],
      {},
      { scope: '' },
      { scope: SCOPE, label: '' },
      { scope: SCOPE, existing: 1 },
      { scope: SCOPE, existing: true, appData: ACCOUNT },
      { scope: SCOPE, other: 1 },
    ]) {
      await expect(vault.protect(bad({ type: 'passkey', key }))).rejects.toThrow(TypeError)
    }
    await expect(vault.protect(bad({ ...HORSE, key: { scope: SCOPE } }))).rejects.toThrow(TypeError)
    expect(prompts()).toBe(0)
    expect(await vault.state()).toBe('empty')
    vault.close()
  })

  it('reads the public key only from well-formed attested data for the same passkey', async () => {
    const vault = await Vault.open({ name: uniqueDbName('attested') })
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
      await expect(vault.scope(SCOPE).generate('passkey'), `${i}`).rejects.toMatchObject({ code })
      await expect(vault.protect(asKey()), `${i}`).rejects.toMatchObject({ code })
    }
    // One that only unlocks does without
    await vault.protect()
    // Extension outputs may follow
    webauthn.config.attestedData = (data) => concatBytes(data, new Uint8Array([0xa0]))
    const key = await vault.scope(SCOPE).generate('passkey')
    expect(equalBytes(key.publicKey, last().publicKeySpki)).toBe(true)
    vault.close()
  })

  it('stores nothing when closed while an existing passkey is asked for', async () => {
    const name = uniqueDbName('close-existing')
    const donor = await Vault.open({ name: uniqueDbName('close-donor') })
    await donor.scope(SCOPE).generate('passkey')
    donor.close()
    for (const closeAt of [1, 2]) {
      const vault = await Vault.open({ name })
      let gets = 0
      webauthn.config.onGet = () => {
        gets += 1
        if (gets === closeAt) queueMicrotask(() => vault.close())
      }
      await expect(vault.protect(EXISTING)).rejects.toMatchObject({ name: 'InvalidStateError' })
      expect(gets).toBe(closeAt)
      expect(await readRawHeader(name)).toBeUndefined()
    }
    expect(copyBytes(last().id)).toHaveLength(32)
    expect(webauthn.forgotten).toEqual([])
  })
})
