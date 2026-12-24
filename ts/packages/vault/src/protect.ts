import { equalBytes, isBytes, wipeBytes } from './bytes.js'
import { type Connection, closedError } from './connection.js'
import { FORMAT_VERSION } from './db.js'
import { VaultError } from './errors.js'
import { type KeyTypeName, keyType } from './key-types.js'
import { protectWrappingKey, type UnlockProtection, type UnlockSecret } from './protection.js'
import { corrupted } from './readers.js'
import { parseKeyRecord } from './records.js'
import { MAX_ATTEMPTS, untilUnchanged } from './retry.js'
import {
  createSealBatchContext,
  createUnsealBatchContext,
  equalWrappingPublicKey,
  generateWrappingKeyPair,
  type WrappingPrivateKey,
  type WrappingPublicKey,
} from './seal.js'
import {
  KEYS_STORE,
  listAllKeyRecords,
  META_STORE,
  putHeader,
  putKeyRecord,
  readHeader,
} from './storage.js'
import type { HeaderRecord, KeyRecord, ResealBatch } from './types.js'
import type { Unlock } from './unlock.js'

type ProtectedHeaderRecord = HeaderRecord & { readonly protection: UnlockProtection }

// Bounded concurrency for batch re-sealing avoids unbounded WebCrypto / buffer spikes on large vaults.
const RESEAL_BATCH_SIZE = 8

/**
 * Atomically upgrades an empty or unprotected vault to passkey protection.
 * Generates a fresh hybrid wrapping key pair (P-256 + ML-KEM-768), re-seals every sealed key
 * outside any transaction, and commits the new header plus all re-sealed keys in one ACID transaction.
 */
export async function protectVault(
  connection: Connection,
  unlock: Unlock,
  secret: UnlockSecret,
  startLockEpoch: number,
): Promise<void> {
  const written = await untilUnchanged(MAX_ATTEMPTS, () => tryProtect(connection, unlock, secret))
  if (!written) {
    throw new VaultError('unavailable', 'The vault kept changing while enabling protection')
  }
  if (connection.closed) {
    wipeBytes(written.privateKey.mlKemSeed)
    throw closedError()
  }
  unlock.hold(written.header, written.privateKey, startLockEpoch)
}

async function tryProtect(
  connection: Connection,
  unlock: Unlock,
  secret: UnlockSecret,
): Promise<{ header: ProtectedHeaderRecord; privateKey: WrappingPrivateKey } | undefined> {
  const read = await connection.transact([META_STORE, KEYS_STORE], 'readonly', async (tx) => {
    const header = await readHeader(tx)
    const records = await listAllKeyRecords(tx)
    return { header, ...records }
  })
  unlock.see(read.header)
  if (read.header && read.header.protection.kind !== 'none') throw protectedError()
  const records = read.values.map(parseKeyRecord)

  let wrapping: Awaited<ReturnType<typeof generateWrappingKeyPair>>
  try {
    wrapping = await generateWrappingKeyPair(true)
  } catch (cause) {
    throw new VaultError('unavailable', 'WebCrypto failed to generate wrapping keys', { cause })
  }
  let protectedKey: { protection: UnlockProtection; privateKey: WrappingPrivateKey }
  let resealed: KeyRecord<KeyTypeName>[]
  try {
    resealed = await resealAll(records, read.header, unlock, wrapping.publicKey)
    protectedKey = await protectWrappingKey(
      secret,
      FORMAT_VERSION,
      wrapping.publicKey,
      wrapping.p256PrivateKey,
      wrapping.mlKemSeed,
    )
  } finally {
    wrapping.erase()
  }

  const header: ProtectedHeaderRecord = {
    v: FORMAT_VERSION,
    wrappingPublicKey: wrapping.publicKey,
    protection: protectedKey.protection,
  }

  let outcome:
    | { readonly status: 'written' }
    | { readonly status: 'protected'; readonly header: HeaderRecord }
    | { readonly status: 'changed' }
  try {
    outcome = await connection.transact([META_STORE, KEYS_STORE], 'readwrite', async (tx) => {
      const current = await readHeader(tx)
      if (current && current.protection.kind !== 'none') {
        return { status: 'protected' as const, header: current }
      }
      const currentRecords = await listAllKeyRecords(tx)
      if (!sameHeader(current, read.header) || !sameSnapshot(currentRecords, read)) {
        return { status: 'changed' as const }
      }
      putHeader(tx, header)
      for (const record of resealed) putKeyRecord(tx, record)
      return { status: 'written' as const }
    })
  } catch (error) {
    wipeBytes(protectedKey.privateKey.mlKemSeed)
    throw error
  }

  if (outcome.status === 'written') {
    return { header, privateKey: protectedKey.privateKey }
  }
  wipeBytes(protectedKey.privateKey.mlKemSeed)
  if (outcome.status === 'protected') {
    unlock.see(outcome.header)
    throw protectedError()
  }
  return undefined
}

