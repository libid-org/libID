import type { Bytes } from './bytes.js'
import type { Lock } from './lock.js'
import type { Fields } from './readers.js'
import type { Open, Seal, WrappingPublicKey } from './seal.js'
import type { HEADER_VERSION, KEY_VERSION, UNLOCK_METHOD_VERSION } from './versions.js'
import type { PrfExtensionInput } from './webauthn.js'

/** Header of an unprotected lock: one non-extractable browser key seals every key record. */
export interface UnprotectedHeader {
  readonly v: typeof HEADER_VERSION
  readonly kind: 'none'
  /** Random id telling two unprotected headers apart, since `CryptoKey`s cannot be compared. */
  readonly id: Bytes
  /** Non-extractable WebCrypto AES-256-GCM key. */
  readonly key: CryptoKey
}

/** Both hybrid private halves, each encrypted under its own AES-256-GCM key of one unlock method. */
export interface WrappedPrivateKey {
  readonly p256Iv: Bytes
  /** PKCS#8 P-256 private key wrapped with AES-256-GCM under KEK_p256. */
  readonly wrappedP256PrivateKey: Bytes
  readonly mlKemIv: Bytes
  /** 64-byte ML-KEM-768 seed encrypted with AES-256-GCM under KEK_mlkem. */
  readonly wrappedMlKemSeed: Bytes
}

/** What identifies an unlock passkey, and what its PRF output is stretched with. */
export interface PasskeyIdentity {
  readonly v: typeof UNLOCK_METHOD_VERSION
  readonly type: 'passkey'
  /** Random, so it also tells the methods of a lock apart. */
  readonly salt: Bytes
  readonly credentialId: Bytes
  /** Relying party ID the passkey belongs to. */
  readonly rpId: string
  /**
   * The public key, or the two that the signature it was set up with leaves possible, so that the
   * next signature says enough to add the passkey as a key. Empty if the browser gave none.
   */
  readonly publicKeys: readonly Bytes[]
}

/** How an unlock password is turned into a secret. */
export interface PasswordIdentity {
  readonly v: typeof UNLOCK_METHOD_VERSION
  readonly type: 'password'
  readonly salt: Bytes
  /** Argon2id memory in KiB. */
  readonly memory: number
  /** Argon2id passes over that memory. */
  readonly passes: number
  /**
   * Non-extractable HMAC-SHA-256 key the password only works together with, so that a script which
   * copies the database out of the browser cannot guess the password elsewhere.
   */
  readonly key: CryptoKey
}

export type UnlockIdentity = PasskeyIdentity | PasswordIdentity

/** One way to unlock a protected lock. A lock has at most one password. */
export type StoredUnlockMethod = UnlockIdentity & WrappedPrivateKey

/** Header of a protected lock: one hybrid key pair, whose private half every unlock method opens. */
export interface ProtectedHeader {
  readonly v: typeof HEADER_VERSION
  readonly kind: 'protected'
  /**
   * Random. Passkeys derive their secret for this lock from it, so that one passkey opens each lock
   * with another secret.
   */
  readonly id: Bytes
  readonly wrappingPublicKey: WrappingPublicKey
  readonly methods: readonly StoredUnlockMethod[]
}

/** The single `meta/header` record. */
export type HeaderRecord = UnprotectedHeader | ProtectedHeader

