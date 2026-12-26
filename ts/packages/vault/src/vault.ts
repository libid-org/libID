import { type Bytes, copyBytes, equalBytes, isUint8Array, toBase64Url, wipeBytes } from './bytes.js'
import { Changes } from './changes.js'
import { Connection } from './connection.js'
import { VaultError, webCryptoError } from './errors.js'
import { newPasskeyKey, type PasskeyPart, presentPasskey } from './key-types/passkey.js'
import { type AddableKeyTypeName, isKeyTypeName, type KeyTypeName, keyType } from './key-types.js'
import {
  type AddOptions,
  type GenerateOptions,
  type KeyInfo,
  type KeyList,
  keyInfo,
  readKeyOptions,
  readPresented,
  type SignArgs,
  type Signature,
  type UnreadableKey,
} from './keys.js'
import { protectedError, protectVault } from './protect.js'
import {
  createUnlockPasskey,
  createUnlockPassword,
  hasDevicePasskey,
  type NewUnlockMethod,
  PROTECTED_KIND,
  passkeySecret,
  prfExtension,
  rewrapPrivateKey,
  type UnlockSecret,
  VAULT_ID_LENGTH,
} from './protection.js'
import type { Fields } from './readers.js'
import {
  createKeyRecord,
  createUnprotectedHeader,
  isVaultName,
  keyId,
  MAX_VAULT_NAME_LENGTH,
  parseKeyRecord,
  passkeyIds,
  sameVault,
} from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import { randomBytes, sealDirect, sealHybrid } from './seal.js'
import {
  addKeyRecord,
  deleteKeyRecord,
  getKeyRecord,
  listKeyRecords,
  parseSameKey,
  putHeader,
} from './storage.js'
import type {
  KeyRecord,
  NewKey,
  PasskeyIdentity,
  PromptContext,
  StoredKey,
  StoredUnlockMethod,
} from './types.js'
import { Unlock } from './unlock.js'
import { readUnlockMethod, type UnlockMethod, type UnlockRequest } from './unlock-method.js'
import { forgetCredential, isRpId, prompt, secondPrompt } from './webauthn.js'

const ADD_FAILED = 'The browser failed to add the presented key'

export interface OpenOptions {
  /**
   * Which vault to open: each has keys, unlock methods, and an IndexedDB database of its own. A
   * well-formed string of 1 to 1024 UTF-16 code units, chosen for good, as key ids and passkeys carry
   * a hash of it. Vaults that share an `rpId` need different names, on other origins too, or `add()`
   * takes a passkey of one for a key of the other. Default: `'vault'`.
   */
  readonly name?: string
  /**
   * Refuse to store keys, with `unprotected`, until the vault is protected. Set it wherever
   * protection is part of the app's promise: storage may have been evicted, and what it says about
   * itself is not proof. Creating or adding a passkey then reads storage before its prompt until
   * this object has seen the vault protected. Default: `false`.
   */
  readonly requireProtection?: boolean
  /**
   * Relying party ID for new passkeys and for picking existing ones: a domain this page may use them
   * for. A passkey is bound to it for good, and works on every origin that may use it. The vault
   * remembers it with each passkey, so its keys go on signing with another value here. But `unlock()`
   * asks for passkeys of this one if the vault has any, and only else for those of its first, and
   * existing passkeys are looked for under this one alone. Default: the host name of the page.
   */
  readonly rpId?: string
}

/** Public information about an unlock method; readable without unlocking. */
export type UnlockMethodInfo = {
  /** Identifies the method within its vault, for `removeUnlockMethod()`. */
  readonly id: string
} & (
  | {
      readonly type: 'passkey'
      /** The same as in the `KeyInfo` of the passkey if it is a key too. */
      readonly credentialId: Uint8Array<ArrayBuffer>
      /** Relying party ID it was created with. */
      readonly rpId: string
    }
  | { readonly type: 'password' }
)

/** Observed protection and lock state of a vault in this browsing context. */
export type VaultState = 'empty' | 'unprotected' | 'locked' | 'unlocked'

