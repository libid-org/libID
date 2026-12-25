/// @libid/vault — browser-native, post-quantum-resistant private-key vault over IndexedDB.

export { VaultError, type VaultErrorCode } from './errors.js'
export type { MlDsaSignOptions } from './key-types/ml-dsa.js'
export type { PasskeySignature, PasskeySignOptions } from './key-types/passkey.js'
export type { SealedSignature } from './key-types/sealed.js'
export type { Secp256k1Signature, Secp256k1SignOptions } from './key-types/secp256k1.js'
export type { AddableKeyTypeName, KeyTypeName } from './key-types.js'
export type {
  AddOptions,
  GenerateOptions,
  KeyInfo,
  KeyList,
  Scope,
  Signature,
  SignOptions,
  UnreadableKey,
} from './scope.js'
export type { UnlockMethod, UnlockPasskeyKey } from './unlock-method.js'
export { type OpenOptions, type UnlockMethodInfo, Vault, type VaultState } from './vault.js'
