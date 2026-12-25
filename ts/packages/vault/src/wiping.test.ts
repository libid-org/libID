import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Vault } from './index.js'
import { FakeWebAuthn, installFakeIndexedDb, uniqueDbName } from './test-helpers.js'

const wiped = vi.hoisted(() => [] as Uint8Array[])

vi.mock(import('./bytes.js'), async (importOriginal) => {
  const original = await importOriginal()
  return {
    ...original,
    wipeBytes: (bytes) => {
      original.wipeBytes(bytes)
      wiped.push(bytes)
    },
  }
})

const ML_KEM_SECRET_KEY = 2400
const ML_KEM_SEED = 64
const PQ_SECRET = 32
const PRF_OUTPUT = 32
const ML_DSA_SECRET_KEY = 4032
/** Random bytes a secp256k1 scalar is made from. */
const SCALAR_SEED = 48

/** Sizes of the buffers zeroed while `work` runs, each checked to be all zeros afterwards. */
async function sizesWipedBy(work: () => unknown): Promise<number[]> {
  wiped.length = 0
  await work()
  expect(wiped.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true)
  return wiped.map((bytes) => bytes.byteLength)
}

/** A view of the very memory a WebCrypto call was given or returned. */
const memory = (data: BufferSource): Uint8Array =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)