async function resealAll(
  records: KeyRecord<KeyTypeName>[],
  header: HeaderRecord | undefined,
  unlock: Unlock,
  wrappingPublicKey: WrappingPublicKey,
): Promise<KeyRecord<KeyTypeName>[]> {
  if (!header) return []
  // Pre-expand the old decapsulation key once (also verifying 0-key unprotected headers fail closed on corruption).
  const lease = await unlock.wrappingPrivateKey(header)
  let unsealCtx: ReturnType<typeof createUnsealBatchContext> | undefined
  let sealCtx: Awaited<ReturnType<typeof createSealBatchContext>> | undefined
  try {
    try {
      unsealCtx = createUnsealBatchContext(lease, header.wrappingPublicKey)
    } catch (cause) {
      throw corrupted('header.protection does not match header.wrappingPublicKey', cause)
    }
    if (records.length === 0) return []
    sealCtx = await createSealBatchContext(wrappingPublicKey)
    const batch: ResealBatch = { unseal: unsealCtx, seal: sealCtx }
    const out: KeyRecord<KeyTypeName>[] = []
    for (let i = 0; i < records.length; i += RESEAL_BATCH_SIZE) {
      const slice = records.slice(i, i + RESEAL_BATCH_SIZE)
      const parts = await Promise.all(
        slice.map(async (record) => {
          const stored = {
            record,
            header,
            wrappingPrivateKey: () => unlock.wrappingPrivateKey(header),
          }
          const part = await keyType(record.type).reseal(stored, wrappingPublicKey, batch)
          return part === undefined ? undefined : { ...record, ...part }
        }),
      )
      for (const item of parts) {
        if (item !== undefined) out.push(item)
      }
    }
    return out
  } catch (cause) {
    if (cause instanceof VaultError) throw cause
    throw new VaultError('unavailable', 'Failed to re-seal vault keys', { cause })
  } finally {
    sealCtx?.release()
    unsealCtx?.release()
    lease.release()
  }
}

function sameHeader(a: HeaderRecord | undefined, b: HeaderRecord | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.protection.kind === b.protection.kind &&
    equalWrappingPublicKey(a.wrappingPublicKey, b.wrappingPublicKey)
  )
}

function sameSnapshot(
  current: { readonly keys: IDBValidKey[]; readonly values: unknown[] },
  previous: { readonly keys: IDBValidKey[]; readonly values: unknown[] },
): boolean {
  if (current.keys.length !== previous.keys.length) return false
  for (let i = 0; i < current.keys.length; i++) {
    if (indexedDB.cmp(current.keys[i], previous.keys[i]) !== 0) return false
    if (!sameRecordIdentity(current.values[i], previous.values[i])) return false
  }
  return true
}

function sameRecordIdentity(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  if (
    ra.v !== rb.v ||
    ra.scope !== rb.scope ||
    ra.id !== rb.id ||
    ra.type !== rb.type ||
    ra.createdAt !== rb.createdAt ||
    ra.label !== rb.label
  ) {
    return false
  }
  return isBytes(ra.publicKey) && isBytes(rb.publicKey) && equalBytes(ra.publicKey, rb.publicKey)
}

function protectedError(): VaultError {
  return new VaultError('protected', 'The vault is already protected')
}