/**
 * Browser-native private-key vault over IndexedDB. Keys are encrypted under a non-extractable
 * browser key until the vault is protected, and cannot sign yet. From then on they are sealed
 * post-quantum-resistantly to a hybrid key pair (ECDH P-256 + ML-KEM-768 + AES-256-GCM) that only a
 * passkey (WebAuthn PRF) or a password opens.
 *
 * Once it has seen a protected vault, the object is bound to it: while storage holds anything
 * else, every call that reaches storage throws `replaced`, or `corrupted` or `incompatible` if that
 * cannot be read, and only a new `Vault` can use what is there. `wipe()` still erases a vault whose
 * header is missing or unreadable, and frees the object to start over; it fails like every other
 * call if the database itself does not open.
 */
export class Vault {
  readonly #connection: Connection
  readonly #changes: Changes
  readonly #unlock: Unlock

  private constructor(connection: Connection, changes: Changes, unlock: Unlock) {
    this.#connection = connection
    this.#changes = changes
    this.#unlock = unlock
  }

  /**
   * Opens the vault database, creating an empty one if there is none. Writes no header and no key.
   * Reads the header to pin a protected vault and cache its unlock credential for `unlock()`.
   * A vault with a corrupted header still opens so `wipe()` remains reachable.
   */
  static async open(options: OpenOptions = {}): Promise<Vault> {
    const { name, requireProtection, rpId } = readOpenOptions(options)
    if (!globalThis.crypto?.subtle) {
      throw new VaultError('unsupported', 'WebCrypto is only available on a secure origin')
    }
    const connection = new Connection(name)
    await connection.open()
    const vault = new Vault(
      connection,
      new Changes(name),
      new Unlock(connection, name, rpId, requireProtection),
    )
    try {
      await vault.#unlock.header()
    } catch (error) {
      if (!(error instanceof VaultError && error.code === 'corrupted')) {
        vault.close()
        throw error
      }
    }
    return vault
  }

  /**
   * Whether to propose a passkey kept by this device, without prompting. With `true` the user can
   * still decline, or turn out to have no passkey support after all, so offer a password too. With
   * `false` a passkey is unlikely to work but may: browsers on iOS 26.2 other than Safari always
   * said so. Leave a way to ask for one.
   */
  static hasDevicePasskey(): Promise<boolean> {
    return hasDevicePasskey()
  }

  /** What a passkey prompt needs to know. */
  get #promptContext(): PromptContext {
    const { vaultName, rpId } = this.#unlock
    return { vaultName, rpId, signal: this.#connection.signal }
  }

