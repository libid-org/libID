import { type Bytes, isBytes, isString, isUint } from './bytes.js'
import { VaultError } from './errors.js'

// Strict parsers for untrusted data read from IndexedDB. Every parser checks
// exact types without coercion and names the offending field on failure.

export type Fields = Record<string, unknown>

export interface ExpectedCryptoKey {
  readonly type: KeyType
  readonly extractable: boolean
  readonly algorithm: {
    readonly name: string
    readonly namedCurve?: string
    readonly length?: number
  }
  readonly usages: readonly KeyUsage[]
}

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

export function readCryptoKey(
  value: unknown,
  name: string,
  expected: ExpectedCryptoKey,
): CryptoKey {
  if (typeof CryptoKey === 'undefined' || !(value instanceof CryptoKey)) {
    throw corrupted(name)
  }
  if (value.type !== expected.type || value.extractable !== expected.extractable) {
    throw corrupted(name)
  }
  const alg = value.algorithm as { name?: unknown; namedCurve?: unknown; length?: unknown }
  if (alg.name !== expected.algorithm.name) throw corrupted(name)
  if (
    expected.algorithm.namedCurve !== undefined &&
    alg.namedCurve !== expected.algorithm.namedCurve
  ) {
    throw corrupted(name)
  }
  if (expected.algorithm.length !== undefined && alg.length !== expected.algorithm.length) {
    throw corrupted(name)
  }
  if (
    value.usages.length !== expected.usages.length ||
    !expected.usages.every((usage) => value.usages.includes(usage))
  ) {
    throw corrupted(name)
  }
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
