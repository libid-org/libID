import { ed25519 } from './key-types/ed25519.js'
import { mlDsa65 } from './key-types/ml-dsa.js'
import { passkey } from './key-types/passkey.js'
import { secp256k1 } from './key-types/secp256k1.js'
import type { KeyType } from './types.js'

// Registry of supported key types. Adding a new key type is a local change here and in `key-types/`;
// the core vault logic never branches on key type names.
export const keyTypes = {
  ed25519,
  secp256k1,
  'ml-dsa-65': mlDsa65,
  passkey,
} as const

export type KeyTypeName = keyof typeof keyTypes

/** Key types that can adopt an existing external key on a fresh device via `Vault.add()`. */
export type AddableKeyTypeName = {
  [T in KeyTypeName]: (typeof keyTypes)[T]['canAdd'] extends true ? T : never
}[KeyTypeName]

/** Key types that can carry a few bytes of the app's own. */
export type AppDataKeyTypeName = {
  [T in KeyTypeName]: (typeof keyTypes)[T]['takesAppData'] extends true ? T : never
}[KeyTypeName]

/** Key-type-specific signature fields (excluding the `type` discriminant). */
export type SignatureOf<T extends KeyTypeName> = Awaited<ReturnType<(typeof keyTypes)[T]['sign']>>

/** Key-type-specific public metadata fields projected onto `KeyInfo`. */
export type InfoOf<T extends KeyTypeName> = ReturnType<(typeof keyTypes)[T]['info']>

/** Key-type-specific optional signing options (or `undefined` if none are accepted). */
export type SignOptionsOf<T extends KeyTypeName> = Parameters<(typeof keyTypes)[T]['sign']>[2]

/** Looks up a registered key type erased to the generic `KeyType` contract. */
export function keyType(name: KeyTypeName): KeyType<object, object, object, unknown> {
  return keyTypes[name] as unknown as KeyType<object, object, object, unknown>
}

/**
 * Valid key type identifier grammar (1–32 lowercase ASCII letters, digits, hyphens).
 * A stored type matching this grammar but unknown to this build fails with `incompatible`.
 */
export function isWellFormedKeyTypeName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value)
}

export function isKeyTypeName(value: unknown): value is KeyTypeName {
  return typeof value === 'string' && Object.hasOwn(keyTypes, value)
}
