import type { Bytes } from './bytes.js'
import type { FORMAT_VERSION } from './db.js'
import type { UnlockProtection } from './protection.js'
import type { Fields } from './readers.js'
import type {
  SealBatchContext,
  UnsealBatchContext,
  WrappingPrivateKeyLease,
  WrappingPublicKey,
} from './seal.js'

/** Unprotected header payload: both private halves protected by non-extractable browser CryptoKeys. */
export interface UnprotectedHeaderProtection {
  readonly kind: 'none'
  /** Non-extractable WebCrypto ECDH P-256 private key (`usages: ['deriveKey']`). */
  readonly p256PrivateKey: CryptoKey
  /** Non-extractable WebCrypto AES-256-GCM key (`usages: ['encrypt', 'decrypt']`). */
  readonly mlKemWrapKey: CryptoKey
  /** Fresh 96-bit AES-GCM IV for `wrappedMlKemSeed`. */
  readonly mlKemIv: Bytes
  /** 64-byte FIPS 203 ML-KEM-768 seed encrypted under `mlKemWrapKey`. */
  readonly wrappedMlKemSeed: Bytes
}

/** The single `meta/header` record: the per-vault hybrid wrapping key pair and its protection. */
export interface HeaderRecord {
  readonly v: typeof FORMAT_VERSION
  readonly wrappingPublicKey: WrappingPublicKey
  readonly protection: UnprotectedHeaderProtection | UnlockProtection
}

/** Common fields present on every key record regardless of key type. */
export interface KeyFields<T extends string = string> {
  readonly v: typeof FORMAT_VERSION
  readonly scope: string
  readonly id: string
  readonly type: T
  readonly publicKey: Bytes
  /** Milliseconds since the Unix epoch (within valid JS Date range). */
  readonly createdAt: number
  /** Optional caller label set at generation time; immutable thereafter. */
  readonly label?: string
}

/** Stored key record in the `keys` object store, combining common fields with its key type's own fields. */
export type KeyRecord<T extends string = string> = KeyFields<T> & Readonly<Fields>

/** Request passed to `KeyType.generate`. */
export interface NewKeyRequest {
  readonly scope: string
  readonly label?: string
}

/** Freshly generated key material ready to be serialized into its stored record part. */
export interface NewKey<Part extends object = object> {
  readonly publicKey: Bytes
  /** Canonical identity bytes hashed with `(scope, type)` to derive the deterministic key id. */
  readonly identity: Bytes
  /** Produces the key type's own stored fields for `fields` under `header`. */
  part(fields: KeyFields, header: HeaderRecord): Promise<Part>
  /** Best-effort zeroing of secret buffers held by this key once stored or abandoned. */
  erase(): void
}

/** Existing external key presented by the user during `Scope.add`. */
export interface PresentedKey<Part extends object = object> {
  readonly identity: Bytes
  /** Verifies that an already-stored record matches the presented credential (e.g. its live assertion). */
  verifyStored?(record: KeyFields & Part): boolean
  /** Completes public-key recovery when the scope does not already store this key. */
  complete(): Promise<NewKey<Part>>
}

/** Stored key record paired with the header read in the same transaction and an accessor for unsealing. */
export interface StoredKey<Part extends object = object> {
  readonly record: KeyFields & Part
  readonly header: HeaderRecord
  /** Acquires a short-lived lease over the wrapping private material. Caller must call `release()`. */
  wrappingPrivateKey(): Promise<WrappingPrivateKeyLease>
}

/** Optional pre-expanded sealing/unsealing state shared across all records during `protect()`. */
export interface ResealBatch {
  readonly unseal?: UnsealBatchContext
  readonly seal?: SealBatchContext
}

/**
 * Extension contract for pluggable key types.
 * Core vault logic interacts only with this interface and never branches on key type names.
 */
export type KeyType<
  Part extends object = object,
  Sig extends object = object,
  Info extends object = Record<never, never>,
  SignOpts = undefined,
> = KeyTypeBase<Part, Sig, Info, SignOpts> &
  (
    | { readonly canAdd: false }
    | {
        readonly canAdd: true
        /** Starts a prompt before any await to discover an existing external key in `scope`. */
        add(scope: string): Promise<PresentedKey<Part>>
      }
  )

export interface KeyTypeBase<
  Part extends object,
  Sig extends object,
  Info extends object,
  SignOpts,
> {
  /** Whether generate/sign require an interactive user prompt (started synchronously before any await). */
  readonly prompts: boolean
  /** Names of stored record fields owned by this key type beyond `KeyFields`. */
  readonly fields: readonly string[]
  /** Parses and validates this key type's stored record fields; throws `corrupted` on any defect. */
  parse(record: Fields): Part
  /** Validates a public key byte encoding on every read without needing any secret. */
  isPublicKey(bytes: Bytes): boolean
  /** Extracts the canonical identity bytes used to verify the stored key's deterministic `id`. */
  identity(record: KeyFields & Part): Bytes
  /**
   * Optional synchronous extraction of identity bytes from a caller's `KeyInfo` reference
   * before `sign()` starts any WebAuthn prompt, rejecting mismatched references upfront.
   */
  identityFromRef?(fields: Fields): Bytes
  /** Projects public metadata beyond common fields onto `KeyInfo`. */
  info(part: Part): Info
  /** Validates key-type-specific sign options synchronously before storage I/O or prompts. */
  parseSignOptions?(options: unknown, data: Bytes): SignOpts
  /** Generates a fresh key (not yet stored). */
  generate(request: NewKeyRequest): Promise<NewKey<Part>>
  /** Signs `data` and verifies the signature under the stored public key before returning. */
  sign(
    key: Fields,
    data: Bytes,
    load: () => Promise<StoredKey<Part>>,
    options: SignOpts,
  ): Promise<Sig>
  /** Re-seals the key record to a new `wrappingPublicKey` during `protect()`; returns `undefined` if unsealed. */
  reseal(
    stored: StoredKey<Part>,
    wrappingPublicKey: WrappingPublicKey,
    batch?: ResealBatch,
  ): Promise<Part | undefined>
}