  /**
   * Generates a key. Sealed key types (`ed25519`, `secp256k1`, `ml-dsa-65`) never unlock or prompt;
   * prompting key types (`passkey`) start their prompt before any await, except that
   * `requireProtection` reads storage first until this vault object has seen a protected vault.
   */
  async generate<T extends KeyTypeName>(
    type: T,
    options?: GenerateOptions<T>,
  ): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    const { label, appData } = readKeyOptions(options, kind.takesAppData)
    const { signal } = this.#connection
    signal.throwIfAborted()
    const check = this.#unlock.checkMayStore()
    if (check) await check
    const key = await this.#fromKeyType(
      kind.generate({
        ...this.#promptContext,
        ...(label !== undefined && { label }),
        ...(appData && { appData }),
      }),
      'The browser failed to generate a key',
    )
    const { record } = await this.#store(type, label, key, false)
    this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Adopts an existing external key (such as a passkey on a fresh device) into this vault.
   * Starts its prompt before any await, with the same exception as `generate()`. If the vault
   * already holds this key, verifies the stored public key against the presented assertion and
   * returns it without a second prompt.
   */
  async add<T extends AddableKeyTypeName>(type: T, options?: AddOptions): Promise<KeyInfo<T>> {
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    const kind = keyType(type)
    if (!kind.canAdd) {
      throw new TypeError(`A key of type ${type} cannot be added, only generated`)
    }
    const { label } = readKeyOptions(options, false)
    const { signal } = this.#connection
    signal.throwIfAborted()
    const check = this.#unlock.checkMayStore()
    if (check) await check
    const presented = await this.#fromKeyType(kind.add(this.#promptContext), ADD_FAILED)
    const stored = await readPresented(this.#unlock, type, presented)
    if (stored) return keyInfo(stored) as KeyInfo<T>
    const key = await this.#fromKeyType(presented.complete(), ADD_FAILED)
    const { record, created } = await this.#store(type, label, key, true)
    if (created) this.#changes.notify()
    return keyInfo(record) as KeyInfo<T>
  }

  /**
   * Lists every key, oldest first (tie-broken by key id), apart from records this build cannot read.
   * Never prompts or unlocks.
   */
  async list(): Promise<KeyList> {
    const stored = await this.#unlock.transact('readonly', (tx) => listKeyRecords(tx))
    const records: KeyRecord<KeyTypeName>[] = []
    const unreadable: UnreadableKey[] = []
    for (const [i, value] of stored.values.entries()) {
      try {
        records.push(parseKeyRecord(value, this.#unlock.vaultName))
      } catch (error) {
        if (!(error instanceof VaultError)) throw error
        unreadable.push({ id: stored.keys[i]!, error })
      }
    }
    records.sort((a, b) => a.createdAt - b.createdAt)
    return { keys: records.map(keyInfo), unreadable }
  }

  /**
   * Signs `data` with `key`. Private key material never leaves the vault; the produced
   * signature is verified under the stored public key before being returned. A key stored in the
   * vault signs only once the vault is protected (`unprotected`) and unlocked (`locked`); a passkey
   * asks the user itself.
   */
  async sign<K extends KeyInfo>(
    key: K,
    data: Uint8Array,
    ...args: SignArgs<K['type']>
  ): Promise<Signature<K['type']>> {
    const fields = readKeyRef(key)
    const { id, type } = fields
    if (typeof id !== 'string') throw new TypeError('key.id must be a string')
    if (!isKeyTypeName(type)) throw new TypeError(`Unknown key type: ${String(type)}`)
    if (!isUint8Array(data)) throw new TypeError('data must be a Uint8Array')
    const message: Bytes = copyBytes(data)
    const kind = keyType(type)
    const parsedOptions = kind.parseSignOptions(args[0], message)
    const ref = kind.readRef?.(fields)
    if (ref && keyId(this.#unlock.vaultName, type, ref.identity) !== id) {
      throw new TypeError(`Key ${id} does not match the supplied key reference`)
    }
    const { signal } = this.#connection
    signal.throwIfAborted()
    const load = async (): Promise<StoredKey> => {
      const stored = await this.#readKey(id)
      if (!stored) throw new VaultError('not-found', `No key ${id}`)
      if (stored.record.type !== type) {
        throw new TypeError(`Key ${id} is of type ${stored.record.type}, not the type given`)
      }
      return stored
    }
    const signature = await kind.sign(message, load, parsedOptions, this.#promptContext, ref)
    signal.throwIfAborted()
    return { ...signature, type } as Signature<K['type']>
  }

  /** Deletes `key`, whether or not its record is readable. Deleting a missing key is a no-op. */
  async delete(key: Pick<KeyInfo | UnreadableKey, 'id'>): Promise<void> {
    const { id } = readKeyRef(key)
    let record: IDBKeyRange
    try {
      // Also copies the id, which may be an array or a date that the caller changes meanwhile.
      record = IDBKeyRange.only(id)
    } catch {
      throw new TypeError('key.id must be a valid IndexedDB key')
    }
    const deleted = await this.#unlock.transact('readwrite', (tx) => deleteKeyRecord(tx, record))
    if (deleted) this.#changes.notify()
  }

  /** Returns the current protection and lock state of the vault without prompting. */
  async state(): Promise<VaultState> {
    const header = await this.#unlock.header()
    if (!header) return 'empty'
    if (header.kind === 'none') return 'unprotected'
    return this.#unlock.unlocked ? 'unlocked' : 'locked'
  }

  /** How the vault can be unlocked, oldest first; empty while it is not protected. Never prompts. */
  async unlockMethods(): Promise<UnlockMethodInfo[]> {
    const header = await this.#unlock.header()
    if (header?.kind !== PROTECTED_KIND) return []
    return header.methods.map((method) => {
      const id = methodId(method)
      if (method.type === 'password') return { id, type: method.type }
      const { type, credentialId, rpId } = method
      return { id, type, credentialId: copyBytes(credentialId), rpId }
    })
  }

  /**
   * Protects an empty or unprotected vault with its first unlock method, and leaves this context
   * unlocked. Creates a hybrid wrapping key pair, re-seals all keys outside any transaction, and
   * commits the header and the re-sealed keys in one strict transaction. A passkey prompt starts
   * before any await, so that this can run directly from a user gesture. Whatever fails, the vault
   * stays as it was, and another method can be tried. Returns the key if the passkey is one too.
   */
  async protect(
    method: UnlockMethod = { type: 'passkey' },
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const request = readUnlockMethod(method)
    try {
      const { signal } = this.#connection
      signal.throwIfAborted()
      const { session } = this.#unlock
      if (this.#unlock.pinned) {
        await this.#unlock.header()
        throw protectedError()
      }
      const id = randomBytes(VAULT_ID_LENGTH)
      return await this.#setUp(request, id, prompt, (secret, key) =>
        protectVault(this.#unlock, id, secret, session, key),
      )
    } finally {
      wipeRequest(request)
    }
  }

  /**
   * Adds a way to unlock a protected vault, or replaces its password. Asks for `current`, one the
   * vault already has, even while unlocked: a script on the page must not be able to add its own.
   * Two passkeys take two prompts. Leaves this context locked or unlocked as it was. Returns the
   * key if the added passkey is one too.
   */
  async addUnlockMethod(
    current: UnlockMethod,
    added: UnlockMethod,
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const from = readUnlockMethod(current)
    let to: UnlockRequest | undefined
    try {
      to = readUnlockMethod(added)
      const { signal } = this.#connection
      signal.throwIfAborted()
      const presented = await this.#unlock.present(from, signal)
      const { vault, method, secret } = presented
      // Before a passkey is created, or a password stretched, for nothing.
      wipeBytes((await this.#unlock.open(presented)).mlKemSecretKey)
      const ask = from.type === 'passkey' ? secondPrompt : prompt
      return await this.#setUp(to, vault.id, ask, async (created, key) => {
        const rewrapped = await rewrapPrivateKey(secret, vault, method, created)
        return this.#unlock.addMethod(vault, rewrapped, key)
      })
    } finally {
      wipeRequest(from)
      if (to) wipeRequest(to)
    }
  }

  /**
   * Removes an unlock method by its `id` from `unlockMethods()`. The vault must be unlocked. The last
   * method stays (`last-method`). Copies of the vault made earlier can still be opened with it.
   */
  async removeUnlockMethod(id: string): Promise<void> {
    if (typeof id !== 'string') throw new TypeError('id must be a string')
    const removed = await this.#unlock.removeMethod((method) => methodId(method) === id)
    this.#forgetOwn([removed])
    this.#changes.notify()
  }

  /**
   * Creates an unlock method of the vault `vaultId` and has `store` commit it with its key, which
   * returns that as stored.
   */
  async #setUp(
    request: UnlockRequest,
    vaultId: Bytes,
    ask: typeof prompt,
    store: (
      created: UnlockSecret,
      key: KeyRecord<KeyTypeName> | undefined,
    ) => Promise<KeyRecord<KeyTypeName> | undefined>,
  ): Promise<KeyInfo<'passkey'> | undefined> {
    const key = request.type === 'passkey' ? request.key : undefined
    const created: NewUnlockMethod =
      request.type === 'password'
        ? await createUnlockPassword(request.password)
        : key?.existing
          ? await this.#useExisting(vaultId, ask)
          : await createUnlockPasskey(request, vaultId, this.#promptContext, ask)
    const { identity } = created
    let stored: KeyRecord<KeyTypeName> | undefined
    let record: KeyRecord<KeyTypeName> | undefined
    try {
      record =
        key &&
        created.key &&
        (await createKeyRecord(
          'passkey',
          this.#unlock.vaultName,
          key.label,
          created.key,
          sealNothing,
        ))
      stored = await store(created, record)
    } catch (error) {
      if (identity.type === 'passkey' && !key?.existing) {
        await this.#forgetUnused(identity, record)
      }
      this.#connection.signal.throwIfAborted()
      throw error
    }
    if (!key) this.#unlock.own(identity)
    this.#changes.notify()
    return stored && (keyInfo(stored) as KeyInfo<'passkey'>)
  }

  /** Has the user pick a passkey that is a key of this vault, to unlock with and to store. */
  async #useExisting(vaultId: Bytes, ask: typeof prompt): Promise<NewUnlockMethod> {
    const context = this.#promptContext
    const presented = await presentPasskey(context, prfExtension(vaultId), ask)
    const secret = await passkeySecret(presented.identity, context.rpId, presented.prf)
    const stored = await readPresented(this.#unlock, 'passkey', presented)
    const key = stored
      ? newPasskeyKey(stored.publicKey, stored as KeyRecord<'passkey'> & PasskeyPart)
      : await presented.complete()
    return { ...secret, key }
  }

  /** Reads a key with the header of the same transaction, or `undefined` if there is no such key. */
  async #readKey(id: string) {
    const { header, value } = await this.#unlock.transact('readonly', async (tx, header) => ({
      header,
      value: await getKeyRecord(tx, id),
    }))
    if (!header || value === undefined) return undefined
    return {
      record: parseKeyRecord(value, this.#unlock.vaultName),
      open: this.#unlock.openFor(header),
    }
  }

  /**
   * Stores a generated or recovered key, sealed to the header read just before and re-sealed if
   * another context changed it meanwhile. With `reuseExisting`, a record another context stored
   * for the same key is returned if it matches.
   */
  async #store(
    type: KeyTypeName,
    label: string | undefined,
    key: NewKey,
    reuseExisting: boolean,
  ): Promise<{ record: KeyRecord<KeyTypeName>; created: boolean }> {
    try {
      const outcome = await untilUnchanged(MAX_ATTEMPTS, async () => {
        const before = await this.#unlock.header()
        this.#unlock.assertMayStore(before)
        const header = before ?? (await createUnprotectedHeader())
        const seal =
          header.kind === 'none' ? sealDirect(header.key) : sealHybrid(header.wrappingPublicKey)
        const record = await createKeyRecord(type, this.#unlock.vaultName, label, key, seal)
        return this.#unlock.transact('readwrite', async (tx, current) => {
          if (reuseExisting && current) {
            const existing = await getKeyRecord(tx, record.id)
            if (existing !== undefined) {
              return {
                record: parseSameKey(existing, record, this.#unlock.vaultName),
                created: false,
              }
            }
          }
          if (!sameVault(current, before)) return undefined
          if (!current) putHeader(tx, header)
          addKeyRecord(tx, record)
          return { record, created: true }
        })
      })
      if (!outcome) {
        this.#connection.signal.throwIfAborted()
        throw new VaultError('unavailable', 'The vault kept changing while storing the key')
      }
      return outcome
    } finally {
      key.erase()
    }
  }

  /** Awaits a key type's work, passing on `TypeError`s and `close()`, and classifying the rest. */
  async #fromKeyType<T>(pending: Promise<T>, message: string): Promise<T> {
    try {
      return await pending
    } catch (cause) {
      this.#connection.signal.throwIfAborted()
      if (cause instanceof TypeError) throw cause
      throw webCryptoError(message, cause)
    }
  }

  /** Has the browser forget the passkeys among `methods` that are known to be of no use now. */
  #forgetOwn(methods: readonly StoredUnlockMethod[]): void {
    for (const method of methods) {
      if (method.type !== 'passkey' || !this.#unlock.owns(method.credentialId)) continue
      forgetCredential(method.rpId, method.credentialId)
    }
  }

  /**
   * Has the browser forget a new unlock passkey once storage is seen not to name it. A failed
   * commit is no proof of that: a browser that lost its storage process midway may have saved it.
   */
  async #forgetUnused(
    { rpId, credentialId }: PasskeyIdentity,
    key?: KeyRecord<KeyTypeName>,
  ): Promise<void> {
    try {
      const named = await this.#unlock.transact('readonly', async (tx, header) => {
        const methods = header?.kind === PROTECTED_KIND ? header.methods : []
        return (
          passkeyIds(methods).some((id) => equalBytes(id, credentialId)) ||
          (key !== undefined && (await getKeyRecord(tx, key.id)) !== undefined)
        )
      })
      if (named) return
    } catch {
      return
    }
    forgetCredential(rpId, credentialId)
  }

  /**
   * Unlocks this context, by default with the passkey. Takes at most one prompt, and none when it is
   * already unlocked; then a password is not checked either. Starts the prompt before any await once
   * this object has seen a passkey of the vault: after another tab adds the first one, only `state()`
   * or any other read shows it. Rejects with `cancelled` if `lock()` is called meanwhile. Unlocked
   * state lives only in memory for this context until `lock()` or `close()`.
   */
  async unlock(method: UnlockMethod = { type: 'passkey' }): Promise<void> {
    const request = readUnlockMethod(method)
    try {
      this.#connection.signal.throwIfAborted()
      await this.#unlock.unlock(request)
    } finally {
      wipeRequest(request)
    }
  }

  /**
   * Locks this context, zeroes in-memory unlock secrets, and cancels an open `unlock()` prompt.
   * A `protect()` in progress still completes, but leaves the vault locked. Other contexts are
   * unaffected.
   */
  lock(): void {
    this.#connection.signal.throwIfAborted()
    this.#unlock.lock()
  }

  /**
   * Atomically removes every key and the vault header. Works in any state, including
   * locked or corrupted. Once bound to a protected vault, throws `replaced` rather than wipe a
   * different one, and `incompatible` for one that only a newer build can open. Keys that only a
   * newer build can read (`unreadable` in `list()`) go with the rest.
   */
  async wipe(): Promise<void> {
    const erased = await this.#unlock.wipe()
    this.#forgetOwn(erased?.methods ?? [])
    this.#changes.notify()
  }

  /**
   * Subscribes to best-effort, data-free change notifications across tabs and frames.
   * Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.#connection.signal.throwIfAborted()
    return this.#changes.subscribe(listener)
  }

  /**
   * Locks this context, zeroes in-memory secrets, cancels an open passkey prompt, aborts whatever
   * has not been committed, and closes the underlying database connection.
   */
  close(): void {
    this.#connection.close()
    this.#unlock.reset(this.#connection.signal.reason)
    this.#changes.close()
  }
}

