import { p256 } from '@noble/curves/nist.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeEach, vi } from 'vitest'
import { type Bytes, concatBytes, copyBytes, equalBytes, toBase64Url } from './bytes.js'
import { Lock } from './index.js'
import { p256PointToSpki } from './p256-spki.js'
import { HEADER_KEY, KEYS_STORE, META_STORE, PASSWORD_KEY } from './storage.js'
import type { PasskeyIdentity, ProtectedHeader, WrappedPrivateKey } from './types.js'

/** Installs a fresh isolated `fake-indexeddb` global per test. */
export function installFakeIndexedDb(): void {
  const factory = new IDBFactory()
  Object.defineProperty(globalThis, 'indexedDB', {
    value: factory,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    value: IDBKeyRange,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'IDBDatabase', {
    value: IDBDatabase,
    writable: true,
    configurable: true,
  })
}

let dbCounter = 0
export function uniqueDbName(prefix = 'lock-test'): string {
  dbCounter += 1
  return `${prefix}-${Date.now()}-${dbCounter}`
}

export function openRawDb(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Deletes a database and opens it anew at `version`, holding only what `upgrade` creates. */
export function replaceRawDb(
  name: string,
  version = 1,
  upgrade: (db: IDBDatabase) => void = () => {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(name)
    deletion.onerror = () => reject(deletion.error)
    deletion.onsuccess = () => {
      const opening = indexedDB.open(name, version)
      opening.onupgradeneeded = () => upgrade(opening.result)
      opening.onerror = () => reject(opening.error)
      opening.onsuccess = () => {
        opening.result.close()
        resolve()
      }
    }
  })
}

export async function withRawStore<T>(
  dbName: string,
  storeName: typeof META_STORE | typeof KEYS_STORE,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | undefined,
): Promise<T> {
  const db = await openRawDb(dbName)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      let result: T | undefined
      const req = fn(store)
      if (req) {
        req.onsuccess = () => {
          result = req.result
        }
        req.onerror = () => reject(req.error)
      }
      tx.oncomplete = () => resolve(result as T)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export function readRawHeader(dbName: string): Promise<unknown> {
  return withRawStore(dbName, META_STORE, 'readonly', (store) => store.get(HEADER_KEY))
}

export function putRawHeader(dbName: string, value: unknown): Promise<void> {
  return withRawStore(dbName, META_STORE, 'readwrite', (store) => {
    store.put(value, HEADER_KEY)
    return undefined
  })
}

/** The browser-held key next to the password. */
export function readRawPasswordKey(dbName: string): Promise<unknown> {
  return withRawStore(dbName, META_STORE, 'readonly', (store) => store.get(PASSWORD_KEY))
}

export function putRawPasswordKey(dbName: string, value: unknown): Promise<void> {
  return withRawStore(dbName, META_STORE, 'readwrite', (store) => {
    store.put(value, PASSWORD_KEY)
    return undefined
  })
}

export function deleteRawHeader(dbName: string): Promise<void> {
  return withRawStore(dbName, META_STORE, 'readwrite', (store) => {
    store.delete(HEADER_KEY)
    return undefined
  })
}

export function readRawKey(dbName: string, vault: string, id: string): Promise<unknown> {
  return withRawStore(dbName, KEYS_STORE, 'readonly', (store) => store.get([vault, id]))
}

export function putRawKey(dbName: string, value: unknown): Promise<void> {
  return withRawStore(dbName, KEYS_STORE, 'readwrite', (store) => {
    store.put(value)
    return undefined
  })
}

/** Opens a lock and protects it with a throwaway fake authenticator. */
export async function openProtected(name: string): Promise<Lock> {
  const webauthn = new FakeWebAuthn()
  webauthn.install()
  try {
    const lock = await Lock.open({ name })
    await lock.protect()
    return lock
  } finally {
    webauthn.uninstall()
  }
}

/** Header of a lock created for this call. */
export async function protectedHeader(): Promise<ProtectedHeader> {
  const name = uniqueDbName('another')
  ;(await openProtected(name)).close()
  return (await readRawHeader(name)) as ProtectedHeader
}

/** The passkey `protect()` set up by default. */
export function passkeyOf(header: unknown): PasskeyIdentity & WrappedPrivateKey {
  return (header as { methods: (PasskeyIdentity & WrappedPrivateKey)[] }).methods[0]!
}

// ── Simulated WebAuthn Authenticator (real P-256 ES256 + HMAC-SHA-256 PRF) ──

interface StoredCredential {
  readonly id: Bytes
  readonly userId: Bytes
  readonly rpId: string
  readonly secretKey: Bytes
  readonly publicKeySpki: Bytes
  readonly prfKey: Bytes
  signCount: number
}

export interface FakeAuthenticatorConfig {
  /** Whether PRF works at all (default: true). */
  prfMode: 'inline' | 'two-step' | 'unsupported'
  /** Optional raw value to return for `prf.results.first` (to test malformed/wrong-length PRF outputs). */
  prfResultOverride?: { value: unknown } | undefined
  /** Whether authenticator sets the UV flag (default: true). */
  userVerified: boolean
  /** Simulate an environment missing `AuthenticatorAttestationResponse.prototype.getAuthenticatorData`. */
  omitAuthenticatorDataOnCreate?: boolean | undefined
  /** Changes the attested credential data that `create()` returns. */
  attestedData?: ((data: Bytes) => Uint8Array) | undefined
  /** Leaves out the user handle where a passkey was asked for by id, as an authenticator may. */
  omitUserHandle?: boolean | 'empty' | undefined
  /** Signs the same data the same way every time: RFC 6979, and no counter. */
  deterministic?: boolean | undefined
  /** Override `PublicKeyCredential.getClientCapabilities()['extension:prf']`. */
  clientCapabilityPrf: boolean | undefined
  /** `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`; `undefined` lacks it. */
  platformAuthenticator: boolean | undefined
  /** If set, the next `create()` rejects with this error. */
  nextCreateError?: Error | undefined
  /** If set, the next `create()` throws this error synchronously instead of returning a Promise. */
  nextCreateSyncThrow?: Error | undefined
  /** If set, the next `get()` rejects with this error. */
  nextGetError?: Error | undefined
  /** If set, the next `get()` throws this error synchronously instead of returning a Promise. */
  nextGetSyncThrow?: Error | undefined
  /** Override credential selected on next `get()` (e.g. to simulate wrong credential). */
  forceCredentialId?: Bytes | undefined
  /** Override `rawId` returned by `create()` (e.g. to simulate empty or oversized credential id). */
  rawIdOverride?: Bytes | undefined
  /** Override RP ID hashed into `authenticatorData` (defaults to `origin` hostname). */
  rpIdOverride?: string | undefined
  /** Override `origin` written into `clientDataJSON`. */
  origin: string
  /** Overrides fields of the `clientDataJSON` that `get()` signs. */
  clientData?: { origin?: string; type?: string; challenge?: string } | undefined
  /** Hook invoked synchronously when `credentials.create` is called. */
  onCreate?: (() => void) | undefined
  /** Hook invoked synchronously when `credentials.get` is called. */
  onGet?: (() => void) | undefined
}

/** Lacks `getPublicKey()`, which Safari 27.2 may leave out and Lock does without. */
class FakeAttestationResponse {
  readonly #authenticatorData: Bytes

  constructor(authenticatorData: Bytes, omitAuthenticatorData: boolean) {
    this.#authenticatorData = authenticatorData
    if (omitAuthenticatorData) {
      Object.defineProperty(this, 'getAuthenticatorData', { value: undefined, configurable: true })
    }
  }

  getAuthenticatorData(): ArrayBuffer {
    return copyBytes(this.#authenticatorData).buffer
  }
}

class FakeAssertionResponse {
  readonly authenticatorData: ArrayBuffer
  readonly clientDataJSON: ArrayBuffer
  readonly signature: ArrayBuffer
  readonly userHandle: ArrayBuffer | null

  constructor(params: {
    authenticatorData: Bytes
    clientDataJSON: Bytes
    signature: Bytes
    userHandle: Bytes | null
  }) {
    this.authenticatorData = params.authenticatorData.buffer
    this.clientDataJSON = params.clientDataJSON.buffer
    this.signature = params.signature.buffer
    this.userHandle = params.userHandle ? params.userHandle.buffer : null
  }
}

class FakePublicKeyCredential {
  readonly rawId: ArrayBuffer
  readonly response: FakeAttestationResponse | FakeAssertionResponse
  readonly #extensions: Record<string, unknown>

  constructor(
    rawId: Bytes,
    response: FakeAttestationResponse | FakeAssertionResponse,
    extensions: Record<string, unknown>,
  ) {
    this.rawId = rawId.buffer
    this.response = response
    this.#extensions = extensions
  }

  getClientExtensionResults(): Record<string, unknown> {
    return this.#extensions
  }

  static getClientCapabilities: (() => Promise<Record<string, boolean | undefined>>) | undefined
  static isUserVerifyingPlatformAuthenticatorAvailable: (() => Promise<boolean>) | undefined
  static signalUnknownCredential:
    | ((o: { rpId: string; credentialId: string }) => Promise<void>)
    | undefined
}

export class FakeWebAuthn {
  readonly credentials: StoredCredential[] = []
  readonly config: FakeAuthenticatorConfig = {
    prfMode: 'inline',
    userVerified: true,
    clientCapabilityPrf: true,
    platformAuthenticator: true,
    origin: 'https://lock.example',
  }
  /** Base64url ids reported through `PublicKeyCredential.signalUnknownCredential()`. */
  readonly forgotten: string[] = []
  /** `authenticatorAttachment` asked for by each `create()`. */
  readonly attachments: (string | undefined)[] = []
  createCalls = 0
  getCalls = 0

  #savedGlobals: Record<string, PropertyDescriptor | undefined> = {}

  install(): void {
    const globals = [
      'PublicKeyCredential',
      'AuthenticatorAttestationResponse',
      'AuthenticatorAssertionResponse',
      'navigator',
      'location',
    ] as const
    for (const key of globals) {
      this.#savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    }

    FakePublicKeyCredential.getClientCapabilities = async () => ({
      'extension:prf': this.config.clientCapabilityPrf,
    })

    const { platformAuthenticator } = this.config
    FakePublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable =
      platformAuthenticator === undefined ? undefined : async () => platformAuthenticator

    FakePublicKeyCredential.signalUnknownCredential = async ({ rpId, credentialId }) => {
      const known = this.credentials.find(({ id }) => toBase64Url(id) === credentialId)
      if (!known || known.rpId === rpId) this.forgotten.push(credentialId)
    }

    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      value: FakePublicKeyCredential,
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'AuthenticatorAttestationResponse', {
      value: FakeAttestationResponse,
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'AuthenticatorAssertionResponse', {
      value: FakeAssertionResponse,
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'location', {
      value: {
        hostname: new URL(this.config.origin).hostname,
        origin: this.config.origin,
      },
      writable: true,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        credentials: {
          create: (opts: CredentialCreationOptions) => abortable(this.#create(opts), opts.signal),
          get: (opts: CredentialRequestOptions) => abortable(this.#get(opts), opts.signal),
        },
        storage: {
          persist: () => {
            throw new Error('Lock must never call navigator.storage.persist()')
          },
        },
      },
      writable: true,
      configurable: true,
    })
  }

  uninstall(): void {
    for (const [key, desc] of Object.entries(this.#savedGlobals)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    this.#savedGlobals = {}
  }

  get #hostname(): string {
    return new URL(this.config.origin).hostname
  }

  deleteCredential(id: Uint8Array): void {
    const idx = this.credentials.findIndex((c) => equalBytes(c.id, id))
    if (idx !== -1) this.credentials.splice(idx, 1)
  }

  #create(options: CredentialCreationOptions): Promise<Credential> {
    this.createCalls += 1
    this.config.onCreate?.()
    if (this.config.nextCreateSyncThrow) {
      const err = this.config.nextCreateSyncThrow
      this.config.nextCreateSyncThrow = undefined
      throw err
    }
    if (this.config.nextCreateError) {
      const err = this.config.nextCreateError
      this.config.nextCreateError = undefined
      return Promise.reject(err)
    }
    const pk = options.publicKey
    if (!pk) return Promise.reject(new TypeError('Missing publicKey options'))
    this.attachments.push(pk.authenticatorSelection?.authenticatorAttachment)
    const userId = toBytes(pk.user.id)
    // Discoverable credentials overwrite an existing credential with the exact same user.id.
    const existingIdx = this.credentials.findIndex((c) => equalBytes(c.userId, userId))
    if (existingIdx !== -1) this.credentials.splice(existingIdx, 1)

    const { secretKey, publicKey } = p256.keygen()
    const uncompressed = p256.getPublicKey(secretKey, false)
    const publicKeySpki = p256PointToSpki(uncompressed)
    const id =
      this.config.rawIdOverride !== undefined
        ? copyBytes(this.config.rawIdOverride)
        : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))
    const prfKey = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))
    void publicKey

    const cred: StoredCredential = {
      id,
      userId,
      rpId: pk.rp.id ?? this.#hostname,
      secretKey,
      publicKeySpki,
      prfKey,
      signCount: 0,
    }
    this.credentials.push(cred)

    const prfInput = extractPrfInput(pk.extensions)
    const extensions: Record<string, unknown> = {}
    if (pk.extensions && 'prf' in pk.extensions) {
      if (this.config.prfMode === 'inline' && prfInput !== undefined) {
        const first =
          this.config.prfResultOverride !== undefined
            ? this.config.prfResultOverride.value
            : copyBytes(hmac(sha256, prfKey, prfInput)).buffer
        extensions.prf = {
          enabled: true,
          results: { first },
        }
      } else if (this.config.prfMode !== 'unsupported') {
        extensions.prf = { enabled: true }
      } else {
        extensions.prf = { enabled: false }
      }
    }

    const rpId = this.config.rpIdOverride ?? pk.rp.id ?? this.#hostname
    const rpIdHash = sha256(new TextEncoder().encode(rpId))
    const flags = 0x41 | (this.config.userVerified ? 0x04 : 0x00)
    // AAGUID, credential id with its length, and COSE_Key { 1: 2, 3: -7, -1: 1, -2: x, -3: y }
    const attested = concatBytes(
      new Uint8Array(16),
      Uint8Array.of(id.byteLength >> 8, id.byteLength & 0xff),
      id,
      Uint8Array.of(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32),
      uncompressed.subarray(1, 33),
      Uint8Array.of(0x22, 0x58, 32),
      uncompressed.subarray(33),
    )
    const response = new FakeAttestationResponse(
      concatBytes(
        rpIdHash,
        Uint8Array.of(flags),
        new Uint8Array(4),
        this.config.attestedData?.(attested) ?? attested,
      ),
      this.config.omitAuthenticatorDataOnCreate === true,
    )
    return Promise.resolve(
      new FakePublicKeyCredential(copyBytes(id), response, extensions) as unknown as Credential,
    )
  }

  #get(options: CredentialRequestOptions): Promise<Credential> {
    this.getCalls += 1
    this.config.onGet?.()
    if (this.config.nextGetSyncThrow) {
      const err = this.config.nextGetSyncThrow
      this.config.nextGetSyncThrow = undefined
      throw err
    }
    if (this.config.nextGetError) {
      const err = this.config.nextGetError
      this.config.nextGetError = undefined
      return Promise.reject(err)
    }
    const pk = options.publicKey
    if (!pk) return Promise.reject(new TypeError('Missing publicKey options'))

    const allowIds = (pk.allowCredentials ?? []).map((item) => toBytes(item.id))
    const usable = this.credentials.filter(({ rpId }) => rpId === (pk.rpId ?? this.#hostname))
    let selected: StoredCredential | undefined
    if (this.config.forceCredentialId) {
      selected = usable.find((c) => equalBytes(c.id, this.config.forceCredentialId!))
      this.config.forceCredentialId = undefined
    } else if (allowIds.length > 0) {
      selected = usable.find((c) => allowIds.some((id) => equalBytes(c.id, id)))
    } else {
      selected = usable.at(-1)
    }
    if (!selected) {
      return Promise.reject(new DOMException('No matching credential', 'NotAllowedError'))
    }

    selected.signCount = this.config.deterministic ? 0 : selected.signCount + 1
    const challenge = toBytes(pk.challenge)
    const clientDataJSON = new TextEncoder().encode(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: toBase64Url(challenge),
        origin: this.config.origin,
        ...this.config.clientData,
      }),
    )
    const rpId = this.config.rpIdOverride ?? selected.rpId
    const rpIdHash = sha256(new TextEncoder().encode(rpId))
    const flags = 0x01 | (this.config.userVerified ? 0x04 : 0x00)
    const counter = new Uint8Array(4)
    new DataView(counter.buffer).setUint32(0, selected.signCount, false)
    const authenticatorData = concatBytes(rpIdHash, Uint8Array.of(flags), counter)

    const signed = concatBytes(authenticatorData, sha256(clientDataJSON))
    const signature = p256.sign(signed, selected.secretKey, {
      prehash: true,
      lowS: false,
      format: 'der',
      extraEntropy: !this.config.deterministic,
    })

    const prfInput = extractPrfInput(pk.extensions)
    const extensions: Record<string, unknown> = {}
    if (prfInput !== undefined && this.config.prfMode !== 'unsupported') {
      const first =
        this.config.prfResultOverride !== undefined
          ? this.config.prfResultOverride.value
          : copyBytes(hmac(sha256, selected.prfKey, prfInput)).buffer
      extensions.prf = {
        results: { first },
      }
    }

    const response = new FakeAssertionResponse({
      authenticatorData,
      clientDataJSON: copyBytes(clientDataJSON),
      signature,
      userHandle:
        this.config.omitUserHandle && allowIds.length > 0
          ? this.config.omitUserHandle === 'empty'
            ? new Uint8Array()
            : null
          : copyBytes(selected.userId),
    })
    return Promise.resolve(
      new FakePublicKeyCredential(
        copyBytes(selected.id),
        response,
        extensions,
      ) as unknown as Credential,
    )
  }
}

function abortable<T>(prompt: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) throw new Error('Lock must pass a signal to every prompt')
  return Promise.race([
    prompt,
    new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    }),
  ])
}

function toBytes(source: BufferSource): Bytes {
  if (ArrayBuffer.isView(source)) {
    return copyBytes(new Uint8Array(source.buffer, source.byteOffset, source.byteLength))
  }
  return copyBytes(new Uint8Array(source))
}

function extractPrfInput(extensions: unknown): Bytes | undefined {
  const first = (extensions as { prf?: { eval?: { first?: BufferSource } } } | undefined)?.prf?.eval
    ?.first
  return first ? toBytes(first) : undefined
}

/**
 * Gives each test of the calling block a fresh database and a fresh authenticator, handed to
 * `installed`, then restores its spies and takes the authenticator away.
 */
export function useFakeBrowser(installed: (webauthn: FakeWebAuthn) => void): void {
  beforeEach(() => {
    installFakeIndexedDb()
    const webauthn = new FakeWebAuthn()
    webauthn.install()
    installed(webauthn)
    return () => {
      vi.restoreAllMocks()
      webauthn.uninstall()
    }
  })
}

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}
