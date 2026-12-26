import { type Bytes, wipeBytes } from './bytes.js'
import { VaultError, webCryptoError } from './errors.js'
import { type KeyTypeName, keyType } from './key-types.js'
import { createProtectedHeader, PROTECTED_KIND, type UnlockSecret } from './protection.js'
import { parseKeyRecord, sameVault } from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import {
  type GeneratedWrappingKeyPair,
  generateWrappingKeyPair,
  sealHybrid,
  type WrappingPrivateKey,
} from './seal.js'
import {
  keepOrAddKeyRecord,
  listKeyRecords,
  putHeader,
  putKeyRecord,
  type StoredRecords,
} from './storage.js'
import type { KeyRecord, ProtectedHeader, UnprotectedHeader } from './types.js'
import type { Unlock } from './unlock.js'

/**
 * Atomically protects an empty or unprotected vault with its first unlock method: re-seals
 * every key to a fresh hybrid key pair outside any transaction, then commits the header and all keys
 * in one. The new vault gets the id `id`. Commits `key` with them, if the method comes with one, and
 * returns it as stored.
 */
export async function protectVault(
  unlock: Unlock,
  id: Bytes,
  secret: UnlockSecret,
  session: AbortSignal,
  key?: KeyRecord<KeyTypeName>,
): Promise<KeyRecord<KeyTypeName> | undefined> {
  const done = await untilUnchanged(MAX_ATTEMPTS, () => tryProtect(unlock, id, secret, key))
  if (!done) {
    throw new VaultError('unavailable', 'The vault kept changing while enabling protection')
  }
  unlock.adopt(done.header, done.privateKey, session)
  return done.key
}

interface Protected {
  readonly header: ProtectedHeader
  readonly privateKey: WrappingPrivateKey
  readonly key: KeyRecord<KeyTypeName> | undefined
}

async function tryProtect(
  unlock: Unlock,
  id: Bytes,
  secret: UnlockSecret,
  key: KeyRecord<KeyTypeName> | undefined,
): Promise<Protected | undefined> {
  const before = await unlock.transact('readonly', async (tx, header) => {
    if (header?.kind === PROTECTED_KIND) throw protectedError()
    return { header, ...(await listKeyRecords(tx)) }
  })

  const pair = await generatePair()
  let created: { header: ProtectedHeader; privateKey: WrappingPrivateKey }
  let resealed: KeyRecord[]
  try {
    resealed = before.header ? await resealAll(before, unlock, before.header, pair) : []
    created = await createProtectedHeader(secret, id, pair)
  } finally {
    wipeBytes(pair.mlKemSeed)
  }

  let committed: Protected | undefined
  try {
    committed = await unlock.transact('readwrite', async (tx, header) => {
      if (header?.kind === PROTECTED_KIND) throw protectedError()
      if (!sameVault(header, before.header)) return undefined
      const now = await listKeyRecords(tx)
      // This build never changes a record and derives its id from the key, so the same ids are the
      // same keys. What another writer edits meanwhile, it could as well edit right after.
      if (!sameKeys(now.keys, before.keys)) return undefined
      // A newer build may have rewritten one: never put the old version back over it.
      for (const value of now.values) parseKeyRecord(value, unlock.vaultName)
      putHeader(tx, created.header)
      for (const record of resealed) putKeyRecord(tx, record)
      return { ...created, key: key && (await keepOrAddKeyRecord(tx, key, unlock.vaultName)) }
    })
  } finally {
    if (!committed) wipeBytes(created.privateKey.mlKemSecretKey)
  }
  return committed
}

async function resealAll(
  { keys, values }: StoredRecords,
  unlock: Unlock,
  header: UnprotectedHeader,
  pair: GeneratedWrappingKeyPair,
): Promise<KeyRecord[]> {
  const open = unlock.openUnprotected(header)
  const seal = sealHybrid(pair.publicKey)
  const resealed: KeyRecord[] = []
  for (const [i, value] of values.entries()) {
    try {
      const record = parseKeyRecord(value, unlock.vaultName)
      const part = await keyType(record.type).reseal({ record, open }, seal)
      if (part) resealed.push({ ...record, ...part })
    } catch (error) {
      if (!(error instanceof VaultError)) throw error
      const message = `Key ${JSON.stringify(keys[i])} cannot be protected: ${error.message}`
      throw new VaultError(error.code, message, { cause: error })
    }
  }
  return resealed
}

async function generatePair(): Promise<GeneratedWrappingKeyPair> {
  try {
    return await generateWrappingKeyPair()
  } catch (cause) {
    throw webCryptoError('WebCrypto failed to generate wrapping keys', cause)
  }
}

function sameKeys(a: readonly IDBValidKey[], b: readonly IDBValidKey[]): boolean {
  return a.length === b.length && a.every((key, i) => indexedDB.cmp(key, b[i]) === 0)
}

export function protectedError(): VaultError {
  return new VaultError('protected', 'The vault is already protected')
}
