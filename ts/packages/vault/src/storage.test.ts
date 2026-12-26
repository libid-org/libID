import { ED25519_TORSION_SUBGROUP } from '@noble/curves/ed25519.js'
import { p256 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { beforeEach, describe, expect, it } from 'vitest'
import { type Bytes, copyBytes, encode, fromHex } from './bytes.js'
import { beginTransaction, openDatabase, runTransaction } from './db.js'
import { Lock, Vault } from './index.js'
import { keyAad } from './key-types/sealed.js'
import { P256_SPKI_LENGTH, p256PointToSpki } from './p256-spki.js'
import { methodAad } from './protection.js'
import { keyId } from './records.js'
import {
  type Encapsulation,
  isMlKemPublicKey,
  ML_KEM_CIPHERTEXT_LENGTH,
  ML_KEM_PUBLIC_KEY_LENGTH,
  SEAL_KEY_USAGES,
  type Sealed,
  sealHybrid,
} from './seal.js'
import { KEYS_STORE, META_STORE } from './storage.js'
import {
  deleteRawHeader,
  FakeWebAuthn,
  installFakeIndexedDb,
  openProtected,
  openRawDb,
  passkeyOf,
  putRawHeader,
  putRawKey,
  readRawHeader,
  readRawKey,
  toHex,
  uniqueDbName,
  withRawStore,
} from './test-helpers.js'
import type { KeyFields, ProtectedHeader } from './types.js'

/** Records are only ever opened under the browser-held key to be re-sealed. */
async function expectProtectFails(lock: Lock, code: string): Promise<void> {
  const webauthn = new FakeWebAuthn()
  webauthn.install()
  try {
    await expect(lock.protect()).rejects.toMatchObject({ code })
  } finally {
    webauthn.uninstall()
  }
}

/** Error codes of the records `vault` cannot read. */
async function unreadable(vault: Vault): Promise<string[]> {
  return (await vault.list()).unreadable.map(({ error }) => error.code)
}

describe('Storage integrity, hybrid PQ sealing, fail-closed parsing, and versioning', () => {
  beforeEach(() => {
    installFakeIndexedDb()
  })

  it('stores zero plaintext private keys: under one browser key, then under P-256 + ML-KEM-768 once protected', async () => {
    const name = uniqueDbName('pq-seal')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const keys = [
      await vault.generate('ed25519'),
      await vault.generate('secp256k1'),
      await vault.generate('ml-dsa-65'),
    ]
    type Raw = {
      sealed: { kem?: Record<string, Uint8Array>; iv: Uint8Array; ciphertext: Uint8Array }
    }

    const header = (await readRawHeader(name)) as { id: Uint8Array; key: CryptoKey }
    expect(header).toEqual({ v: 1, kind: 'none', id: header.id, key: header.key })
    expect(header.id).toHaveLength(16)
    expect(header.key.extractable).toBe(false)
    for (const { vault, id } of keys) {
      const { sealed } = (await readRawKey(name, vault, id)) as Raw
      expect(Object.keys(sealed).sort()).toEqual(['ciphertext', 'iv'])
      expect(sealed.iv).toHaveLength(12)
      expect(sealed.ciphertext.byteLength).toBeGreaterThan(16)
    }

    const webauthn = new FakeWebAuthn()
    webauthn.install()
    try {
      await lock.protect()
    } finally {
      webauthn.uninstall()
    }
    const protectedHeader = (await readRawHeader(name)) as ProtectedHeader
    expect(protectedHeader.wrappingPublicKey.p256).toHaveLength(P256_SPKI_LENGTH)
    expect(protectedHeader.wrappingPublicKey.mlKem768).toHaveLength(ML_KEM_PUBLIC_KEY_LENGTH)
    // 64-byte ML-KEM-768 seed + 16-byte AES-GCM tag = 80 bytes
    const passkey = passkeyOf(protectedHeader)
    expect(passkey.wrappedMlKemSeed).toHaveLength(80)
    expect(Object.values(passkey).some((value) => value instanceof CryptoKey)).toBe(false)
    for (const { vault, id } of keys) {
      const { sealed } = (await readRawKey(name, vault, id)) as Raw
      expect(sealed.kem?.ephemeralPublicKey).toHaveLength(P256_SPKI_LENGTH)
      expect(sealed.kem?.kemCiphertext).toHaveLength(ML_KEM_CIPHERTEXT_LENGTH)
    }
    lock.close()
  })

  it('seals every key with an IV of its own', async () => {
    const name = uniqueDbName('ivs')
    const lock = await openProtected(name)
    const ivs = new Set<string>()
    const generate = async () => {
      const { id } = await new Vault(lock, 'app').generate('secp256k1')
      const { sealed } = (await readRawKey(name, 'app', id)) as { sealed: Sealed }
      ivs.add(toHex(sealed.iv))
    }
    await generate()
    await generate()
    // All under one key from here on
    await lock.wipe()
    await generate()
    await generate()
    expect(ivs.size).toBe(4)
    lock.close()
  })

  it('detects tampering in either the P-256 or ML-KEM-768 half of hybrid sealed ciphertext', async () => {
    const name = uniqueDbName('hybrid-tamper')
    const lock = await openProtected(name)
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('ml-dsa-65')
    const msg = new TextEncoder().encode('integrity check')

    const original = (await readRawKey(name, 'app', key.id)) as {
      sealed: {
        kem: { ephemeralPublicKey: Uint8Array; kemCiphertext: Uint8Array }
        iv: Uint8Array
        ciphertext: Uint8Array
      }
    }

    // 1. Flip one bit in ML-KEM-768 ciphertext (implicit rejection yields wrong pqSecret -> AES-GCM fails)
    const badKem = structuredClone(original)
    badKem.sealed.kem.kemCiphertext[0] = (badKem.sealed.kem.kemCiphertext[0] ?? 0) ^ 0x01
    await putRawKey(name, badKem)
    await expect(vault.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 2. Flip one bit in IV
    const badIv = structuredClone(original)
    badIv.sealed.iv[0] = (badIv.sealed.iv[0] ?? 0) ^ 0x80
    await putRawKey(name, badIv)
    await expect(vault.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 3. Flip one bit in ciphertext
    const badCt = structuredClone(original)
    badCt.sealed.ciphertext[0] = (badCt.sealed.ciphertext[0] ?? 0) ^ 0x01
    await putRawKey(name, badCt)
    await expect(vault.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 4. Replace ephemeralPublicKey with another valid P-256 SPKI (wrong ECDH secret -> AES-GCM fails)
    const otherPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey'],
    )
    const otherSpki = new Uint8Array(await crypto.subtle.exportKey('spki', otherPair.publicKey))
    const badEph = structuredClone(original)
    badEph.sealed.kem.ephemeralPublicKey = otherSpki
    await putRawKey(name, badEph)
    await expect(vault.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 5. An envelope without its KEM half, as in an unprotected lock, is never opened
    const { iv, ciphertext } = original.sealed
    await putRawKey(name, { ...original, sealed: { iv, ciphertext } })
    await expect(vault.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Restore original -> signs cleanly again
    await putRawKey(name, original)
    expect((await vault.sign(key, msg)).bytes).toHaveLength(3309)
    lock.close()

    // Nor does protect() open an envelope with one
    const plainName = uniqueDbName('hybrid-in-plain')
    const plain = await Lock.open({ name: plainName })
    const plainKey = await new Vault(plain, 'app').generate('ml-dsa-65')
    const raw = (await readRawKey(plainName, 'app', plainKey.id)) as { sealed: object }
    await putRawKey(plainName, { ...raw, sealed: { ...raw.sealed, kem: original.sealed.kem } })
    await expectProtectFails(plain, 'corrupted')
    plain.close()
  })

  it('detects AAD tampering (label, createdAt, cross-key ciphertext swap) and key substitution', async () => {
    const name = uniqueDbName('aad-tamper')
    const lock = await openProtected(name)
    const vault = new Vault(lock, 'app')
    const k1 = await vault.generate('secp256k1', { label: 'Wallet A' })
    const k2 = await vault.generate('secp256k1', { label: 'Wallet B' })
    const msg = new TextEncoder().encode('aad test')

    const r1 = (await readRawKey(name, 'app', k1.id)) as Record<string, unknown>
    const r2 = (await readRawKey(name, 'app', k2.id)) as Record<string, unknown>

    // Mutate label -> AAD mismatch on sign
    await putRawKey(name, { ...r1, label: 'Spoofed' })
    await expect(vault.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Mutate createdAt -> AAD mismatch on sign
    await putRawKey(name, { ...r1, createdAt: (r1.createdAt as number) + 1 })
    await expect(vault.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Swap sealed envelope from k2 into k1 -> AAD mismatch on sign
    await putRawKey(name, { ...r1, sealed: r2.sealed })
    await expect(vault.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Mutate publicKey -> id mismatch caught immediately on list()
    await putRawKey(name, { ...r1, publicKey: r2.publicKey })
    expect(await unreadable(vault)).toEqual(['corrupted'])
    lock.close()
  })

  it('fails closed on deleted header, extra fields, bad CryptoKey attributes, and bad public keys', async () => {
    const name = uniqueDbName('corrupt-shapes')
    const lock = await Lock.open({ name, rpId: 'lock.example' })
    const vault = new Vault(lock, 'app')
    const key = await vault.generate('ed25519')
    const validHeader = (await readRawHeader(name)) as Record<string, unknown>
    const validKey = (await readRawKey(name, 'app', key.id)) as Record<string, unknown>

    // 1. Deleted header with surviving keys -> corrupted on every read/write/delete; wipe recovers
    await deleteRawHeader(name)
    await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(vault.list()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(vault.delete(key)).rejects.toMatchObject({ code: 'corrupted' })
    await putRawHeader(name, validHeader)

    // 3. Extra field on header -> corrupted
    await putRawHeader(name, { ...validHeader, sneaky: 1 })
    await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 4. No version there can ever be -> corrupted
    for (const v of ['1', 0, -1, 1.5, undefined]) {
      await putRawHeader(name, { ...validHeader, v })
      await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })
    }

    // 5. Unprotected header with an EXTRACTABLE CryptoKey, wrong length or usages, or a bad id -> corrupted!
    const aes = (length: number, extractable: boolean, usages: readonly KeyUsage[], name = 'GCM') =>
      crypto.subtle.generateKey({ name: `AES-${name}`, length }, extractable, usages)
    for (const bad of [
      { key: await aes(256, true, SEAL_KEY_USAGES) },
      { key: await aes(128, false, SEAL_KEY_USAGES) },
      { key: await aes(256, false, ['encrypt']) },
      { key: await aes(256, false, SEAL_KEY_USAGES, 'CBC') },
      { key: new Uint8Array(32) },
      { id: new Uint8Array(15) },
      { kind: 'No name' },
    ]) {
      await putRawHeader(name, { ...validHeader, ...bad })
      await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })
    }

    // 6. Malformed protected headers, including an ML-KEM key with a 12-bit coefficient >= 3329 -> corrupted!
    const protectedName = uniqueDbName('corrupt-protected-shapes')
    ;(await openProtected(protectedName)).close()
    const protectedHeader = (await readRawHeader(protectedName)) as ProtectedHeader
    const { wrappingPublicKey } = protectedHeader
    const passkey = passkeyOf(protectedHeader)
    const { salt: _salt, ...withoutSalt } = passkey
    const { credentialId: _id, rpId: _rpId, publicKeys, type: _type, ...wrapped } = passkey
    const hmac = (extractable: boolean, usages: KeyUsage[], length = 256, hash = 'SHA-256') =>
      crypto.subtle.generateKey({ name: 'HMAC', hash, length }, extractable, usages)
    const password = {
      ...wrapped,
      type: 'password',
      memory: 65536,
      passes: 3,
      key: await hmac(false, ['sign']),
    }
    await putRawHeader(name, { ...protectedHeader, methods: [passkey, password] })
    const readable = await Lock.open({ name })
    expect(await readable.state()).toBe('locked')
    readable.close()
    for (const methods of [
      undefined,
      [],
      { 0: passkey, length: 1 },
      [undefined],
      [withoutSalt],
      [{ ...passkey, type: 'No name' }],
      [{ ...passkey, v: 0 }],
      [{ ...passkey, rpId: '' }],
      [{ ...passkey, extra: 1 }],
      [{ ...passkey, publicKeys: undefined }],
      [{ ...passkey, publicKeys: [new Uint8Array(91)] }],
      [{ ...passkey, publicKeys: Array(3).fill(publicKeys[0]) }],
      [{ ...passkey, credentialId: new Uint8Array(1024) }],
      [{ ...passkey, wrappedMlKemSeed: new Uint8Array(16) }],
      [passkey, { ...passkey, p256Iv: new Uint8Array(11) }],
      [password, password],
      [{ ...password, memory: 7 }],
      [{ ...password, memory: 2 ** 21 }],
      [{ ...password, passes: 0 }],
      [{ ...password, passes: 65 }],
      [{ ...password, key: await hmac(true, ['sign']) }],
      [{ ...password, key: await hmac(false, ['verify']) }],
      [{ ...password, key: await hmac(false, ['sign', 'verify']) }],
      [{ ...password, key: await hmac(false, ['sign'], 512) }],
      [{ ...password, key: await hmac(false, ['sign'], 256, 'SHA-512') }],
      [{ ...password, credentialId: passkey.credentialId }],
    ]) {
      await putRawHeader(name, { ...protectedHeader, methods })
      await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })
    }
    for (const bad of [
      { ...protectedHeader, extra: 1 },
      {
        ...protectedHeader,
        wrappingPublicKey: {
          ...wrappingPublicKey,
          mlKem768: new Uint8Array(ML_KEM_PUBLIC_KEY_LENGTH).fill(0xff),
        },
      },
    ]) {
      await putRawHeader(name, bad)
      await expect(lock.state()).rejects.toMatchObject({ code: 'corrupted' })
    }

    // Restore valid header
    await putRawHeader(name, validHeader)

    // 7. Out-of-range createdAt (> JS Date max 8_640_000_000_000_000) -> corrupted on list()
    await putRawKey(name, { ...validKey, createdAt: 8_640_000_000_000_001 })
    expect(await unreadable(vault)).toEqual(['corrupted'])

    // 8. Small-order Ed25519 public key -> corrupted on list()
    const torsion = fromHex(ED25519_TORSION_SUBGROUP[0]!)
    await vault.delete(key)
    const small = { ...validKey, publicKey: torsion, id: keyId('app', 'ed25519', torsion) }
    await putRawKey(name, small)
    expect(await unreadable(vault)).toEqual(['corrupted'])
    await vault.delete({ ...key, id: small.id })

    // Fields that v1 does not know, at every level, bad labels, and resizable buffers
    const sealed = validKey.sealed as { iv: Uint8Array; ciphertext: Uint8Array }
    const spki = p256PointToSpki(p256.getPublicKey(p256.keygen().secretKey, false))
    const kem = { ephemeralPublicKey: spki, kemCiphertext: new Uint8Array(1088) }
    const resizable = new Uint8Array(
      new (ArrayBuffer as new (length: number, options: object) => ArrayBuffer)(12, {
        maxByteLength: 24,
      }),
    )
    await putRawKey(name, { ...validKey, sealed: { ...sealed, kem } })
    expect(await unreadable(vault)).toEqual([])
    for (const bad of [
      { sneaky: 1 },
      { sealed: { ...sealed, sneaky: 1 } },
      { sealed: { ...sealed, kem: { ...kem, sneaky: 1 } } },
      { sealed: { ...sealed, iv: resizable } },
      { label: 1 },
      { label: 'x'.repeat(257) },
    ]) {
      await putRawKey(name, { ...validKey, ...bad })
      expect(await unreadable(vault)).toEqual(['corrupted'])
    }

    // 9. Well-formed unknown key type -> incompatible in its vault only
    await putRawKey(name, validKey)
    const futureVault = new Vault(lock, 'future')
    await withRawStore(name, KEYS_STORE, 'readwrite', (store) => {
      store.put({
        v: 1,
        vault: 'future',
        id: 'future-id',
        type: 'future-pq-sig',
        publicKey: new Uint8Array(32),
        createdAt: Date.now(),
      })
      return undefined
    })
    expect(await unreadable(futureVault)).toEqual(['incompatible'])
    expect((await vault.list()).keys).toHaveLength(1)

    // 10. Impossible ciphertext lengths (tag-only 16B and wrong fixed 47B) and >1023B credentialId fail at parse time
    const secpKey = await vault.generate('secp256k1')
    const rawSecp = (await readRawKey(name, 'app', secpKey.id)) as {
      sealed: { ciphertext: Uint8Array }
    }
    const badSecp = structuredClone(rawSecp)
    badSecp.sealed.ciphertext = new Uint8Array(47)
    await putRawKey(name, badSecp)
    expect(await unreadable(vault)).toEqual(['corrupted'])
    await putRawKey(name, rawSecp)

    const badCtKey = structuredClone(validKey) as { sealed: { ciphertext: Uint8Array } }
    badCtKey.sealed.ciphertext = new Uint8Array(16)
    await putRawKey(name, badCtKey)
    expect(await unreadable(vault)).toEqual(['corrupted'])
    await putRawKey(name, validKey)

    const webauthn = new FakeWebAuthn()
    webauthn.install()
    try {
      const pkKey = await vault.generate('passkey')
      const rawPk = (await readRawKey(name, 'app', pkKey.id)) as { credentialId: Uint8Array }
      const tooLong = new Uint8Array(1024)
      const id = keyId('app', 'passkey', tooLong)
      await putRawKey(name, { ...rawPk, credentialId: tooLong, id })
      expect(await unreadable(vault)).toEqual(['corrupted'])
      await vault.delete({ ...pkKey, id })

      // A vault name that `new Vault(lock, )` refuses, so that only protect() comes across it
      const nowhere = { ...rawPk, vault: '', id: keyId('', 'passkey', pkKey.credentialId) }
      await putRawKey(name, nowhere)
      await expect(lock.protect()).rejects.toMatchObject({ code: 'corrupted' })
    } finally {
      webauthn.uninstall()
    }

    // Non-empty array-valued malformed key id must be caught by the list() of its vault
    const arrayVault = new Vault(lock, 'array-id-vault')
    await withRawStore(name, KEYS_STORE, 'readwrite', (store) => {
      store.put({ v: 1, vault: 'array-id-vault', id: [1, 2], type: 'ed25519' })
      return undefined
    })
    expect(await unreadable(arrayVault)).toEqual(['corrupted'])

    // 11. Wipe always recovers even from corrupted/incompatible storage, also after a reload
    for (const header of [undefined, { ...validHeader, sneaky: 1 }]) {
      await putRawKey(name, validKey)
      if (header) await putRawHeader(name, header)
      else await deleteRawHeader(name)
      const reloaded = await Lock.open({ name })
      await expect(reloaded.state()).rejects.toMatchObject({ code: 'corrupted' })
      await reloaded.wipe()
      expect(await reloaded.state()).toBe('empty')
      reloaded.close()
    }
    lock.close()
  })

  it('rejects a newer IndexedDB schema version as incompatible and foreign v1 DB as corrupted', async () => {
    const newerName = uniqueDbName('newer-schema')
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(newerName, 2)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta')
        req.result.createObjectStore('keys', { keyPath: ['vault', 'id'] })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await expect(Lock.open({ name: newerName })).rejects.toMatchObject({
      code: 'incompatible',
      retryable: false,
    })

    const foreignName = uniqueDbName('foreign-v1')
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(foreignName, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('something-else')
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await expect(Lock.open({ name: foreignName })).rejects.toMatchObject({
      code: 'corrupted',
      retryable: false,
    })

    // Foreign v1 DB with same store names but wrong keyPath on `keys` -> corrupted!
    const wrongKeyPath = uniqueDbName('wrong-keypath-v1')
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(wrongKeyPath, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta')
        req.result.createObjectStore('keys', { keyPath: 'id' })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await expect(Lock.open({ name: wrongKeyPath })).rejects.toMatchObject({
      code: 'corrupted',
      retryable: false,
    })
  })

  it('validates FIPS 203 ML-KEM-768 12-bit coefficient bounds exactly (q = 3329) and preserves ConstraintError on abort', async () => {
    // Boundary test: pack two 12-bit values (d1, d2) into the first 3 bytes of a 1184-byte buffer
    const makePk = (d1: number, d2: number): Uint8Array => {
      const buf = new Uint8Array(ML_KEM_PUBLIC_KEY_LENGTH)
      buf[0] = d1 & 0xff
      buf[1] = ((d1 >> 8) & 0x0f) | ((d2 & 0x0f) << 4)
      buf[2] = (d2 >> 4) & 0xff
      return buf
    }
    expect(isMlKemPublicKey(makePk(3328, 3328))).toBe(true)
    expect(isMlKemPublicKey(makePk(3329, 0))).toBe(false)
    expect(isMlKemPublicKey(makePk(0, 3329))).toBe(false)
    expect(isMlKemPublicKey(new Uint8Array(ML_KEM_PUBLIC_KEY_LENGTH - 1))).toBe(false)
    // Cross-check agreement with @noble/post-quantum ml_kem768.prepare()
    ml_kem768.prepare(makePk(3328, 3328)).clean()
    expect(() => ml_kem768.prepare(makePk(3329, 0))).toThrow()
    expect(() => ml_kem768.prepare(makePk(0, 3329))).toThrow()

    // Transaction abort from ConstraintError must preserve ConstraintError (not AbortError) as cause
    const name = uniqueDbName('constraint-cause')
    const lock = await Lock.open({ name })
    await new Vault(lock, 'app').generate('ed25519')
    const db = await openRawDb(name)
    try {
      await expect(
        runTransaction(beginTransaction(db, [META_STORE], 'readwrite'), async (tx) => {
          const req = tx.objectStore(META_STORE).add({ dup: true }, 'header')
          req.onerror = () => {} // Do not preventDefault -> aborts tx with ConstraintError
        }),
      ).rejects.toMatchObject({
        code: 'unavailable',
        cause: { name: 'ConstraintError' },
      })
    } finally {
      db.close()
      lock.close()
    }
  })

  it('stores a v1 protected lock that another implementation opens, given the PRF output', async () => {
    const name = uniqueDbName('v1-format')
    const webauthn = new FakeWebAuthn()
    webauthn.install()
    const lock = await Lock.open({ name })
    const key = await new Vault(lock, 'app').generate('secp256k1', { label: 'L' })
    try {
      await lock.protect()
    } finally {
      webauthn.uninstall()
    }
    const header = (await readRawHeader(name)) as ProtectedHeader
    const record = (await readRawKey(name, 'app', key.id)) as KeyFields & {
      sealed: Sealed & { kem: Encapsulation }
    }

    const open = async (raw: Uint8Array, iv: Bytes, additionalData: Bytes, ciphertext: Bytes) => {
      const cipher = await crypto.subtle.importKey('raw', copyBytes(raw), 'AES-GCM', false, [
        'decrypt',
      ])
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, cipher, ciphertext)
    }
    const ecdh = { name: 'ECDH', namedCurve: 'P-256' }

    const prf = hmac(
      sha256,
      webauthn.credentials.at(-1)!.prfKey,
      encode('vault/v1/unlock', header.id),
    )
    const passkey = passkeyOf(header)
    const kek = (info: string) => hkdf(sha256, prf, passkey.salt, encode(info), 32)
    const aad = methodAad(header, passkey)
    const pkcs8 = await open(
      kek('vault/v1/unlock/p256'),
      passkey.p256Iv,
      aad,
      passkey.wrappedP256PrivateKey,
    )
    const seed = await open(
      kek('vault/v1/unlock/mlkem'),
      passkey.mlKemIv,
      aad,
      passkey.wrappedMlKemSeed,
    )

    const { ephemeralPublicKey, kemCiphertext } = record.sealed.kem
    const { wrappingPublicKey } = header
    const classical = await crypto.subtle.deriveBits(
      {
        name: 'ECDH',
        public: await crypto.subtle.importKey('spki', ephemeralPublicKey, ecdh, false, []),
      },
      await crypto.subtle.importKey('pkcs8', pkcs8, ecdh, false, ['deriveBits']),
      256,
    )
    const { secretKey } = ml_kem768.keygen(new Uint8Array(seed))
    const postQuantum = ml_kem768.decapsulate(kemCiphertext, secretKey)
    const transcript = sha512(
      encode(
        'vault/v1/seal-p256-mlkem768',
        wrappingPublicKey.p256,
        ephemeralPublicKey,
        wrappingPublicKey.mlKem768,
        kemCiphertext,
      ),
    )
    const scalar = await open(
      hkdf(sha256, new Uint8Array(classical), postQuantum, transcript, 32),
      record.sealed.iv,
      keyAad(record),
      record.sealed.ciphertext,
    )
    expect(secp256k1.getPublicKey(new Uint8Array(scalar), true)).toEqual(key.publicKey)
    lock.close()
  })

  it('reports what a newer build wrote as incompatible, and does not wipe it', async () => {
    const name = uniqueDbName('newer')
    const lock = await openProtected(name)
    const key = await new Vault(lock, 'app').generate('ed25519')
    const header = (await readRawHeader(name)) as ProtectedHeader
    const passkey = passkeyOf(header)
    for (const newer of [
      { ...header, v: 2 },
      { ...header, v: 2, unheardOf: 1 },
      { v: 1, kind: 'future' },
      { ...header, methods: [{ ...passkey, v: 2, unheardOf: 1 }] },
      { ...header, methods: [passkey, { v: 1, type: 'future' }] },
    ]) {
      await putRawHeader(name, newer)
      await expect(lock.state()).rejects.toMatchObject({ code: 'incompatible' })
      await expect(lock.wipe()).rejects.toMatchObject({ code: 'incompatible' })
      await expect(Lock.open({ name })).rejects.toMatchObject({ code: 'incompatible' })
      expect(await readRawHeader(name)).toEqual(newer)
    }
    await putRawHeader(name, header)

    // One newer key does not get in the way of the others
    const record = (await readRawKey(name, 'app', key.id)) as KeyFields
    const other = await new Vault(lock, 'app').generate('ed25519')
    await putRawKey(name, { ...record, v: 2, unheardOf: 1 })
    expect(await unreadable(new Vault(lock, 'app'))).toEqual(['incompatible'])
    await expect(new Vault(lock, 'app').sign(key, new Uint8Array(1))).rejects.toMatchObject({
      code: 'incompatible',
    })
    expect((await new Vault(lock, 'app').list()).keys).toEqual([other])
    lock.close()
  })

  it('pins v1 canonical framing, keyId, keyAad, and methodAad encodings against unintended format drift', async () => {
    // 123 (integer) and '123' (string) never collide
    expect(toHex(encode(123))).not.toBe(toHex(encode('123')))
    expect(toHex(encode('a', 'bc'))).not.toBe(toHex(encode('ab', 'c')))
    expect(toHex(encode('hi', 1, copyBytes(new Uint8Array([0xab, 0xcd]))))).toBe(
      '01000000026869030000000800000000000000010200000002abcd',
    )

    const id = keyId('app', 'ed25519', copyBytes(new Uint8Array(32)))
    expect(id).toBe('Q_uhzeU6h_qN0lKnmYUIRyXh-632UqqIE6WlDBI3v6M')

    const aadWithoutLabel = keyAad({
      v: 1,
      vault: 's',
      id,
      type: 'ed25519',
      publicKey: copyBytes(new Uint8Array(32)),
      createdAt: 1700000000000,
    })
    const aadWithLabel = keyAad({
      v: 1,
      vault: 's',
      id,
      type: 'ed25519',
      publicKey: copyBytes(new Uint8Array(32)),
      createdAt: 1700000000000,
      label: 'L',
    })
    const expectedNoLabel =
      '010000000c7661756c742f76312f6b657903000000080000000000000001010000000173010000002b515f75687a655536685f714e306c4b6e6d595549527958682d363332557171494536576c4442493376364d0100000007656432353531390200000020000000000000000000000000000000000000000000000000000000000000000003000000080000018bcfe56800'
    expect(toHex(aadWithoutLabel)).toBe(expectedNoLabel)
    expect(toHex(aadWithLabel)).toBe(`${expectedNoLabel}01000000056c6162656c01000000014c`)

    const header = {
      id: copyBytes(new Uint8Array([9])),
      wrappingPublicKey: {
        p256: copyBytes(new Uint8Array([1, 2])),
        mlKem768: copyBytes(new Uint8Array([3, 4])),
      },
    } as const
    const salt = copyBytes(new Uint8Array([7, 8]))
    const headerPart =
      '010000000f7661756c742f76312f68656164657203000000080000000000000001020000000109020000000201020200000002030401000000'
    const passkey = methodAad(header, {
      v: 1,
      type: 'passkey',
      salt,
      credentialId: copyBytes(new Uint8Array([5, 6])),
      rpId: 'a.b',
      publicKeys: [copyBytes(new Uint8Array([10])), copyBytes(new Uint8Array([11]))],
    })
    expect(toHex(passkey)).toBe(
      `${headerPart}07706173736b657902000000020708020000000205060100000003612e6202000000010a02000000010b`,
    )
    const password = methodAad(header, {
      v: 1,
      type: 'password',
      salt,
      memory: 65536,
      passes: 3,
      key: undefined as unknown as CryptoKey,
    })
    expect(toHex(password)).toBe(
      `${headerPart}0870617373776f7264020000000207080300000008000000000001000003000000080000000000000003`,
    )
  })

  it('classifies transient WebCrypto and IndexedDB infrastructure errors as unavailable and preserves programming errors', async () => {
    const name = uniqueDbName('error-classification')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    await vault.generate('ed25519')
    const signing = new Vault(await openProtected(uniqueDbName('error-classification-sign')), 'app')
    const ed = await signing.generate('ed25519')
    const msg = new Uint8Array([1, 2, 3])

    // 1. Transient failure inside crypto.subtle.sign('Ed25519', ...) -> retryable unavailable (NOT corrupted)
    const origSign = crypto.subtle.sign.bind(crypto.subtle)
    let signFailedOnce = false
    Object.defineProperty(crypto.subtle, 'sign', {
      value: async (...args: Parameters<typeof crypto.subtle.sign>) => {
        if (!signFailedOnce) {
          signFailedOnce = true
          throw new DOMException('Transient sign hiccup', 'OperationError')
        }
        return origSign(...args)
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(signing.sign(ed, msg)).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
      })
      // Retrying succeeds with the intact key
      expect((await signing.sign(ed, msg)).bytes).toHaveLength(64)
    } finally {
      Object.defineProperty(crypto.subtle, 'sign', {
        value: origSign,
        writable: true,
        configurable: true,
      })
    }

    // 2. Transient failure during ephemeral ECDH keygen inside protect() reseal -> unavailable (NOT corrupted)
    const webauthn = new FakeWebAuthn()
    webauthn.install()
    const origGen = crypto.subtle.generateKey.bind(crypto.subtle)
    let ecdhCalls = 0
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: async (...args: Parameters<typeof crypto.subtle.generateKey>) => {
        const alg = args[0] as { name?: string }
        if (alg?.name === 'ECDH') {
          ecdhCalls += 1
          // Call 1 is the new wrapping key pair; call 2 is the ephemeral key inside reseal()
          if (ecdhCalls === 2) {
            throw new DOMException('Transient ECDH hiccup', 'OperationError')
          }
        }
        return origGen(...args)
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(lock.protect()).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
      })
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGen,
        writable: true,
        configurable: true,
      })
      webauthn.uninstall()
    }

    // 3. Missing WebCrypto algorithm (NotSupportedError) -> non-retryable unsupported on generate, sign, and protect
    const origGenerate = crypto.subtle.generateKey.bind(crypto.subtle)
    const origUnwrap = crypto.subtle.unwrapKey.bind(crypto.subtle)
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: async () => {
        throw new DOMException('Ed25519 not supported', 'NotSupportedError')
      },
      writable: true,
      configurable: true,
    })
    Object.defineProperty(crypto.subtle, 'unwrapKey', {
      value: async () => {
        throw new DOMException('Ed25519 not supported', 'NotSupportedError')
      },
      writable: true,
      configurable: true,
    })
    try {
      await expect(vault.generate('ed25519')).rejects.toMatchObject({
        code: 'unsupported',
        retryable: false,
      })
      await expect(signing.sign(ed, msg)).rejects.toMatchObject({
        code: 'unsupported',
        retryable: false,
      })
      webauthn.install()
      try {
        await expect(lock.protect()).rejects.toMatchObject({
          code: 'unsupported',
          retryable: false,
        })
      } finally {
        webauthn.uninstall()
      }
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGenerate,
        writable: true,
        configurable: true,
      })
      Object.defineProperty(crypto.subtle, 'unwrapKey', {
        value: origUnwrap,
        writable: true,
        configurable: true,
      })
    }

    // 4. Programming TypeError inside runTransaction() callback propagates as TypeError (not unavailable)
    const rawDb = await openRawDb(name)
    try {
      await expect(
        runTransaction(beginTransaction(rawDb, [META_STORE], 'readonly'), async () => {
          throw new TypeError('bug inside tx callback')
        }),
      ).rejects.toThrow(TypeError)
    } finally {
      rawDb.close()
    }

    // 5. Schema inspection transaction error -> unavailable with cause (not corrupted)
    const origTx = IDBDatabase.prototype.transaction
    let failInspect = true
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      if (failInspect) {
        failInspect = false
        throw new DOMException('Disk busy', 'UnknownError')
      }
      return origTx.apply(this, args)
    }
    try {
      await expect(openDatabase(name, () => {})).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
        cause: { name: 'UnknownError' },
      })
    } finally {
      IDBDatabase.prototype.transaction = origTx
    }

    // 6. IndexedDB getter throwing SecurityError -> rejected VaultError('unavailable')
    const savedIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    Object.defineProperty(globalThis, 'indexedDB', {
      get() {
        throw new DOMException('Sandboxed iframe', 'SecurityError')
      },
      configurable: true,
    })
    try {
      await expect(openDatabase('blocked-origin', () => {})).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
        cause: { name: 'SecurityError' },
      })
    } finally {
      if (savedIdb) Object.defineProperty(globalThis, 'indexedDB', savedIdb)
    }

    lock.close()
  })

  it('catches attacker-sealed key substitution, a swapped browser key, and invalid sealed secp256k1 scalar', async () => {
    const name = uniqueDbName('substitute')
    const lock = await openProtected(name)
    const vault = new Vault(lock, 'app')
    const victim = await vault.generate('secp256k1', { label: 'Victim' })
    const header = (await readRawHeader(name)) as ProtectedHeader
    const seal = sealHybrid(header.wrappingPublicKey)
    const rawVictim = (await readRawKey(name, 'app', victim.id)) as {
      v: 1
      vault: string
      id: string
      type: 'secp256k1'
      publicKey: Uint8Array<ArrayBuffer>
      createdAt: number
      label: string
      sealed: unknown
    }

    // 1. Attacker seals a DIFFERENT valid scalar (0x00..01) to the lock's public wrapping key with matching AAD
    const attackerScalar = new Uint8Array(32)
    attackerScalar[31] = 1
    const aad = keyAad(rawVictim)
    const substitutedSealed = await seal(aad, ({ key, params }) =>
      crypto.subtle.encrypt(params, key, attackerScalar),
    )
    await putRawKey(name, { ...rawVictim, sealed: substitutedSealed })
    // Decryption succeeds, but post-sign verification catches that the key does not match publicKey!
    await expect(vault.sign(victim, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'corrupted',
    })

    // 2. Attacker seals an invalid scalar (all zeros) with matching AAD -> caught by isScalar() -> corrupted!
    const zeroScalar = new Uint8Array(32)
    const invalidScalarSealed = await seal(aad, ({ key, params }) =>
      crypto.subtle.encrypt(params, key, zeroScalar),
    )
    await putRawKey(name, { ...rawVictim, sealed: invalidScalarSealed })
    await expect(vault.sign(victim, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'corrupted',
    })

    lock.close()

    // 3. An unprotected header whose key is not the one records were sealed under -> corrupted on protect()!
    const plainName = uniqueDbName('substitute-plain')
    const plain = await Lock.open({ name: plainName })
    await new Vault(plain, 'app').generate('secp256k1')
    const plainHeader = (await readRawHeader(plainName)) as object
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      SEAL_KEY_USAGES,
    )
    await putRawHeader(plainName, { ...plainHeader, key })
    await expectProtectFails(plain, 'corrupted')
    plain.close()
  })

  it('retries transient WebKit OperationError during Ed25519 key generation', async () => {
    const name = uniqueDbName('webkit-ed25519-retry')
    const lock = await Lock.open({ name })
    const vault = new Vault(lock, 'app')
    const origGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle)
    let edCalls = 0
    const spy = (async (algorithm: unknown, extractable: boolean, usages: KeyUsage[]) => {
      if (algorithm === 'Ed25519') {
        edCalls += 1
        if (edCalls <= 2) throw new DOMException('Simulated WebKit quirk', 'OperationError')
      }
      return origGenerateKey(
        algorithm as Parameters<typeof origGenerateKey>[0],
        extractable,
        usages,
      )
    }) as typeof crypto.subtle.generateKey
    Object.defineProperty(crypto.subtle, 'generateKey', {
      value: spy,
      writable: true,
      configurable: true,
    })
    try {
      const key = await vault.generate('ed25519')
      expect(edCalls).toBe(3)
      expect(key.publicKey).toHaveLength(32)
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGenerateKey,
        writable: true,
        configurable: true,
      })
      lock.close()
    }
  })
})
