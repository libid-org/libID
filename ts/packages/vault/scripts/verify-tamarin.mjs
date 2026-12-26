#!/usr/bin/env node
/**
 * Runs Tamarin Prover on `@libid/vault`'s symbolic cryptographic & stateful protocol model
 * (`formal/vault/crypto.spthy`) and on those of its passwords and passkeys (`password.spthy`,
 * `passkey.spthy`), and strictly verifies that:
 *   1. Zero well-formedness, derivation-check, or subterm-convergence warnings occur (`--quit-on-warning`).
 *   2. Every expected lemma (14 crypto theorems + 9 reachability witnesses + 6 linear lifecycle
 *      theorems = 29 lemmas, 7 on passwords, and 6 on passkeys) is present, uniquely matched with its expected quantifier kind, and `verified`.
 *   3. No unexpected, unparsed, falsified, or incomplete lemmas appear.
 *   4. With the lock id left out of either place it is in, `passkey.spthy` finds the attack.
 *
 * Uses local `tamarin-prover` on PATH when installed; otherwise falls back to
 * `TAMARIN_IMAGE` (default: the one pinned below) via `podman` or `docker`.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const specDir = fileURLToPath(new URL('../../../../formal/vault', import.meta.url))
const PINNED_IMAGE =
  'docker.io/protocolresearch/tamarin@sha256:03a96e6710c4644c2628e46b80c9716e58427bbe6fccd4a207af8cba9859d403'
const DEFAULT_IMAGE = process.env.TAMARIN_IMAGE ?? PINNED_IMAGE

const CRYPTO_LEMMAS = [
  // Cryptographic security theorems (`all-traces`, ordered for `[reuse]`)
  { name: 'unprot_key_identifies_lock_epoch', kind: 'all-traces' },
  { name: 'secrecy_prf_secret', kind: 'all-traces' },
  { name: 'secrecy_unprot_key', kind: 'all-traces' },
  { name: 'secrecy_wrapping_mlkem_seed_under_classical_break', kind: 'all-traces' },
  { name: 'secrecy_wrapping_p256_sk_under_pq_break', kind: 'all-traces' },
  { name: 'secrecy_sealed_pq_shared_secret', kind: 'all-traces' },
  { name: 'secrecy_sealed_ephemeral_dh', kind: 'all-traces' },
  { name: 'secrecy_sealed_ecdh_shared_secret', kind: 'all-traces' },
  { name: 'header_aad_authenticity', kind: 'all-traces' },
  { name: 'secrecy_post_upgrade_key_hybrid', kind: 'all-traces' },
  { name: 'secrecy_preupgrade_key_scoped', kind: 'all-traces' },
  { name: 'secrecy_resealed_preupgrade_key_hybrid', kind: 'all-traces' },
  { name: 'key_substitution_resistance', kind: 'all-traces' },
  { name: 'key_metadata_aad_integrity', kind: 'all-traces' },
  // Non-vacuity reachability witnesses (`exists-trace`)
  { name: 'reach_unlock_header', kind: 'exists-trace' },
  { name: 'reach_unlock_added_method', kind: 'exists-trace' },
  { name: 'reach_resealed_key_sign_no_label', kind: 'exists-trace' },
  { name: 'reach_post_upgrade_key_sign_tagged_label', kind: 'exists-trace' },
  { name: 'reach_classical_compromise', kind: 'exists-trace' },
  { name: 'reach_pq_compromise', kind: 'exists-trace' },
  { name: 'reach_both_halves_break_recovers_key', kind: 'exists-trace' },
  { name: 'reach_prf_leak_recovers_key', kind: 'exists-trace' },
  { name: 'reach_wipe_unprotected_and_reprotect', kind: 'exists-trace' },
  // Authoritative linear lifecycle theorems (`all-traces`, zero lifecycle restrictions)
  { name: 'protected_phase_locked_until_wipe', kind: 'all-traces' },
  { name: 'rotation_never_reused_after_wipe', kind: 'all-traces' },
  { name: 'no_downgrade_without_wipe', kind: 'all-traces' },
  { name: 'no_double_protect_without_wipe', kind: 'all-traces' },
  { name: 'no_keygen_under_wiped_rotation', kind: 'all-traces' },
  { name: 'no_reseal_after_protect_commit', kind: 'all-traces' },
]

const PASSWORD_LEMMAS = [
  { name: 'secrecy_password', kind: 'all-traces' },
  { name: 'secrecy_browser_key', kind: 'all-traces' },
  { name: 'password_needs_browser_key_too', kind: 'all-traces' },
  { name: 'unlocked_lock_is_the_users', kind: 'all-traces' },
  { name: 'reach_unlock', kind: 'exists-trace' },
  { name: 'reach_both_leaks_open_the_lock', kind: 'exists-trace' },
  { name: 'reach_known_password_plants_lock', kind: 'exists-trace' },
]

const PASSKEY_LEMMAS = [
  { name: 'secrecy_passkey_and_password', kind: 'all-traces' },
  { name: 'secrecy_private_key', kind: 'all-traces' },
  { name: 'unlocked_lock_is_the_users', kind: 'all-traces' },
  { name: 'reach_unlock_added_passkey', kind: 'exists-trace' },
  { name: 'reach_one_passkey_opens_two_locks', kind: 'exists-trace' },
  { name: 'reach_leak_opens_its_lock', kind: 'exists-trace' },
]

/** What each `#ifdef` of a model leaves out, and the lemma that must not hold then. */
const BROKEN_VARIANTS = [
  ['passkey.spthy', 'PRF_INPUT_WITHOUT_LOCK', 'secrecy_private_key'],
  ['passkey.spthy', 'AAD_WITHOUT_LOCK', 'secrecy_private_key'],
]

