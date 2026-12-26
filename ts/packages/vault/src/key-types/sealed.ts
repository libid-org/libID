import { type Bytes, encode } from '../bytes.js'
import { webCryptoError } from '../errors.js'
import { isP256Spki } from '../p256-spki.js'
import { assertOnlyFields, corrupted, readBytes, readMinBytes, readObject } from '../readers.js'
import {
  AES_GCM_TAG_LENGTH,
  type Cipher,
  type Encapsulation,
  IV_LENGTH,
  ML_KEM_CIPHERTEXT_LENGTH,
  openSealed,
  type Sealed,
} from '../seal.js'
import type { KeyFields, KeyType } from '../types.js'

export { openSealed }

// Storage format v1 AAD domain separator and optional label tag for sealed key records.
const DOMAIN_KEY_AAD = 'vault/v1/key'
const AAD_LABEL_TAG = 'label'

/** Default signature shape returned by sealed key types whose output is raw signature bytes. */
export interface SealedSignature {
  readonly bytes: Uint8Array<ArrayBuffer>
}

/** What a key type whose private material Vault generates and seals at rest implements. */
export interface SealedScheme<Sig extends object = SealedSignature, SignOpts = undefined> {
  /** Exact ciphertext length (plaintext + 16B AES-GCM tag) when fixed-size; omit for variable-length PKCS#8. */
  readonly ciphertextLength?: number
  isPublicKey(bytes: Bytes): boolean
  parseSignOptions?(options: unknown, data: Bytes): SignOpts
  generate(): Promise<GeneratedKey>
  sign(sealed: Bytes, cipher: Cipher, data: Bytes, options: SignOpts): Promise<Sig>
  reseal(sealed: Bytes, from: Cipher, to: Cipher): Promise<ArrayBuffer>
  verify(publicKey: Bytes, signature: Sig, data: Bytes, options: SignOpts): Promise<boolean>
}

export interface GeneratedKey {
  readonly publicKey: Bytes
  /** Encrypts or wraps the private half. */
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
  readonly takesAppData: false
}

/** Wraps a `SealedScheme` into a full pluggable `KeyType` with sealing, AAD, and post-sign verification. */
export function sealedKeyType<Sig extends object = SealedSignature, SignOpts = undefined>(
  scheme: SealedScheme<Sig, SignOpts>,
): SealedKeyType<Sig, SignOpts> {
  return {
    canAdd: false,
    takesAppData: false,
    fields: ['sealed'],
    parse: (record) => ({ sealed: parseSealed(record.sealed, scheme.ciphertextLength) }),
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
        part: async (fields, seal) => {
          try {
            return { sealed: await seal(keyAad(fields), (cipher) => generated.seal(cipher)) }
          } catch (cause) {
            throw webCryptoError('WebCrypto failed to seal key material', cause)
          }
        },
        erase: () => generated.erase(),
      }
    },

    async sign(data, load, options) {
      const { record, open } = await load()
      const cipher = await open(record.sealed, keyAad(record))
      let signature: Sig
      try {
        signature = await scheme.sign(record.sealed.ciphertext, cipher, data, options)
      } catch (cause) {
        throw webCryptoError(`Failed to sign with key ${record.id}`, cause)
      }
      // Anyone holding the vault's public wrapping key can seal an arbitrary private key;
      // post-sign verification against the stored public key catches key substitution.
      let valid: boolean
      try {
        valid = await scheme.verify(record.publicKey, signature, data, options)
      } catch (cause) {
        throw webCryptoError('Failed to verify signature', cause)
      }
      if (!valid) throw corrupted(`key ${record.id} does not match its public key`)
      return signature
    },

    async reseal({ record, open }, seal) {
      const aad = keyAad(record)
      try {
        const from = await open(record.sealed, aad)
        const { ciphertext } = record.sealed
        return { sealed: await seal(aad, (to) => scheme.reseal(ciphertext, from, to)) }
      } catch (cause) {
        throw webCryptoError(`WebCrypto failed while re-sealing key ${record.id}`, cause)
      }
    },
  }
}

/**
 * AES-256-GCM associated data over every non-ciphertext field of a sealed key record.
 * `id` stands for the vault's name, which it is a hash of.
 * Any edit to id, type, publicKey, createdAt, or label causes decryption to fail closed.
 */
export function keyAad(fields: KeyFields): Bytes {
  const { v, id, type, publicKey, createdAt, label } = fields
  const labelParts = label === undefined ? [] : [AAD_LABEL_TAG, label]
  return encode(DOMAIN_KEY_AAD, v, id, type, publicKey, createdAt, ...labelParts)
}

function parseSealed(value: unknown, ciphertextLength?: number): Sealed {
  const sealed = readObject(value, 'key.sealed')
  assertOnlyFields(sealed, 'key.sealed', ['kem', 'iv', 'ciphertext'])
  return {
    ...(Object.hasOwn(sealed, 'kem') && { kem: parseEncapsulation(sealed.kem) }),
    iv: readBytes(sealed.iv, 'key.sealed.iv', IV_LENGTH),
    ciphertext:
      ciphertextLength !== undefined
        ? readBytes(sealed.ciphertext, 'key.sealed.ciphertext', ciphertextLength)
        : readMinBytes(sealed.ciphertext, 'key.sealed.ciphertext', AES_GCM_TAG_LENGTH + 1),
  }
}

function parseEncapsulation(value: unknown): Encapsulation {
  const kem = readObject(value, 'key.sealed.kem')
  assertOnlyFields(kem, 'key.sealed.kem', ['ephemeralPublicKey', 'kemCiphertext'])
  const ephemeralPublicKey = readBytes(kem.ephemeralPublicKey, 'key.sealed.kem.ephemeralPublicKey')
  if (!isP256Spki(ephemeralPublicKey)) throw corrupted('key.sealed.kem.ephemeralPublicKey')
  return {
    ephemeralPublicKey,
    kemCiphertext: readBytes(
      kem.kemCiphertext,
      'key.sealed.kem.kemCiphertext',
      ML_KEM_CIPHERTEXT_LENGTH,
    ),
  }
}
