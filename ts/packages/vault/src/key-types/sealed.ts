import { type Bytes, encode } from '../bytes.js'
import { VaultError } from '../errors.js'
import { isP256Spki } from '../p256-spki.js'
import { assertOnlyFields, corrupted, readBytes, readMinBytes, readObject } from '../readers.js'
import {
  AES_GCM_TAG_LENGTH,
  type Cipher,
  IV_LENGTH,
  ML_KEM_CIPHERTEXT_LENGTH,
  type Sealed,
  seal,
  unseal,
} from '../seal.js'
import type { HeaderRecord, KeyFields, KeyType, ResealBatch, StoredKey } from '../types.js'

// Storage format v1 AAD domain separator and optional label tag for sealed key records.
const DOMAIN_KEY_AAD = 'vault/v1/key'
const AAD_LABEL_TAG = 'label'

/** Default signature shape returned by sealed key types whose output is raw signature bytes. */
export interface SealedSignature {
  readonly bytes: Uint8Array<ArrayBuffer>
}

/** What a key type whose private material Vault generates and seals at rest implements. */
export interface SealedScheme<Sig extends object = SealedSignature, SignOpts = undefined> {
  isPublicKey(bytes: Bytes): boolean
  parseSignOptions?(options: unknown, data: Bytes): SignOpts
  generate(): Promise<GeneratedKey>
  sign(sealed: Bytes, cipher: Cipher, data: Bytes, options: SignOpts): Promise<Sig>
  reseal(sealed: Bytes, from: Cipher, to: Cipher): Promise<ArrayBuffer>
  verify(publicKey: Bytes, signature: Sig, data: Bytes, options: SignOpts): Promise<boolean>
}

export interface GeneratedKey {
  readonly publicKey: Bytes
  /** Encrypts or wraps the private half using the hybrid-derived AES-256-GCM cipher. */
  seal(cipher: Cipher): Promise<ArrayBuffer>
  /** Best-effort zeroing of any secret buffers held in JS memory. */
  erase(): void
}

export interface SealedPart {
  readonly sealed: Sealed
}

export type SealedKeyType<Sig extends object = SealedSignature, SignOpts = undefined> = KeyType<
  SealedPart,
  Sig,
  Record<never, never>,
  SignOpts
> & {
  readonly canAdd: false
  readonly prompts: false
}

/**
 * Runs a WebCrypto decrypt/unwrap operation on stored sealed key material.
 * Maps AES-GCM authentication and PKCS#8 decode failures (`OperationError` / `DataError`) to
 * `corrupted`, while preserving other infrastructure errors for retryable `unavailable` handling.
 */
export async function openSealed<T>(decrypt: () => Promise<T>): Promise<T> {
  try {
    return await decrypt()
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    if (
      cause instanceof DOMException &&
      (cause.name === 'OperationError' || cause.name === 'DataError')
    ) {
      throw corrupted('sealed key material does not decrypt', cause)
    }
    throw new VaultError('unavailable', 'WebCrypto failed while unsealing key material', { cause })
  }
}