describe('Zeroing of secrets', () => {
  let webauthn: FakeWebAuthn

  beforeEach(() => {
    installFakeIndexedDb()
    webauthn = new FakeWebAuthn()
    webauthn.install()
  })

  afterEach(() => {
    webauthn.uninstall()
  })

  it('zeroes the seed after protect() and the unlocked key on lock() and close()', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-lock') })
    expect(await sizesWipedBy(() => vault.protect())).toEqual(
      expect.arrayContaining([ML_KEM_SEED, ML_KEM_SECRET_KEY]),
    )
    expect(await sizesWipedBy(() => vault.lock())).toEqual([ML_KEM_SECRET_KEY])
    expect(await sizesWipedBy(() => vault.unlock())).toContain(ML_KEM_SEED)
    expect(await sizesWipedBy(() => vault.close())).toEqual([ML_KEM_SECRET_KEY])
  })

  it('zeroes the PRF output, its copy, and the ML-KEM seed', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-buffers') })
    const { importKey, encrypt } = crypto.subtle
    const secrets: Uint8Array[] = []
    const note = (data: BufferSource) => {
      secrets.push(memory(data))
      expect(memory(data).some((byte) => byte !== 0)).toBe(true)
    }
    const prf = () => {
      const value = new Uint8Array(PRF_OUTPUT).fill(7)
      secrets.length = 0
      note(value)
      webauthn.config.prfResultOverride = { value }
    }
    const imports = vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((
      ...args: Parameters<typeof importKey>
    ) => {
      if ((args[2] as unknown) === 'HKDF') note(args[1] as unknown as BufferSource)
      return importKey.apply(crypto.subtle, args)
    }) as typeof importKey)
    const encrypts = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation((...args) => {
      if (args[2].byteLength === ML_KEM_SEED) note(args[2])
      return encrypt.apply(crypto.subtle, args)
    })
    const sizes = () => {
      expect(secrets.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true)
      return secrets.map((bytes) => bytes.byteLength)
    }
    prf()
    await vault.protect()
    expect(sizes()).toEqual([PRF_OUTPUT, PRF_OUTPUT, ML_KEM_SEED])
    vault.lock()
    prf()
    await vault.unlock()
    expect(sizes()).toEqual([PRF_OUTPUT, PRF_OUTPUT])
    imports.mockRestore()
    encrypts.mockRestore()
    vault.close()
  })

  it('zeroes a password and what it is stretched to', { timeout: 30_000 }, async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-password') })
    const method = { type: 'password', password: 'correct horse' } as const
    const STRETCHED = 32
    const secrets = ['correct horse'.length, STRETCHED, STRETCHED]
    expect(await sizesWipedBy(() => vault.protect(method))).toEqual(
      expect.arrayContaining([...secrets, ML_KEM_SEED]),
    )
    vault.lock()
    // The seed twice: before and after the new method is set up
    const adding = await sizesWipedBy(() =>
      vault.addUnlockMethod(method, { type: 'password', password: 'next' }),
    )
    expect(adding.filter((size) => size === STRETCHED)).toHaveLength(4)
    expect(adding.filter((size) => size === ML_KEM_SEED)).toHaveLength(2)
    expect(adding).toEqual(expect.arrayContaining(['correct horse'.length, 'next'.length]))
    expect(adding.filter((size) => size === ML_KEM_SECRET_KEY)).toHaveLength(1)
    const wrong = await sizesWipedBy(() =>
      expect(vault.unlock(method)).rejects.toMatchObject({ code: 'wrong-password' }),
    )
    expect(wrong).toEqual([STRETCHED, STRETCHED, 'correct horse'.length])
    const malformed = { type: 'pin' } as unknown as { type: 'passkey' }
    const refused = await sizesWipedBy(() =>
      expect(vault.addUnlockMethod(method, malformed)).rejects.toThrow(TypeError),
    )
    expect(refused).toEqual(['correct horse'.length])
    vault.close()
  })

  it('zeroes decrypted private keys after sign() and protect()', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-decrypted') })
    const scope = vault.scope('app')
    const decrypted: Uint8Array[] = []
    const { decrypt } = crypto.subtle
    const spy = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
      const plaintext = await decrypt.apply(crypto.subtle, args)
      expect(memory(plaintext).some((byte) => byte !== 0)).toBe(true)
      decrypted.push(memory(plaintext))
      return plaintext
    })
    const keys = [await scope.generate('secp256k1'), await scope.generate('ml-dsa-65')] as const
    // Both keys and the ML-KEM seed
    await vault.protect()
    await scope.sign(keys[0], new Uint8Array(1))
    await scope.sign(keys[1], new Uint8Array(1))
    expect(decrypted.map((bytes) => bytes.every((byte) => byte === 0))).toEqual(Array(5).fill(true))
    spy.mockRestore()
    vault.close()
  })

  it('zeroes the key of an unlock() that lock() ended while it was unwrapping', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-stale') })
    await vault.protect()
    vault.lock()
    const unwrap = crypto.subtle.unwrapKey.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'unwrapKey').mockImplementation((...args) => {
      vault.lock()
      return unwrap(...args)
    })
    const sizes = await sizesWipedBy(() =>
      expect(vault.unlock()).rejects.toMatchObject({ code: 'cancelled' }),
    )
    spy.mockRestore()
    expect(sizes).toContain(ML_KEM_SECRET_KEY)
    vault.close()
  })

  it('zeroes a PRF output it cannot use', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-prf') })
    await vault.protect()
    vault.lock()
    const { get } = navigator.credentials
    navigator.credentials.get = async (options) => {
      const credential = await get({ ...options, signal: new AbortController().signal })
      vault.lock()
      return credential
    }
    const sizes = await sizesWipedBy(() =>
      expect(vault.unlock()).rejects.toMatchObject({ code: 'cancelled' }),
    )
    expect(sizes).toEqual([PRF_OUTPUT])

    // Nor does an output of the wrong length stay in memory
    navigator.credentials.get = get
    webauthn.config.prfResultOverride = { value: new Uint8Array(16).fill(7) }
    const malformed = await sizesWipedBy(() =>
      expect(vault.unlock()).rejects.toMatchObject({ code: 'unsupported' }),
    )
    expect(malformed).toEqual([16])
    vault.close()
  })

  it('zeroes the seed and key of a protect() that was not committed', async () => {
    const name = uniqueDbName('wipe-failed-protect')
    const vault = await Vault.open({ name })
    const other = await Vault.open({ name })
    const wrap = crypto.subtle.wrapKey.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'wrapKey').mockImplementation(async (...args) => {
      spy.mockRestore()
      await other.protect()
      wiped.length = 0
      return wrap(...args)
    })
    const sizes = await sizesWipedBy(() =>
      expect(vault.protect()).rejects.toMatchObject({ code: 'protected' }),
    )
    expect(sizes).toEqual(expect.arrayContaining([ML_KEM_SEED, ML_KEM_SECRET_KEY]))
    vault.close()
    other.close()
  })

  it('zeroes generated private keys and the ML-KEM shared secret', async () => {
    const vault = await Vault.open({ name: uniqueDbName('wipe-keys') })
    const scope = vault.scope('app')
    // 32 bytes each: the secp256k1 scalar and the ML-DSA seed
    const signed = async (type: 'secp256k1' | 'ml-dsa-65') => {
      const key = await scope.generate(type)
      return sizesWipedBy(() => scope.sign(key, new Uint8Array(1)))
    }
    expect(await sizesWipedBy(() => scope.generate('secp256k1'))).toEqual([SCALAR_SEED, 32])
    expect(await sizesWipedBy(() => scope.generate('ml-dsa-65'))).toEqual([ML_DSA_SECRET_KEY, 32])
    await vault.protect()
    expect(await signed('secp256k1')).toEqual([PQ_SECRET, PQ_SECRET, 32])
    expect(await signed('ml-dsa-65')).toEqual(expect.arrayContaining([32, ML_DSA_SECRET_KEY]))
    let key = await scope.generate('ed25519')
    // ed25519 private keys never leave WebCrypto, so what is wiped here is the shared secret
    const sealing = await sizesWipedBy(async () => {
      key = await scope.generate('ed25519')
    })
    expect(sealing).toContain(PQ_SECRET)
    expect(await sizesWipedBy(() => scope.sign(key, new Uint8Array(1)))).toContain(PQ_SECRET)
    vault.close()
  })
})