// `--quit-on-warning` fails immediately on any well-formedness, derivation, or soundness warning.
// SEQDFS stops on the first witness for `exists-trace` without spawning parallel branches
// on impossible adversary encryption paths; for `all-traces`, Tamarin still exhaustively
// closes every branch before reporting `verified`.
const TAMARIN_ARGS = ['--quit-on-warning', '--stop-on-trace=SEQDFS', '--derivcheck-timeout=30']

function hasCommand(cmd, args = ['--version']) {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0
}

function hasContainerImage(runtime, image) {
  const args = runtime === 'podman' ? ['image', 'exists', image] : ['image', 'inspect', image]
  return spawnSync(runtime, args, { stdio: 'ignore' }).status === 0
}

function resolveRunner() {
  if (hasCommand('tamarin-prover')) {
    return (file, args) =>
      spawnSync('tamarin-prover', [...TAMARIN_ARGS, ...args, file], {
        cwd: specDir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
  }
  for (const runtime of ['podman', 'docker']) {
    if (hasCommand(runtime) && hasContainerImage(runtime, DEFAULT_IMAGE)) {
      return (file, args) => {
        const containerArgs = ['run', '--rm', '--init', '--memory=2g']
        if (runtime === 'podman') {
          containerArgs.push('--timeout=180', '--stop-timeout=1')
        }
        containerArgs.push(
          '--entrypoint',
          'tamarin-prover',
          '-v',
          `${specDir}:/work:ro`,
          '-w',
          '/work',
          DEFAULT_IMAGE,
          ...TAMARIN_ARGS,
          ...args,
          file,
        )
        return spawnSync(runtime, containerArgs, {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        })
      }
    }
  }
  console.error(
    `[FAIL] No Tamarin Prover runner found. Install 'tamarin-prover' on PATH or pull '${DEFAULT_IMAGE}' (or set TAMARIN_IMAGE).`,
  )
  process.exit(1)
}

const runTamarin = resolveRunner()
verify('crypto.spthy', CRYPTO_LEMMAS)
verify('password.spthy', PASSWORD_LEMMAS)
verify('passkey.spthy', PASSKEY_LEMMAS)
for (const variant of BROKEN_VARIANTS) expectFalsified(...variant)

function expectFalsified(file, variant, lemma) {
  const { stdoutText, output } = run(file, [`--prove=${lemma}`, `-D=${variant}`])
  const status = readSummary(file, stdoutText, output).get(lemma)?.status
  if (status !== 'falsified - found trace') {
    process.stderr.write(output)
    console.error(`[FAIL] ${file} lemma '${lemma}' is not falsified with ${variant}: ${status}`)
    process.exit(1)
  }
  console.log(`[ok] ${file}: '${lemma}' fails with ${variant}, as it should.`)
}

/** Runs Tamarin on `file`, and exits if that fails or warns. */
function run(file, args) {
  const res = runTamarin(file, args)
  const stdoutText = res.stdout ?? ''
  const output = `${stdoutText}\n${res.stderr ?? ''}`

  if (res.status !== 0) {
    process.stderr.write(output)
    console.error(`[FAIL] ${file} exited with status ${res.status ?? 1}`)
    process.exit(res.status ?? 1)
  }

  if (
    /WARNING:\s+(?:the following wellformedness checks failed|\d+\s+wellformedness check)/i.test(
      output,
    )
  ) {
    process.stderr.write(output)
    console.error(`[FAIL] ${file} reported Tamarin well-formedness warnings`)
    process.exit(1)
  }
  return { stdoutText, output }
}

function verify(file, expectedLemmas) {
  const { stdoutText, output } = run(file, ['--prove'])
  const seen = readSummary(file, stdoutText, output)

  for (const [name, info] of seen) {
    if (info.status !== 'verified') {
      process.stderr.write(output)
      console.error(`[FAIL] ${file} lemma '${name}' (${info.kind}): ${info.status}`)
      process.exit(1)
    }
  }

  for (const expected of expectedLemmas) {
    const actual = seen.get(expected.name)
    if (!actual) {
      process.stderr.write(output)
      console.error(`[FAIL] ${file} missing expected lemma '${expected.name}'`)
      process.exit(1)
    }
    if (actual.kind !== expected.kind) {
      console.error(
        `[FAIL] ${file} lemma '${expected.name}' has kind '${actual.kind}', expected '${expected.kind}'`,
      )
      process.exit(1)
    }
  }

  if (seen.size !== expectedLemmas.length) {
    console.error(`[FAIL] ${file} verified ${seen.size} lemmas, expected ${expectedLemmas.length}`)
    process.exit(1)
  }

  const witnessCount = expectedLemmas.filter((l) => l.kind === 'exists-trace').length
  const theoremCount = expectedLemmas.filter((l) => l.kind === 'all-traces').length
  console.log(
    `[ok] ${file}: ${seen.size}/${expectedLemmas.length} Tamarin lemmas verified (${witnessCount} reachability witnesses + ${theoremCount} security theorems).`,
  )
}

/** Lemmas by name, from Tamarin's summary. */
function readSummary(file, stdoutText, output) {
  const summaryParts = stdoutText.split('summary of summaries:')
  if (summaryParts.length !== 2) {
    process.stderr.write(output)
    console.error(
      `[FAIL] ${file} expected exactly one Tamarin summary section (found ${summaryParts.length - 1})`,
    )
    process.exit(1)
  }

  const summaryTail = summaryParts[1] ?? ''
  const summaryLines = summaryTail.split(/\r?\n/)
  const lemmaRe =
    /^([A-Za-z0-9_]+)\s+\((all-traces|exists-trace)\):\s+(verified|falsified - (?:found trace|no trace found)|analysis incomplete)\s+\(\d+\s+steps?\)$/
  const seen = new Map()
  for (const rawLine of summaryLines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^=+$/.test(line)) break
    if (line.startsWith('analyzed:') || line.startsWith('processing time:')) continue
    const match = line.match(lemmaRe)
    if (!match) {
      process.stderr.write(output)
      console.error(`[FAIL] ${file} unparsed summary entry: ${line}`)
      process.exit(1)
    }
    const [, name, kind, status] = match
    if (seen.has(name)) {
      console.error(`[FAIL] ${file} reported duplicate lemma '${name}'`)
      process.exit(1)
    }
    seen.set(name, { kind, status })
  }
  return seen
}