/** Wraps a `SealedScheme` into a full pluggable `KeyType` with hybrid PQ sealing, AAD, and post-sign verification. */
export function sealedKeyType<Sig extends object = SealedSignature, SignOpts = undefined>(
  scheme: SealedScheme<Sig, SignOpts>,
): SealedKeyType<Sig, SignOpts> {
  return {
    canAdd: false,
    prompts: false,
    fields: ['sealed'],
    parse: (record) => ({ sealed: parseSealed(record.sealed) }),
    isPublicKey: (bytes) => scheme.isPublicKey(bytes),
    identity: (record) => record.publicKey,
    info: () => ({}),
    parseSignOptions: (options, data) => {
      if (scheme.parseSignOptions) return scheme.parseSignOptions(options, data)
      if (options !== undefined) {
        throw new TypeError('This key type does not accept sign options')
      }
      return undefined as SignOpts
    },

    async generate() {
      const generated = await scheme.generate()
      return {
        publicKey: generated.publicKey,
        identity: generated.publicKey,
        part: async (fields, header) => ({ sealed: await sealFields(header, fields, generated) }),
        erase: () => generated.erase(),
      }
    },

    async sign(_key, data, load, options) {
      const stored = await load()
      const { record } = stored
      const signature = await signWithStoredKey(scheme, stored, data, options)
      // Anyone holding the vault's public wrapping key can seal an arbitrary private key;
      // post-sign verification against the stored public key catches key substitution.
      let valid: boolean
      try {
        valid = await scheme.verify(record.publicKey, signature, data, options)
      } catch (cause) {
        if (cause instanceof VaultError) throw cause
        throw new VaultError('unavailable', 'Failed to verify signature', { cause })
      }
      if (!valid) throw corrupted(`key ${record.id} does not match its public key`)
      return signature
    },

    async reseal(stored, wrappingPublicKey, batch?: ResealBatch) {
      const { record, header } = stored
      const aad = keyAad(record)
      if (batch?.unseal !== undefined) {
        try {
          const from = await unseal(
            { p256PrivateKey: batch.unseal.p256PrivateKey, mlKemSeed: new Uint8Array(0) },
            header.wrappingPublicKey,
            record.sealed,
            aad,
            batch.unseal,
          )
          const sealed = await seal(
            wrappingPublicKey,
            aad,
            (to) => scheme.reseal(record.sealed.ciphertext, from, to),
            batch.seal,
          )
          return { sealed }
        } catch (cause) {
          if (cause instanceof VaultError) throw cause
          throw new VaultError(
            'unavailable',
            `WebCrypto failed while re-sealing key ${record.id}`,
            {
              cause,
            },
          )
        }
      }

      const lease = await stored.wrappingPrivateKey()
      try {
        const from = await unseal(lease, header.wrappingPublicKey, record.sealed, aad)
        const sealed = await seal(
          wrappingPublicKey,
          aad,
          (to) => scheme.reseal(record.sealed.ciphertext, from, to),
          batch?.seal,
        )
        return { sealed }
      } catch (cause) {
        if (cause instanceof VaultError) throw cause
        throw new VaultError('unavailable', `WebCrypto failed while re-sealing key ${record.id}`, {
          cause,
        })
      } finally {
        lease.release()
      }
    },
  }
}

/**
 * AES-256-GCM associated data over every non-ciphertext field of a sealed key record.
 * Any edit to scope, id, type, publicKey, createdAt, or label causes decryption to fail closed.
 */
export function keyAad(fields: KeyFields): Bytes {
  const { v, scope, id, type, publicKey, createdAt, label } = fields
  const labelParts = label === undefined ? [] : [AAD_LABEL_TAG, label]
  return encode(DOMAIN_KEY_AAD, v, scope, id, type, publicKey, createdAt, ...labelParts)
}

function parseSealed(value: unknown): Sealed {
  const sealed = readObject(value, 'key.sealed')
  assertOnlyFields(sealed, 'key.sealed', [
    'ephemeralPublicKey',
    'kemCiphertext',
    'iv',
    'ciphertext',
  ])
  const ephemeralPublicKey = readBytes(sealed.ephemeralPublicKey, 'key.sealed.ephemeralPublicKey')
  if (!isP256Spki(ephemeralPublicKey)) {
    throw corrupted('key.sealed.ephemeralPublicKey')
  }
  return {
    ephemeralPublicKey,
    kemCiphertext: readBytes(
      sealed.kemCiphertext,
      'key.sealed.kemCiphertext',
      ML_KEM_CIPHERTEXT_LENGTH,
    ),
    iv: readBytes(sealed.iv, 'key.sealed.iv', IV_LENGTH),
    ciphertext: readMinBytes(sealed.ciphertext, 'key.sealed.ciphertext', AES_GCM_TAG_LENGTH),
  }
}

async function sealFields(
  header: HeaderRecord,
  fields: KeyFields,
  generated: GeneratedKey,
): Promise<Sealed> {
  try {
    return await seal(header.wrappingPublicKey, keyAad(fields), (cipher) => generated.seal(cipher))
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    if (cause instanceof DOMException && cause.name === 'DataError') {
      throw corrupted('wrapping public key', cause)
    }
    throw new VaultError('unavailable', 'WebCrypto failed to seal key material', { cause })
  }
}

async function signWithStoredKey<Sig extends object, SignOpts>(
  scheme: SealedScheme<Sig, SignOpts>,
  stored: StoredKey<SealedPart>,
  data: Bytes,
  options: SignOpts,
): Promise<Sig> {
  const { record, header } = stored
  const lease = await stored.wrappingPrivateKey()
  try {
    const cipher = await unseal(lease, header.wrappingPublicKey, record.sealed, keyAad(record))
    return await scheme.sign(record.sealed.ciphertext, cipher, data, options)
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    throw new VaultError('unavailable', `Failed to sign with key ${record.id}`, { cause })
  } finally {
    lease.release()
  }
}