function readOpenOptions(options: OpenOptions): Required<OpenOptions> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  for (const key of Object.keys(options)) {
    if (!['name', 'requireProtection', 'rpId'].includes(key)) {
      throw new TypeError(`Unknown open option: ${key}`)
    }
  }
  const {
    name = 'vault',
    requireProtection = false,
    rpId = globalThis.location?.hostname ?? '',
  } = options
  if (!isVaultName(name)) {
    throw new TypeError(
      `A vault name must be a well-formed string of 1 to ${MAX_VAULT_NAME_LENGTH} UTF-16 code units`,
    )
  }
  if (typeof requireProtection !== 'boolean') {
    throw new TypeError('requireProtection must be a boolean')
  }
  if (options.rpId !== undefined && !isRpId(rpId)) {
    throw new TypeError('rpId must be a domain name')
  }
  return { name, requireProtection, rpId }
}

/** A passkey keeps its private key to itself. */
async function sealNothing(): Promise<never> {
  throw new Error('A passkey has nothing to seal')
}

function readKeyRef(key: unknown): Fields {
  if (typeof key !== 'object' || key === null || Array.isArray(key)) {
    throw new TypeError('key must be an object')
  }
  return key as Fields
}

function methodId({ salt }: StoredUnlockMethod): string {
  return toBase64Url(salt)
}

function wipeRequest(request: UnlockRequest): void {
  if (request.type === 'password') wipeBytes(request.password)
}
