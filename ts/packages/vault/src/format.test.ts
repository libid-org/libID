import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyBytes, isUint8Array, toBase64Url } from './bytes.js'
import { type KeyInfo, Lock, type UnlockMethod, Vault } from './index.js'
import { keyTypes } from './key-types.js'
import {
  FakeWebAuthn,
  installFakeIndexedDb,
  putRawHeader,
  putRawKey,
  putRawPasswordKey,
  readRawHeader,
  readRawKey,
  readRawPasswordKey,
  uniqueDbName,
} from './test-helpers.js'

// Locks that an earlier build stored. If a test here fails, this build no longer opens what users
// have: do not write the file again, but raise the version of the part that changed (`versions.ts`)
// and keep reading the old one. Then add a file with locks of the new version next to this one.
//
// Only before the first release may the file be replaced: WRITE_FORMAT_FIXTURE=1 pnpm test format
const FILE = fileURLToPath(new URL('./format-v1.json', import.meta.url))
// Text that another encoding, normalization, or limit would change
const PASSWORD: UnlockMethod = { type: 'password', password: 'correct \ufb01ne ho\u0308rse' }
const VAULT = 'https://app.example/\u00fc\u{1f511}'
const LABEL = '\u00fc'.repeat(256)
const APP_DATA = new Uint8Array(40).fill(7)

interface Fixture {
  readonly passkeys: FakeWebAuthn['credentials']
  readonly locks: Record<
    'unprotected' | 'protected',
    { header: unknown; passwordKey?: unknown; keys: StoredKey[] }
  >
}
type StoredKey = Pick<KeyInfo, 'type' | 'id' | 'label'>

/**
 * Bytes of the browser-held keys of the lock being written, by algorithm. A browser would not give
 * them out, and what comes back from storage is another object.
 */
const raw = new Map<string, Uint8Array>()

function toJson(_: string, value: unknown): unknown {
  if (isUint8Array(value)) return { base64: Buffer.from(value).toString('base64') }
  if (!(value instanceof CryptoKey)) return value
  const { algorithm, usages } = value
  return { raw: raw.get(algorithm.name), algorithm, usages }
}

/** Turns what `toJson()` wrote back into what was stored. */
async function revive(value: unknown): Promise<unknown> {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return Promise.all(value.map(revive))
  if ('base64' in value) return copyBytes(Buffer.from(value.base64 as string, 'base64'))
  const entries = Object.entries(value).map(async ([key, field]) => [key, await revive(field)])
  const object = Object.fromEntries(await Promise.all(entries))
  if (!('raw' in object)) return object
  return crypto.subtle.importKey('raw', object.raw, object.algorithm, false, object.usages)
}

/** Has this build store a lock, and returns what is in storage. */
async function store(protect: boolean): Promise<Fixture['locks']['protected']> {
  const name = uniqueDbName('fixture')
  const lock = await Lock.open({ name })
  const vault = new Vault(lock, VAULT)
  for (const type of Object.keys(keyTypes) as (keyof typeof keyTypes)[]) {
    await (type === 'passkey'
      ? vault.generate(type, { label: type, appData: APP_DATA })
      : vault.generate(type, { label: type }))
  }
  await vault.generate('ed25519')
  await vault.generate('ed25519', { label: LABEL })
  if (protect) {
    const { keys } = await vault.list()
    const use = keys.find((key) => key.type === 'passkey')!
    await lock.protect({ type: 'passkey', use })
    await lock.addUnlockMethod({ type: 'passkey' }, PASSWORD)
    await lock.addUnlockMethod(PASSWORD, { type: 'passkey' })
  }
  const { keys } = await vault.list()
  lock.close()
  const records = await Promise.all(keys.map(({ id }) => readRawKey(name, VAULT, id)))
  const header = await readRawHeader(name)
  const passwordKey = await readRawPasswordKey(name)
  return JSON.parse(JSON.stringify({ header, passwordKey, keys: records }, toJson))
}

/** What two locks with the same keys and methods have in common: all but random bytes and times. */
function shape({ header, passwordKey, keys }: Fixture['locks']['protected']): unknown {
  const byName = (a: StoredKey, b: StoredKey) =>
    `${a.type} ${a.label}` < `${b.type} ${b.label}` ? -1 : 1
  return JSON.parse(
    JSON.stringify({ header, passwordKey, keys: [...keys].sort(byName) }, (field, value) => {
      if (field === 'raw') return undefined
      if (field === 'base64') return Buffer.from(value, 'base64').byteLength
      if (field === 'createdAt') return String(value).length
      return field === 'id' && typeof value === 'string' ? value.length : value
    }),
  )
}

