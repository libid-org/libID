import { type Bytes, isBytes, isString, isUint } from './bytes.js'
import { VaultError } from './errors.js'

// Strict parsers for untrusted data read from IndexedDB. Every parser checks
// exact types without coercion and names the offending field on failure.

export type Fields = Record<string, unknown>

export function readObject(value: unknown, name: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw corrupted(name)
  }
  return value as Fields
}

export function readString(value: unknown, name: string): string {
  if (!isString(value)) throw corrupted(name)
  return value
}

export function readBytes(value: unknown, name: string, length?: number): Bytes {
  if (!isBytes(value)) throw corrupted(name)
  if (length !== undefined && value.byteLength !== length) throw corrupted(name)
  return value
}

export function readMinBytes(value: unknown, name: string, minLength: number): Bytes {
  if (!isBytes(value) || value.byteLength < minLength) throw corrupted(name)
  return value
}

export function readUint(value: unknown, name: string): number {
  if (!isUint(value)) throw corrupted(name)
  return value
}

/** Rejects any unknown field so tampered or foreign records fail closed. */
export function assertOnlyFields(object: Fields, name: string, allowed: readonly string[]): void {
  for (const field of Object.keys(object)) {
    if (!allowed.includes(field)) throw corrupted(`${name}: unexpected field ${field}`)
  }
}

export function corrupted(what: string, cause?: unknown): VaultError {
  return new VaultError('corrupted', `Corrupted storage: ${what}`, { cause })
}
