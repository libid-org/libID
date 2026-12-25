import { type Bytes, copyBytes, encodeUtf8, isUint8Array } from './bytes.js'

/** A way to unlock a vault: what `protect()` sets up and `unlock()` asks for. */
export type UnlockMethod =
  | {
      /** A passkey with PRF support. The browser prompts for it. */
      readonly type: 'passkey'
      /**
       * Create it on a phone or a security key instead of on this device. Only matters when a
       * passkey is created. Default: `false`.
       */
      readonly external?: boolean
    }
  | {
      readonly type: 'password'
      /**
       * Anything that is not empty. How strong it has to be is for the app to decide: who copies
       * the browser profile can try passwords without limit. A string is normalized to Unicode NFC,
       * so that it does not depend on the keyboard.
       */
      readonly password: string | Uint8Array
    }

/** A validated `UnlockMethod`. Whoever parsed it wipes `password`. */
export type UnlockRequest =
  | { readonly type: 'passkey'; readonly external: boolean }
  | { readonly type: 'password'; readonly password: Bytes }

export function readUnlockMethod(value: unknown): UnlockRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('An unlock method must be an object')
  }
  const { type, ...options } = value as Record<string, unknown>
  if (type !== 'passkey' && type !== 'password') {
    throw new TypeError(`Unknown unlock method: ${String(type)}`)
  }
  const allowed = type === 'passkey' ? 'external' : 'password'
  for (const key of Object.keys(options)) {
    if (key !== allowed) throw new TypeError(`Unknown option of a ${type}: ${key}`)
  }
  if (type === 'passkey') {
    const { external = false } = options
    if (typeof external !== 'boolean') throw new TypeError('external must be a boolean')
    return { type, external }
  }
  const { password } = options
  let bytes: Bytes
  if (typeof password === 'string') bytes = encodeUtf8(password.normalize('NFC'))
  else if (isUint8Array(password)) bytes = copyBytes(password)
  else throw new TypeError('password must be a string or a Uint8Array')
  if (bytes.byteLength === 0) throw new TypeError('password must not be empty')
  return { type, password: bytes }
}
