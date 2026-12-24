/// @libid/vault — browser-native, post-quantum-resistant private-key vault over IndexedDB.

export { VaultError, type VaultErrorCode } from './errors.js'
export type { AddableKeyTypeName, KeyTypeName } from './key-types.js'
export type { MlDsaSignOptions } from './key-types/ml-dsa.js'
export type { PasskeySignature } from './key-types/passkey.js'
export type { Secp256k1Signature, Secp256k1SignOptions } from './key-types/secp256k1.js'
export type { SealedSignature } from './key-types/sealed.js'
export type { GenerateOptions, KeyInfo, Scope, Signature, SignOptions } from './scope.js'
export { type OpenOptions, type ProtectionSupport, Vault, type VaultState } from './vault.js'
