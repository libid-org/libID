import { ed25519 as curve } from '@noble/curves/ed25519.js'
import type { Bytes } from '../bytes.js'
import { openSealed, type SealedSignature, sealedKeyType } from './sealed.js'

// WebKit sporadically rejects ~0.7% of Ed25519 generations with OperationError.
// Retrying up to 5 times reduces transient failure probability to ~2e-11.
const GENERATE_ATTEMPTS = 5
const PUBLIC_KEY_LENGTH = 32
// Strict RFC 8032 decoding (rejects non-canonical encodings and small-order points).
const VERIFY_OPTIONS = { zip215: false } as const

/**
 * Ed25519 (RFC 8032): key generation and signing run inside WebCrypto so private key
 * bytes never enter JS; verification uses @noble/curves strict RFC 8032 (avoiding WebKit crashes).
 */
export const ed25519 = sealedKeyType<SealedSignature>({
  isPublicKey,

  async generate() {
    const { publicKey, privateKey } = await generateKeyPair()
    return {
      publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', publicKey)),
      seal: ({ key, params }) => crypto.subtle.wrapKey('pkcs8', privateKey, key, params),
      erase: () => {},
    }
  },

  async sign(sealed, { key, params }, data) {
    const privateKey = await openSealed(() =>
      crypto.subtle.unwrapKey('pkcs8', sealed, key, params, 'Ed25519', false, ['sign']),
    )
    return { bytes: new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, data)) }
  },

  async reseal(sealed, from, to) {
    const privateKey = await openSealed(() =>
      crypto.subtle.unwrapKey('pkcs8', sealed, from.key, from.params, 'Ed25519', true, ['sign']),
    )
    return crypto.subtle.wrapKey('pkcs8', privateKey, to.key, to.params)
  },

  async verify(publicKey, { bytes }, data) {
    return curve.verify(bytes, data, publicKey, VERIFY_OPTIONS)
  },
})

function isPublicKey(bytes: Bytes): boolean {
  if (bytes.byteLength !== PUBLIC_KEY_LENGTH) return false
  try {
    return !curve.Point.fromBytes(bytes, VERIFY_OPTIONS.zip215).isSmallOrder()
  } catch {
    return false
  }
}

async function generateKeyPair(): Promise<CryptoKeyPair> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    } catch (error) {
      if (
        attempt === GENERATE_ATTEMPTS ||
        !(error instanceof DOMException && error.name === 'OperationError')
      ) {
        throw error
      }
    }
  }
}
