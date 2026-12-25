import { wipeBytes } from './bytes.js'
import { FORMAT_VERSION } from './db.js'
import { VaultError, webCryptoError } from './errors.js'
import { keyType } from './key-types.js'
import { createProtectedHeader, UNLOCK_KIND, type UnlockSecret } from './protection.js'
import { parseKeyRecord, sameHeader } from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import {
  type GeneratedWrappingKeyPair,
  generateWrappingKeyPair,
  sealHybrid,
  type WrappingPrivateKey,
} from './seal.js'
import {
  listKeyRecords,
  listRecordKeys,
  putHeader,
  putKeyRecord,
  type StoredRecords,
} from './storage.js'
import type { HeaderRecord, KeyRecord, ProtectedHeader } from './types.js'
import type { Unlock } from './unlock.js'

/**
 * Atomically upgrades an empty or unprotected vault to passkey protection: re-seals every key to a
 * fresh hybrid key pair outside any transaction, then commits the header and all keys in one.
 */
export async function protectVault(
  unlock: Unlock,
  secret: UnlockSecret,
  session: AbortSignal,
): Promise<void> {
  const done = await untilUnchanged(MAX_ATTEMPTS, () => tryProtect(unlock, secret))
  if (!done) {
    throw new VaultError('unavailable', 'The vault kept changing while enabling protection')
  }
  unlock.adopt(done.header, done.privateKey, session)
}

async function tryProtect(
  unlock: Unlock,
  secret: UnlockSecret,
): Promise<{ header: ProtectedHeader; privateKey: WrappingPrivateKey } | undefined> {
  const before = await unlock.transact('readonly', async (tx, header) => {
    if (header?.kind === UNLOCK_KIND) throw protectedError()
    return { header, ...(await listKeyRecords(tx)) }
  })

  const pair = await generatePair()
  let created: { header: ProtectedHeader; privateKey: WrappingPrivateKey }
  let resealed: KeyRecord[]
  try {
    resealed = before.header ? await resealAll(before, before.header, unlock, pair) : []
    created = await createProtectedHeader(secret, FORMAT_VERSION, pair)
  } finally {
    wipeBytes(pair.mlKemSeed)
  }

  let committed = false
  try {
    committed = await unlock.transact('readwrite', async (tx, header) => {
      if (header?.kind === UNLOCK_KIND) throw protectedError()
      // Vault never changes a record and derives its id from the key, so the same ids are the same
      // keys. What another writer edits meanwhile, it could as well edit right after.
      if (!sameHeader(header, before.header)) return false
      if (!sameKeys(await listRecordKeys(tx), before.keys)) return false
      putHeader(tx, created.header)
      for (const record of resealed) putKeyRecord(tx, record)
      return true
    })
  } finally {
    if (!committed) wipeBytes(created.privateKey.mlKemSecretKey)
  }
  return committed ? created : undefined
}

async function resealAll(
  { keys, values }: StoredRecords,
  header: HeaderRecord,
  unlock: Unlock,
  pair: GeneratedWrappingKeyPair,
): Promise<KeyRecord[]> {
  const open = unlock.openFor(header)
  const seal = sealHybrid(pair.publicKey)
  const resealed: KeyRecord[] = []
  for (const [i, value] of values.entries()) {
    try {
      const record = parseKeyRecord(value)
      const part = await keyType(record.type).reseal({ record, open }, seal)
      if (part) resealed.push({ ...record, ...part })
    } catch (error) {
      if (!(error instanceof VaultError)) throw error
      // The record may be in any scope, so say which one it is.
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
