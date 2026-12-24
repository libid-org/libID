import { ED25519_TORSION_SUBGROUP } from '@noble/curves/ed25519.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { beforeEach, describe, expect, it } from 'vitest'
import { copyBytes, encode, fromHex, toHex } from './bytes.js'
import { beginTransaction, openDatabase, runTransaction } from './db.js'
import { Vault } from './index.js'
import { keyAad } from './key-types/sealed.js'
import { P256_SPKI_LENGTH } from './p256-spki.js'
import { protectionAad } from './protection.js'
import { keyId } from './records.js'
import { isMlKemPublicKey, ML_KEM_CIPHERTEXT_LENGTH, ML_KEM_PUBLIC_KEY_LENGTH } from './seal.js'
import { KEYS_STORE, META_STORE } from './storage.js'
import {
  deleteRawHeader,
  FakeWebAuthn,
  installFakeIndexedDb,
  openRawDb,
  putRawHeader,
  putRawKey,
  readRawHeader,
  readRawKey,
  uniqueDbName,
  withRawStore,
} from './test-helpers.js'

describe('Storage integrity, hybrid PQ sealing, fail-closed parsing, and versioning', () => {
  beforeEach(() => {
    installFakeIndexedDb()
  })

  it('stores zero plaintext private keys and uses hybrid P-256 + ML-KEM-768 sealing', async () => {
    const name = uniqueDbName('pq-seal')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const ed = await scope.generate('ed25519')
    const secp = await scope.generate('secp256k1')
    const pq = await scope.generate('ml-dsa-65')

    const header = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array; mlKem768: Uint8Array }
      protection: {
        kind: string
        p256PrivateKey: CryptoKey
        mlKemWrapKey: CryptoKey
        mlKemIv: Uint8Array
        wrappedMlKemSeed: Uint8Array
      }
    }
    expect(header.v).toBe(1)
    expect(header.wrappingPublicKey.p256).toHaveLength(P256_SPKI_LENGTH)
    expect(header.wrappingPublicKey.mlKem768).toHaveLength(ML_KEM_PUBLIC_KEY_LENGTH)
    expect(header.protection.kind).toBe('none')
    expect(header.protection.p256PrivateKey.extractable).toBe(false)
    expect(header.protection.mlKemWrapKey.extractable).toBe(false)
    // 64-byte ML-KEM-768 seed + 16-byte AES-GCM tag = 80 bytes
    expect(header.protection.wrappedMlKemSeed).toHaveLength(80)

    for (const k of [ed, secp, pq]) {
      const raw = (await readRawKey(name, k.scope, k.id)) as {
        sealed: {
          ephemeralPublicKey: Uint8Array
          kemCiphertext: Uint8Array
          iv: Uint8Array
          ciphertext: Uint8Array
        }
      }
      expect(raw.sealed.ephemeralPublicKey).toHaveLength(P256_SPKI_LENGTH)
      expect(raw.sealed.kemCiphertext).toHaveLength(ML_KEM_CIPHERTEXT_LENGTH)
      expect(raw.sealed.iv).toHaveLength(12)
      expect(raw.sealed.ciphertext.byteLength).toBeGreaterThan(16)
    }
    vault.close()
  })

  it('detects tampering in either the P-256 or ML-KEM-768 half of hybrid sealed ciphertext', async () => {
    const name = uniqueDbName('hybrid-tamper')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ml-dsa-65')
    const msg = new TextEncoder().encode('integrity check')

    const original = (await readRawKey(name, 'app', key.id)) as {
      sealed: {
        ephemeralPublicKey: Uint8Array
        kemCiphertext: Uint8Array
        iv: Uint8Array
        ciphertext: Uint8Array
      }
    }

    // 1. Flip one bit in ML-KEM-768 ciphertext (implicit rejection yields wrong pqSecret -> AES-GCM fails)
    const badKem = structuredClone(original)
    badKem.sealed.kemCiphertext[0] = (badKem.sealed.kemCiphertext[0] ?? 0) ^ 0x01
    await putRawKey(name, badKem)
    await expect(scope.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 2. Flip one bit in IV
    const badIv = structuredClone(original)
    badIv.sealed.iv[0] = (badIv.sealed.iv[0] ?? 0) ^ 0x80
    await putRawKey(name, badIv)
    await expect(scope.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 3. Flip one bit in ciphertext
    const badCt = structuredClone(original)
    badCt.sealed.ciphertext[0] = (badCt.sealed.ciphertext[0] ?? 0) ^ 0x01
    await putRawKey(name, badCt)
    await expect(scope.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // 4. Replace ephemeralPublicKey with another valid P-256 SPKI (wrong ECDH secret -> AES-GCM fails)
    const otherPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey'],
    )
    const otherSpki = new Uint8Array(await crypto.subtle.exportKey('spki', otherPair.publicKey))
    const badEph = structuredClone(original)
    badEph.sealed.ephemeralPublicKey = otherSpki
    await putRawKey(name, badEph)
    await expect(scope.sign(key, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Restore original -> signs cleanly again
    await putRawKey(name, original)
    expect((await scope.sign(key, msg)).bytes).toHaveLength(3309)
    vault.close()
  })

  it('detects AAD tampering (label, createdAt, cross-key ciphertext swap) and key substitution', async () => {
    const name = uniqueDbName('aad-tamper')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const k1 = await scope.generate('secp256k1', { label: 'Wallet A' })
    const k2 = await scope.generate('secp256k1', { label: 'Wallet B' })
    const msg = new TextEncoder().encode('aad test')

    const r1 = (await readRawKey(name, 'app', k1.id)) as Record<string, unknown>
    const r2 = (await readRawKey(name, 'app', k2.id)) as Record<string, unknown>

    // Mutate label -> AAD mismatch on sign
    await putRawKey(name, { ...r1, label: 'Spoofed' })
    await expect(scope.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Mutate createdAt -> AAD mismatch on sign
    await putRawKey(name, { ...r1, createdAt: (r1.createdAt as number) + 1 })
    await expect(scope.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Swap sealed envelope from k2 into k1 -> AAD mismatch on sign
    await putRawKey(name, { ...r1, sealed: r2.sealed })
    await expect(scope.sign(k1, msg)).rejects.toMatchObject({ code: 'corrupted' })

    // Mutate publicKey -> id mismatch caught immediately on list()
    await putRawKey(name, { ...r1, publicKey: r2.publicKey })
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
    vault.close()
  })

  it('fails closed on deleted header, foreign meta record, extra fields, bad CryptoKey attributes, and bad public keys', async () => {
    const name = uniqueDbName('corrupt-shapes')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const key = await scope.generate('ed25519')
    const validHeader = (await readRawHeader(name)) as Record<string, unknown>
    const validKey = (await readRawKey(name, 'app', key.id)) as Record<string, unknown>

    // 1. Deleted header with surviving keys -> corrupted on every read/write/delete; wipe recovers
    await deleteRawHeader(name)
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
    await expect(scope.delete(key)).rejects.toMatchObject({ code: 'corrupted' })
    await putRawHeader(name, validHeader)

    // 2. Foreign record in meta store -> corrupted
    await withRawStore(name, META_STORE, 'readwrite', (store) => {
      store.put({ rogue: true }, 'extra')
      return undefined
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    await withRawStore(name, META_STORE, 'readwrite', (store) => {
      store.delete('extra')
      return undefined
    })

    // 3. Extra field on header -> corrupted
    await putRawHeader(name, { ...validHeader, sneaky: 1 })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 4. Coerced version '1' or wrong version 2 inside v1 DB -> corrupted
    await putRawHeader(name, { ...validHeader, v: '1' })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })
    await putRawHeader(name, { ...validHeader, v: 2 })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 5. Review Concern #5: Unprotected header with EXTRACTABLE CryptoKey or wrong algorithm/usages -> corrupted!
    const extractableP256 = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey'],
    )
    await putRawHeader(name, {
      ...validHeader,
      protection: {
        ...(validHeader.protection as Record<string, unknown>),
        p256PrivateKey: extractableP256.privateKey,
      },
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    const wrongCurve = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-384' },
      false,
      ['deriveKey'],
    )
    await putRawHeader(name, {
      ...validHeader,
      protection: {
        ...(validHeader.protection as Record<string, unknown>),
        p256PrivateKey: wrongCurve.privateKey,
      },
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    const wrongUsageAes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
    ])
    await putRawHeader(name, {
      ...validHeader,
      protection: {
        ...(validHeader.protection as Record<string, unknown>),
        mlKemWrapKey: wrongUsageAes,
      },
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 6. Corrupted header.wrappingPublicKey.mlKem768 (invalid 12-bit coefficient >= 3329) -> corrupted on state()!
    const badMlKemPk = new Uint8Array(ML_KEM_PUBLIC_KEY_LENGTH).fill(0xff)
    await putRawHeader(name, {
      ...validHeader,
      wrappingPublicKey: {
        ...(validHeader.wrappingPublicKey as Record<string, unknown>),
        mlKem768: badMlKemPk,
      },
    })
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    // Restore valid header
    await putRawHeader(name, validHeader)

    // 7. Out-of-range createdAt (> JS Date max 8_640_000_000_000_000) -> corrupted on list()
    await putRawKey(name, { ...validKey, createdAt: 8_640_000_000_000_001 })
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })

    // 8. Small-order Ed25519 public key -> corrupted on list()
    const torsion = fromHex(ED25519_TORSION_SUBGROUP[0]!)
    await putRawKey(name, { ...validKey, publicKey: torsion })
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })

    // 9. Well-formed unknown key type -> incompatible in its scope only
    await putRawKey(name, validKey)
    const futureScope = vault.scope('future')
    await withRawStore(name, KEYS_STORE, 'readwrite', (store) => {
      store.put({
        v: 1,
        scope: 'future',
        id: 'future-id',
        type: 'future-pq-sig',
        publicKey: new Uint8Array(32),
        createdAt: Date.now(),
      })
      return undefined
    })
    await expect(futureScope.list()).rejects.toMatchObject({ code: 'incompatible' })
    expect(await scope.list()).toHaveLength(1)

    // 10. Impossible ciphertext lengths (tag-only 16B and wrong fixed 47B) and >1023B credentialId fail at parse time
    const secpKey = await scope.generate('secp256k1')
    const rawSecp = (await readRawKey(name, 'app', secpKey.id)) as {
      sealed: { ciphertext: Uint8Array }
    }
    const badSecp = structuredClone(rawSecp)
    badSecp.sealed.ciphertext = new Uint8Array(47)
    await putRawKey(name, badSecp)
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
    await putRawKey(name, rawSecp)

    const badCtKey = structuredClone(validKey) as { sealed: { ciphertext: Uint8Array } }
    badCtKey.sealed.ciphertext = new Uint8Array(16)
    await putRawKey(name, badCtKey)
    await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
    await putRawKey(name, validKey)

    const webauthn = new FakeWebAuthn()
    webauthn.install()
    try {
      const pkKey = await scope.generate('passkey')
      const rawPk = (await readRawKey(name, 'app', pkKey.id)) as { credentialId: Uint8Array }
      await putRawKey(name, { ...rawPk, credentialId: new Uint8Array(1024) })
      await expect(scope.list()).rejects.toMatchObject({ code: 'corrupted' })
      await putRawKey(name, rawPk)
    } finally {
      webauthn.uninstall()
    }

    // Non-empty array-valued malformed key id in scope must be caught by scoped list()!
    const arrayScope = vault.scope('array-id-scope')
    await withRawStore(name, KEYS_STORE, 'readwrite', (store) => {
      store.put({ v: 1, scope: 'array-id-scope', id: [1, 2], type: 'ed25519' })
      return undefined
    })
    await expect(arrayScope.list()).rejects.toMatchObject({ code: 'corrupted' })

    const badSeedHeader = structuredClone(validHeader) as {
      protection: { wrappedMlKemSeed: Uint8Array }
    }
    badSeedHeader.protection.wrappedMlKemSeed = new Uint8Array(16)
    await putRawHeader(name, badSeedHeader)
    await expect(vault.state()).rejects.toMatchObject({ code: 'corrupted' })

    // 11. Wipe always recovers even from corrupted/incompatible storage
    await deleteRawHeader(name)
    await vault.wipe()
    expect(await vault.state()).toBe('empty')
    vault.close()
  })

  it('rejects a newer IndexedDB schema version as incompatible and foreign v1 DB as corrupted', async () => {
    const newerName = uniqueDbName('newer-schema')
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(newerName, 2)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta')
        req.result.createObjectStore('keys', { keyPath: ['scope', 'id'] })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    await expect(Vault.open({ name: newerName })).rejects.toMatchObject({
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
    await expect(Vault.open({ name: foreignName })).rejects.toMatchObject({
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
    await expect(Vault.open({ name: wrongKeyPath })).rejects.toMatchObject({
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
    const vault = await Vault.open({ name })
    await vault.scope('app').generate('ed25519')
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
      vault.close()
    }
  })

  it('pins v1 canonical framing, keyId, keyAad, and protectionAad encodings against unintended format drift', async () => {
    // 123 (integer) and '123' (string) never collide
    expect(toHex(encode(123))).not.toBe(toHex(encode('123')))
    expect(toHex(encode('a', 'bc'))).not.toBe(toHex(encode('ab', 'c')))
    expect(toHex(encode('hi', 1, copyBytes(new Uint8Array([0xab, 0xcd]))))).toBe(
      '01000000026869030000000800000000000000010200000002abcd',
    )

    const id = keyId('scope', 'ed25519', copyBytes(new Uint8Array(32)))
    expect(id).toBe('ULE3eDhtjYBFh1QzsvgpfLydi4DhFWqTL-VvUzGass0')

    const aadWithoutLabel = keyAad({
      v: 1,
      scope: 's',
      id,
      type: 'ed25519',
      publicKey: copyBytes(new Uint8Array(32)),
      createdAt: 1700000000000,
    })
    const aadWithLabel = keyAad({
      v: 1,
      scope: 's',
      id,
      type: 'ed25519',
      publicKey: copyBytes(new Uint8Array(32)),
      createdAt: 1700000000000,
      label: 'L',
    })
    const expectedNoLabel =
      '010000000c7661756c742f76312f6b657903000000080000000000000001010000000173010000002b554c4533654468746a5942466831517a73766770664c796469344468465771544c2d5676557a47617373300100000007656432353531390200000020000000000000000000000000000000000000000000000000000000000000000003000000080000018bcfe56800'
    expect(toHex(aadWithoutLabel)).toBe(expectedNoLabel)
    expect(toHex(aadWithLabel)).toBe(`${expectedNoLabel}01000000056c6162656c01000000014c`)

    const protAad = protectionAad(
      1,
      { p256: copyBytes(new Uint8Array([1, 2])), mlKem768: copyBytes(new Uint8Array([3, 4])) },
      copyBytes(new Uint8Array([5, 6])),
      copyBytes(new Uint8Array([7, 8])),
    )
    expect(toHex(protAad)).toBe(
      '010000000f7661756c742f76312f6865616465720300000008000000000000000102000000020102020000000203040100000007706173736b65790200000002050602000000020708',
    )
  })

  it('classifies transient WebCrypto and IndexedDB infrastructure errors as unavailable and preserves programming errors', async () => {
    const name = uniqueDbName('error-classification')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const ed = await scope.generate('ed25519')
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
      await expect(scope.sign(ed, msg)).rejects.toMatchObject({
        code: 'unavailable',
        retryable: true,
      })
      // Retrying succeeds with the intact key
      expect((await scope.sign(ed, msg)).bytes).toHaveLength(64)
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
      await expect(vault.protect()).rejects.toMatchObject({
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
      await expect(scope.generate('ed25519')).rejects.toMatchObject({
        code: 'unsupported',
        retryable: false,
      })
      await expect(scope.sign(ed, msg)).rejects.toMatchObject({
        code: 'unsupported',
        retryable: false,
      })
      webauthn.install()
      try {
        await expect(vault.protect()).rejects.toMatchObject({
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

    vault.close()
  })

  it('catches attacker-sealed key substitution, corrupt unprotected ML-KEM seed, and invalid sealed secp256k1 scalar', async () => {
    const { seal } = await import('./seal.js')
    const name = uniqueDbName('substitute')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
    const victim = await scope.generate('secp256k1', { label: 'Victim' })
    const header = (await readRawHeader(name)) as {
      v: number
      wrappingPublicKey: { p256: Uint8Array<ArrayBuffer>; mlKem768: Uint8Array<ArrayBuffer> }
      protection: { wrappedMlKemSeed: Uint8Array }
    }
    const rawVictim = (await readRawKey(name, 'app', victim.id)) as {
      v: 1
      scope: string
      id: string
      type: 'secp256k1'
      publicKey: Uint8Array<ArrayBuffer>
      createdAt: number
      label: string
      sealed: unknown
    }

    // 1. Attacker seals a DIFFERENT valid scalar (0x00..01) to the vault's public wrapping key with matching AAD
    const attackerScalar = new Uint8Array(32)
    attackerScalar[31] = 1
    const aad = keyAad(rawVictim)
    const substitutedSealed = await seal(header.wrappingPublicKey, aad, ({ key, params }) =>
      crypto.subtle.encrypt(params, key, attackerScalar),
    )
    await putRawKey(name, { ...rawVictim, sealed: substitutedSealed })
    // Decryption succeeds, but post-sign verification catches that the key does not match publicKey!
    await expect(scope.sign(victim, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'corrupted',
    })

    // 2. Attacker seals an invalid scalar (all zeros) with matching AAD -> caught by isScalar() -> corrupted!
    const zeroScalar = new Uint8Array(32)
    const invalidScalarSealed = await seal(header.wrappingPublicKey, aad, ({ key, params }) =>
      crypto.subtle.encrypt(params, key, zeroScalar),
    )
    await putRawKey(name, { ...rawVictim, sealed: invalidScalarSealed })
    await expect(scope.sign(victim, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'corrupted',
    })

    // 3. Restore victim key, then corrupt unprotected header's wrappedMlKemSeed -> corrupted on sign!
    await putRawKey(name, rawVictim)
    const badHeader = structuredClone(header)
    badHeader.protection.wrappedMlKemSeed[0] =
      (badHeader.protection.wrappedMlKemSeed[0] ?? 0) ^ 0xff
    await putRawHeader(name, badHeader)
    await expect(scope.sign(victim, new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'corrupted',
    })

    vault.close()
  })

  it('retries transient WebKit OperationError during Ed25519 key generation', async () => {
    const name = uniqueDbName('webkit-ed25519-retry')
    const vault = await Vault.open({ name })
    const scope = vault.scope('app')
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
      const key = await scope.generate('ed25519')
      expect(edCalls).toBe(3)
      expect(key.publicKey).toHaveLength(32)
    } finally {
      Object.defineProperty(crypto.subtle, 'generateKey', {
        value: origGenerateKey,
        writable: true,
        configurable: true,
      })
      vault.close()
    }
  })
})
