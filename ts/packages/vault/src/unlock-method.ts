import { type Bytes, copyBytes, encodeUtf8, isUint8Array } from './bytes.js'
import { isScopeName } from './records.js'
import { type AddOptions, type GenerateOptions, readKeyOptions } from './scope.js'

/** Which scope an unlock passkey is a signing key in. */
export type UnlockPasskeyKey = { readonly scope: string } & (
  | (GenerateOptions<'passkey'> & { readonly existing?: false })
  | (AddOptions & {
      /**
       * Have the user pick a passkey this scope had before, on this device or another one, instead
       * of creating one. Takes a second prompt unless the scope already stores it.
       */
      readonly existing: true
    })
)

/**
 * A way to unlock a vault: what `protect()` and `addUnlockMethod()` set up, and `unlock()` asks for.
 * `external` and `key` only matter when it is set up.
 */
export type UnlockMethod =
  | {
      /** A passkey with PRF support. The browser prompts for it. */
      readonly type: 'passkey'
      /**
       * Create it on a phone or a security key instead of on this device. Default: `false`.
       */
      readonly external?: boolean
      /**
       * Also store the passkey as a signing key, so that one passkey does both. Without it the
       * passkey only unlocks, and can never become a key.
       */
      readonly key?: UnlockPasskeyKey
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
  | {
      readonly type: 'passkey'
      readonly external: boolean
      readonly key?: {
        readonly scope: string
        readonly label?: string
        readonly appData?: Bytes
        readonly existing: boolean
      }
    }
  | { readonly type: 'password'; readonly password: Bytes }

export function readUnlockMethod(value: unknown): UnlockRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('An unlock method must be an object')
  }
  const { type, ...options } = value as Record<string, unknown>
  if (type !== 'passkey' && type !== 'password') {
    throw new TypeError(`Unknown unlock method: ${String(type)}`)
  }
  const allowed = type === 'passkey' ? ['external', 'key'] : ['password']
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown option of a ${type}: ${key}`)
  }
  if (type === 'passkey') {
    const { external = false, key } = options
    if (typeof external !== 'boolean') throw new TypeError('external must be a boolean')
    return { type, external, ...(key !== undefined && { key: readPasskeyKey(key) }) }
  }
  const { password } = options
  let bytes: Bytes
  if (typeof password === 'string') bytes = encodeUtf8(password.normalize('NFC'))
  else if (isUint8Array(password)) bytes = copyBytes(password)
  else throw new TypeError('password must be a string or a Uint8Array')
  if (bytes.byteLength === 0) throw new TypeError('password must not be empty')
  return { type, password: bytes }
}

function readPasskeyKey(value: unknown): NonNullable<(UnlockRequest & { type: 'passkey' })['key']> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('key must be an object')
  }
  const { scope, existing = false, ...options } = value as Record<string, unknown>
  if (!isScopeName(scope)) throw new TypeError('key.scope must be a valid scope name')
  if (typeof existing !== 'boolean') throw new TypeError('key.existing must be a boolean')
  return { scope, existing, ...readKeyOptions(options, !existing) }
}