describe('Locks stored by earlier builds', { timeout: 30_000 }, () => {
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

  it.runIf(process.env.WRITE_FORMAT_FIXTURE)('writes the file', async () => {
    const generateKey = crypto.subtle.generateKey.bind(crypto.subtle) as (
      ...args: unknown[]
    ) => Promise<CryptoKey>
    vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(async (...args: unknown[]) => {
      const key = await generateKey(...args)
      if (key.type !== 'secret') return key as never
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      const usages = [...key.usages]
      const known = await crypto.subtle.importKey('raw', bytes, key.algorithm, false, usages)
      raw.set(key.algorithm.name, bytes)
      return known as never
    })
    const fixture: Fixture = {
      locks: { unprotected: await store(false), protected: await store(true) },
      passkeys: webauthn.credentials,
    }
    writeFileSync(FILE, `${JSON.stringify(fixture, toJson, 2)}\n`)
  })

  it('look like those this build stores', async () => {
    const { locks } = JSON.parse(readFileSync(FILE, 'utf8')) as Fixture
    const create = vi.spyOn(navigator.credentials, 'create')
    expect(shape(await store(false))).toEqual(shape(locks.unprotected))
    // Some authenticators can only unlock with a passkey that was created for it
    expect(create.mock.lastCall![0]!.publicKey!.extensions).toHaveProperty('prf')
    webauthn.credentials.length = 0
    expect(shape(await store(true))).toEqual(shape(locks.protected))

    const lock = await Lock.open()
    expect(await indexedDB.databases()).toContainEqual({ name: 'vault', version: 1 })
    new Vault(lock, '\u00fc'.repeat(1024))
    lock.close()
  })

  /** Puts a lock of the file into storage, and its passkeys into the authenticator. */
  async function restore(which: keyof Fixture['locks']): Promise<StoredKey[]> {
    const fixture = (await revive(JSON.parse(readFileSync(FILE, 'utf8')))) as Fixture
    webauthn.credentials.push(...fixture.passkeys)
    ;(await Lock.open({ name: which })).close()
    const { header, passwordKey, keys } = fixture.locks[which]
    await putRawHeader(which, header)
    if (passwordKey) await putRawPasswordKey(which, passwordKey)
    for (const key of keys) await putRawKey(which, key)
    return keys
  }

  /** Signs with every key there is, which also verifies that it is still the same key. */
  async function expectAllSign(lock: Lock, stored: StoredKey[]): Promise<void> {
    const vault = new Vault(lock, VAULT)
    const { keys, unreadable } = await vault.list()
    expect(unreadable).toEqual([])
    expect(keys.map(({ id }) => id).sort()).toEqual(stored.map(({ id }) => id).sort())
    for (const key of keys) await vault.sign(key, new Uint8Array([1, 2, 3]))
  }

  it('protects an unprotected one', async () => {
    const stored = await restore('unprotected')
    const lock = await Lock.open({ name: 'unprotected' })
    await lock.protect(PASSWORD)
    await expectAllSign(lock, stored)
    lock.close()
  })

  it('opens a protected one by password', async () => {
    const stored = await restore('protected')
    const lock = await Lock.open({ name: 'protected' })
    await lock.unlock(PASSWORD)
    await expectAllSign(lock, stored)
    lock.close()
  })

  it('opens a protected one by each passkey, and either can be a key', async () => {
    const stored = await restore('protected')
    const passkeys = webauthn.credentials.slice(-2)
    for (const { id } of passkeys) {
      const lock = await Lock.open({ name: 'protected' })
      webauthn.config.forceCredentialId = id
      await lock.unlock()
      webauthn.config.forceCredentialId = undefined
      await expectAllSign(lock, stored)
      // The first is of this vault for good, the second, which the lock created, of none
      const vault = new Vault(lock, id === passkeys[0]!.id ? VAULT : 'another')
      webauthn.config.forceCredentialId = id
      expect((await vault.add('passkey')).credentialId).toEqual(id)
      lock.close()
    }
  })

  it('finds its passkey again on another device', async () => {
    const stored = await restore('protected')
    webauthn.config.forceCredentialId = webauthn.credentials.at(-2)!.id
    const lock = await Lock.open({ name: 'another-device' })
    const key = await new Vault(lock, VAULT).add('passkey')
    expect(stored.map(({ id }) => id)).toContain(key.id)
    expect(toBase64Url(key.appData!)).toBe(toBase64Url(APP_DATA))
    lock.close()
  })
})
