#!/usr/bin/env node
/**
 * Runs exhaustive TLC verification on all Quint specifications and enforces that:
 *   1. Model checking completes exhaustively with zero invariant violations (`0 states left on queue`).
 *   2. Every declared observation witness is actually observed (Quint's `--search-observations`
 *      exits 0 even when an observation is unreachable, so this runner strips ANSI codes,
 *      parses every line in the `Observations:` section case-insensitively, and rejects any
 *      unreachable, unparsed, missing, or unexpected observation, but for the ones listed as
 *      `unreachable` in a run with less to observe).
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const SPECS = [
  {
    file: '../../../specs/vault/connection.qnt',
    main: 'connection',
    observations: [
      'obsCoalescedReconnect',
      'obsBlockedThenLateSuccessClosed',
      'obsInFlightTxCommittedAfterClose',
      'obsTxAbortedAfterClose',
    ],
  },
  {
    file: '../../../specs/vault/adversary.qnt',
    main: 'adversary',
    observations: [
      'obsUnlockedWithSealedKey',
      'obsUnlockAskingForReplacedHeader',
      'obsRequireProtectionSeals',
      'obsPlantedHeaderPinned',
      'obsUnlockMethodsLost',
    ],
    unreachable: ['obsAddingUnlockMethodToReplacedHeader'],
  },
  {
    file: '../../../specs/vault/adversary.qnt',
    main: 'adversary_methods',
    observations: [
      'obsUnlockAskingForReplacedHeader',
      'obsPlantedHeaderPinned',
      'obsUnlockMethodsLost',
      'obsAddingUnlockMethodToReplacedHeader',
    ],
    // It has no keys.
    unreachable: ['obsUnlockedWithSealedKey', 'obsRequireProtectionSeals'],
  },
  {
    file: '../../../specs/vault/adversary.qnt',
    main: 'adversary_passkey_method',
    observations: [
      'obsUnlockedWithSealedKey',
      'obsUnlockAskingForReplacedHeader',
      'obsRequireProtectionSeals',
      'obsPlantedHeaderPinned',
      'obsUnlockMethodsLost',
      'obsAddingUnlockMethodToReplacedHeader',
    ],
  },
  {
    file: '../../../specs/vault/vault.qnt',
    main: 'vault',
    observations: [
      'obsBothTabsUnlocked',
      'obsBothKindsUnderProtection',
      'obsTabLeftOnReplacedVault',
    ],
    unreachable: ['obsSeveralUnlockMethods'],
  },
  {
    file: '../../../specs/vault/vault.qnt',
    main: 'vault_methods',
    observations: ['obsBothTabsUnlocked', 'obsTabLeftOnReplacedVault', 'obsSeveralUnlockMethods'],
    // It has no keys.
    unreachable: ['obsBothKindsUnderProtection'],
  },
  {
    file: '../../../specs/vault/vault.qnt',
    main: 'vault_passkey_method',
    observations: ['obsBothTabsUnlocked', 'obsSeveralUnlockMethods'],
    // It has no generated keys, and no second vault.
    unreachable: ['obsBothKindsUnderProtection', 'obsTabLeftOnReplacedVault'],
  },
]

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g')
const OBS_LINE_RE = /^(\S+)\s+was\s+(observed|not observed)$/i

let totalObserved = 0
for (const spec of SPECS) {
  const res = spawnSync(
    'pnpm',
    [
      'exec',
      'quint',
      'verify',
      '--backend=tlc',
      '--search-observations',
      `--main=${spec.main}`,
      spec.file,
    ],
    { cwd: pkgDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const stdoutText = (res.stdout ?? '').replace(ANSI_ESCAPE_RE, '')
  const rawOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  const output = rawOutput.replace(ANSI_ESCAPE_RE, '')
  if (res.status !== 0) {
    process.stderr.write(rawOutput)
    console.error(`[FAIL] ${spec.file} exited with status ${res.status ?? 1}`)
    process.exit(res.status ?? 1)
  }

  if (!output.includes('Model checking completed. No error has been found.')) {
    process.stderr.write(rawOutput)
    console.error(`[FAIL] ${spec.file}: missing exhaustive TLC completion marker`)
    process.exit(1)
  }
  const statesMatch = output.match(
    /(\d+) states generated, (\d+) distinct states found, 0 states left on queue\./,
  )
  if (!statesMatch) {
    process.stderr.write(rawOutput)
    console.error(
      `[FAIL] ${spec.file}: TLC did not exhaust queue (expected 0 states left on queue)`,
    )
    process.exit(1)
  }

  const obsParts = stdoutText.split(/^Observations:\r?\n/m)
  if (obsParts.length !== 2) {
    process.stderr.write(rawOutput)
    console.error(
      `[FAIL] ${spec.file}: expected exactly one 'Observations:' section in TLC output (found ${obsParts.length - 1})`,
    )
    process.exit(1)
  }

  const obsBlock = obsParts[1] ?? ''
  const observed = new Set()
  for (const rawLine of obsBlock.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = line.match(OBS_LINE_RE)
    if (!match) {
      process.stderr.write(rawOutput)
      console.error(`[FAIL] ${spec.file}: unexpected line in Observations section: ${line}`)
      process.exit(1)
    }
    const [, name, verdict] = match
    if ((verdict.toLowerCase() === 'observed') === (spec.unreachable ?? []).includes(name)) {
      process.stderr.write(rawOutput)
      console.error(`[FAIL] ${spec.file}: not as expected: ${line}`)
      process.exit(1)
    }
    if (observed.has(name)) {
      console.error(`[FAIL] ${spec.file}: duplicate observation '${name}'`)
      process.exit(1)
    }
    if (verdict.toLowerCase() === 'observed') observed.add(name)
  }

  for (const expected of spec.observations) {
    if (!observed.has(expected)) {
      process.stderr.write(rawOutput)
      console.error(`[FAIL] ${spec.file}: expected observation '${expected}' was not reported`)
      process.exit(1)
    }
  }
  if (observed.size !== spec.observations.length) {
    process.stderr.write(rawOutput)
    console.error(
      `[FAIL] ${spec.file}: observed ${observed.size} witnesses, expected ${spec.observations.length}`,
    )
    process.exit(1)
  }

  totalObserved += observed.size
  console.log(
    `[ok] ${spec.file} (${spec.main}): ${statesMatch[2]} distinct states (${statesMatch[1]} generated, 0 left on queue), ${observed.size}/${spec.observations.length} observations witnessed`,
  )
}

console.log(
  `All ${SPECS.length} Quint models exhaustively verified (${totalObserved} observations).`,
)
