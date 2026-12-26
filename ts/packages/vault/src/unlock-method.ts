import { type Bytes, copyBytes, encodeUtf8, isUint8Array } from './bytes.js'
import type { PasskeyPart } from './key-types/passkey.js'
import { readAppData, readLabel } from './keys.js'
import { isCredentialId, isRpId } from './webauthn.js'

type PasskeyRef = Pick<PasskeyPart, 'credentialId' | 'rpId'>

/**
 * A way to open a lock: what `protect()` and `addUnlockMethod()` set up, and `unlock()` asks for.
 * The options of a passkey only matter when it is set up.
 */
export type UnlockMethod =
  | {
      /** A passkey with PRF support. The browser prompts for it. */
      readonly type: 'passkey'
      /**
       * Create it on a phone or a security key instead of on this device. Default: `false`.
       */
      readonly external?: boolean
      /** Name for a new passkey, which the user sees when picking one: 1 to 256 code units. */
      readonly label?: string
      /**
       * 1 to 40 bytes a new passkey carries for good, as with `generate()`, should it become a key
       * by `add()`.
       */
      readonly appData?: Uint8Array
      /**
       * Unlock with a passkey there is, instead of creating one: that of a key of a vault, or with
       * `'existing'` one that the user picks, such as from another device. The passkey can be a key
       * and unlock the lock independently.
       */
      readonly use?: PasskeyRef | 'existing'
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
      readonly label?: string | undefined
      readonly appData?: Bytes | undefined
      readonly use?: PasskeyRef | 'existing'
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
  const allowed = type === 'passkey' ? ['external', 'label', 'appData', 'use'] : ['password']
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown option of a ${type}: ${key}`)
  }
  if (type === 'passkey') {
    const { external = false, use } = options
    if (typeof external !== 'boolean') throw new TypeError('external must be a boolean')
    const label = readLabel(options.label)
    const appData = readAppData(options.appData)
    if (use === undefined) return { type, external, label, appData }
    if (external || label !== undefined || appData) {
      throw new TypeError('external, label, and appData are only for a new passkey')
    }
    return { type, external, use: readUse(use) }
  }
  const { password } = options
  let bytes: Bytes
  if (typeof password === 'string') bytes = encodeUtf8(password.normalize('NFC'))
  else if (isUint8Array(password)) bytes = copyBytes(password)
  else throw new TypeError('password must be a string or a Uint8Array')
  if (bytes.byteLength === 0) throw new TypeError('password must not be empty')
  return { type, password: bytes }
}

function readUse(value: unknown): PasskeyRef | 'existing' {
  if (value === 'existing') return value
  const { credentialId, rpId } = (value ?? {}) as Record<string, unknown>
  if (!isUint8Array(credentialId) || !isCredentialId(credentialId) || !isRpId(rpId)) {
    throw new TypeError("use must be the KeyInfo of a passkey or 'existing'")
  }
  return { credentialId: copyBytes(credentialId), rpId }
}
