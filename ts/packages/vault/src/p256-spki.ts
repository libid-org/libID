import { p256 } from '@noble/curves/nist.js'
import { type Bytes, concatBytes, equalBytes, fromHex } from './bytes.js'

// RFC 5480 SubjectPublicKeyInfo prefix for an uncompressed P-256 public key:
// SEQUENCE { AlgorithmIdentifier(id-ecPublicKey, prime256v1), BIT STRING (65 bytes) }
export const P256_SPKI_PREFIX = fromHex('3059301306072a8648ce3d020106082a8648ce3d030107034200')
export const P256_SPKI_LENGTH = P256_SPKI_PREFIX.byteLength + 65

export const P256_ECDH: EcKeyImportParams = { name: 'ECDH', namedCurve: 'P-256' }

/** Checks that `bytes` is a canonical SPKI-encoded, uncompressed, on-curve P-256 public key. */
export function isP256Spki(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== P256_SPKI_LENGTH) return false
  if (!equalBytes(bytes.subarray(0, P256_SPKI_PREFIX.byteLength), P256_SPKI_PREFIX)) return false
  return p256.utils.isValidPublicKey(bytes.subarray(P256_SPKI_PREFIX.byteLength), false)
}

/** Wraps a 65-byte uncompressed SEC1 P-256 point in its canonical SPKI envelope. */
export function p256PointToSpki(uncompressedPoint: Uint8Array): Bytes {
  return concatBytes(P256_SPKI_PREFIX, uncompressedPoint)
}

/**
 * Imports a P-256 SPKI public key into WebCrypto for ECDH.
 * Validates the point with @noble/curves first (WebKit accepts off-curve points in raw format)
 * and confirms the imported key's curve (Firefox may silently import a different curve).
 */
export async function importP256EcdhPublicKey(spki: Bytes): Promise<CryptoKey> {
  if (!isP256Spki(spki)) {
    throw new DOMException('Not a valid P-256 SPKI public key', 'DataError')
  }
  const key = await crypto.subtle.importKey('spki', spki, P256_ECDH, false, [])
  if (!('namedCurve' in key.algorithm) || key.algorithm.namedCurve !== P256_ECDH.namedCurve) {
    throw new DOMException('Not a P-256 public key', 'DataError')
  }
  return key
}