/** Common fields present on every key record regardless of key type. */
export interface KeyFields<T extends string = string> {
  readonly v: typeof KEY_VERSION
  readonly vault: string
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

/** What a key type needs to prompt the user. */
export interface PromptContext {
  /** Relying party ID for passkeys that are created or picked. */
  readonly rpId: string
  /** Aborted by `Lock.close()`; cancels an open prompt. */
  readonly signal: AbortSignal
}

/** What is known of a passkey since it was set up to unlock, or last did. */
export interface SeenPasskey {
  readonly credentialId: Bytes
  readonly rpId: string
  /** An authenticator may leave it out. */
  readonly userHandle?: Bytes | undefined
  /** The public key, or the few that its signatures leave possible. */
  publicKeys(): readonly Bytes[]
}

/** What a key type needs to add a key that exists already. */
export interface AddContext extends PromptContext {
  /** A passkey of the lock, which takes one prompt less to add. */
  readonly seen: SeenPasskey | undefined
  /** Whether to add that one, without a prompt if enough is known of it. */
  readonly addSeen: boolean
  /** Has the lock keep what a prompt told of `seen`, so that the next call need not ask again. */
  learn(passkey: SeenPasskey): void
}

/** Has a prompt for a signature unlock the lock as well. */
export interface AlsoUnlock {
  /** To ask the passkey for. */
  readonly extension: PrfExtensionInput
  /** Unlocks with what `passkey` returned for that, once its signature is known to be good. */
  unlock(result: unknown, passkey: SeenPasskey): Promise<void>
}

/** What a key type needs to sign. */
export interface SignContext extends PromptContext {
  /**
   * Runs `ask`, which prompts for the passkey `credentialId`, and has it unlock `lock` too, unless
   * that is unlocked. Starts it before any await if `lock` is known to have the passkey.
   */
  unlockWith<T>(
    lock: Lock,
    credentialId: Bytes,
    ask: (signal: AbortSignal, also?: AlsoUnlock) => Promise<T>,
  ): Promise<T>
}

/** Request passed to `KeyType.generate`. */
export interface NewKeyRequest extends PromptContext {
  readonly vault: string
  readonly label?: string
  /** Only for a key type with `takesAppData`. */
  readonly appData?: Bytes
}

/** Freshly generated key material ready to be serialized into its stored record part. */
export interface NewKey<Part extends object = object> {
  readonly publicKey: Bytes
  /** Canonical identity bytes hashed with `(vault, type)` to derive the deterministic key id. */
  readonly identity: Bytes
  /** Produces the key type's own stored fields for `fields`, sealing private material with `seal`. */
  part(fields: KeyFields, seal: Seal): Promise<Part>
  /** Best-effort zeroing of secret buffers held by this key once stored or abandoned. */
  erase(): void
}

/** What a caller's `KeyInfo` says about an external key, before it is compared with the stored one. */
export interface KeyRef {
  readonly identity: Bytes
  readonly rpId: string
}

/** Existing external key presented by the user during `Vault.add`. */
export interface PresentedKey<Part extends object = object> {
  readonly identity: Bytes
  /** Verifies that an already-stored record matches the presented credential (e.g. its live assertion). */
  verifyStored(record: KeyFields & Part): boolean
  /** Completes public-key recovery when the vault does not already store this key. */
  complete(): Promise<NewKey<Part>>
}

/** Stored key record paired with the way to open what is sealed inside it. */
export interface StoredKey<Part extends object = object> {
  readonly record: KeyFields & Part
  /** Derives the cipher opening the record; throws `locked` until the lock is unlocked. */
  readonly open: Open
}

/**
 * Extension contract for pluggable key types.
 * Core logic interacts only with this interface and never branches on key type names.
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
        /** Starts a prompt before any await to discover an existing external key in `vault`. */
        add(vault: string, context: AddContext): Promise<PresentedKey<Part>>
      }
  )

export interface KeyTypeBase<
  Part extends object,
  Sig extends object,
  Info extends object,
  SignOpts,
> {
  /** Whether a key can carry a few bytes of the app's own, given to `generate()`. */
  readonly takesAppData: boolean
  /** Names of stored record fields owned by this key type beyond `KeyFields`. */
  readonly fields: readonly string[]
  /** Parses and validates this key type's stored record fields; throws `corrupted` on any defect. */
  parse(record: Fields): Part
  /** Validates a public key byte encoding on every read without needing any secret. */
  isPublicKey(bytes: Bytes): boolean
  /** Extracts the canonical identity bytes used to verify the stored key's deterministic `id`. */
  identity(record: KeyFields & Part): Bytes
  /**
   * For a key type that prompts: reads what `sign()` needs for that from the caller's `KeyInfo`, as
   * reading storage first would lose the user gesture.
   */
  readRef?(fields: Fields): KeyRef
  /** Projects public metadata beyond common fields onto `KeyInfo`. */
  info(part: Part): Info
  /** Validates key-type-specific sign options synchronously before storage I/O or prompts. */
  parseSignOptions(options: unknown, data: Bytes): SignOpts
  /** Generates a fresh key (not yet stored). */
  generate(request: NewKeyRequest): Promise<NewKey<Part>>
  /** Signs `data` and verifies the signature under the stored public key before returning. */
  sign(
    data: Bytes,
    load: () => Promise<StoredKey<Part>>,
    options: SignOpts,
    context: SignContext,
    ref: KeyRef | undefined,
  ): Promise<Sig>
  /** Re-seals the stored key during `protect()`; returns `undefined` when nothing in it is sealed. */
  reseal(stored: StoredKey<Part>, seal: Seal): Promise<Part | undefined>
}
