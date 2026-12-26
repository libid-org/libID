# Vault design notes

What `@libid/vault` guarantees, stores, and does is the
[Vault specification](../../../../specs/vault.md). These notes are about this
package: tests, how to run the formal models, dependencies, rejected
alternatives, and known limits. Section numbers (§) are the specification's.

## Tests

[`src/format.test.ts`](../src/format.test.ts) opens locks kept in a file, and
compares what this build writes with them, so that the storage format does not
change by accident (§2.4).

| Guarantee against | Tests |
|---|---|
| Offline copy of browser profile or disk (including harvest-now-decrypt-later quantum adversary) (unprotected) | [`src/storage.test.ts`](../src/storage.test.ts) |
| Offline copy of browser profile or disk (including harvest-now-decrypt-later quantum adversary) (protected) | [`src/protection.test.ts`](../src/protection.test.ts), [`e2e/passkey.spec.ts`](../e2e/passkey.spec.ts) |
| Storage writer (same-origin script or profile editor) adds, modifies, swaps, or deletes records | [`src/storage.test.ts`](../src/storage.test.ts), [`src/protection.test.ts`](../src/protection.test.ts), [`src/passkey.test.ts`](../src/passkey.test.ts), [`e2e/vault.spec.ts`](../e2e/vault.spec.ts), [`e2e/passkey.spec.ts`](../e2e/passkey.spec.ts), [`adversary.qnt`](../../../../formal/vault/adversary.qnt) |
| Malicious same-origin script or untrusted subdomain (unprotected) | [`src/vault.test.ts`](../src/vault.test.ts) |
| Malicious same-origin script or untrusted subdomain (protected) | [`src/unlock.ts`](../src/unlock.ts), [`src/protection.test.ts`](../src/protection.test.ts) |
| Lost unlock passkey or forgotten password (protected) | [`src/protection.test.ts`](../src/protection.test.ts) |
| Lost, deleted, or replaced passkey key | [`src/passkey.test.ts`](../src/passkey.test.ts) |
| Secrets in memory | [`src/seal.ts`](../src/seal.ts), [`src/wiping.test.ts`](../src/wiping.test.ts), [`src/protection.test.ts`](../src/protection.test.ts) |
| Crash or tab close mid-operation | [`e2e/crash.spec.ts`](../e2e/crash.spec.ts) |

## Formal models

CI does not run them, as they check the models in
[`formal/vault/`](../../../../formal/vault/) and not the code. Run them after
changing one: `pnpm spec:test`, `spec:run`, `spec:verify` (about five minutes,
needs Java 21), and `spec:crypto` (about half a minute, needs Tamarin or its
container image).

### Quint

The state spaces of `adversary.qnt` and `vault.qnt` are finite because ids are
reused once nothing refers to them, which bounds what exists at one moment rather than how long it
runs: two header ids, and in `vault.qnt` one generated key next to an external
passkey that either tab may add, alone or with `protect()`, or, in a run of its
own, up to two unlock methods and no keys. A third run of each adds that passkey
as a key and an unlock method at once, next to another method, with a single
header id. `pnpm spec:run` simulates larger bounds of these two at random.
`connection.qnt` covers two calls and up to three attempts to open the database.
The specs model the code by hand:
[`src/concurrency.test.ts`](../src/concurrency.test.ts) and
[`src/protection.test.ts`](../src/protection.test.ts) test the same
interleavings against the code itself.

### Tamarin

The hybrid post-quantum sealing envelope
(`ECDH P-256 + ML-KEM-768 -> Dual-PRF HKDF-SHA-256 -> AES-256-GCM`), WebAuthn
PRF domain-separated dual-KEK wrapping, the browser-held key of unprotected
locks, header & key metadata AAD binding (both absent and tagged optional
labels), active storage-read re-sealing during `protect()`, post-sign
key-substitution verification, and an authoritative linear lock lifecycle
(`'empty' -> 'unprot' -> 'migrating' -> 'prot' -> 'empty'` via a single
injective `LockState` fact, with **zero lifecycle restrictions** — only
`restriction Equality`) are formally proved in one
[Tamarin Prover 1.13](https://tamarin-prover.com/) model
([`crypto.spthy`](../../../../formal/vault/crypto.spthy), checked by
`pnpm spec:crypto` via [`verify-tamarin.mjs`](../scripts/verify-tamarin.mjs)
with `--quit-on-warning` and full derivation checks) under an active Dolev-Yao
IndexedDB storage adversary with `Unlock_Oracle`, `Sign_Oracle`,
`Storage_Reseal_Key`, and per-epoch / per-rotation compromise oracles. It treats
the secret of every unlock method as random bytes; a second, small model
([`password.spthy`](../../../../formal/vault/password.spthy)) shows what a
password needs for that:

| Category | Verified Lemmas (`29/29` and `7/7`, zero well-formedness/derivation warnings) |
|---|---|
| **Non-vacuity reachability witnesses** (`9` `exists-trace`) | `reach_unlock_header`, `reach_unlock_added_method`, `reach_resealed_key_sign_no_label`, `reach_post_upgrade_key_sign_tagged_label`, `reach_classical_compromise`, `reach_pq_compromise`, `reach_both_halves_break_recovers_key`, `reach_prf_leak_recovers_key`, `reach_wipe_unprotected_and_reprotect`. Confirms honest unlock, active storage-read re-seal + sign (`no_label`), post-upgrade lock-free keygen + sign (`tagged_label`), legitimate post-wipe unprotected generation + independent re-protection, and key recovery when both halves or the PRF secret leak. |
| **Authoritative linear lifecycle safety** (`6` `all-traces`, zero lifecycle restrictions) | `protected_phase_locked_until_wipe`, `rotation_never_reused_after_wipe`, `no_downgrade_without_wipe`, `no_double_protect_without_wipe`, `no_keygen_under_wiped_rotation`, `no_reseal_after_protect_commit`. Proved directly from the injective `LockState` multiset transitions: no unprotected generation or second protection without an intervening `wipe()`, no key generation under a wiped rotation, and no re-sealing after `protect()` commits. |
| **Hybrid PQ/classical secrecy & per-key rotation isolation** (`11` `all-traces`) | `unprot_key_identifies_lock_epoch`, `secrecy_prf_secret`, `secrecy_unprot_key`, `secrecy_wrapping_mlkem_seed_under_classical_break`, `secrecy_wrapping_p256_sk_under_pq_break`, `secrecy_sealed_pq_shared_secret`, `secrecy_sealed_ephemeral_dh`, `secrecy_sealed_ecdh_shared_secret`, `secrecy_post_upgrade_key_hybrid`, `secrecy_preupgrade_key_scoped`, `secrecy_resealed_preupgrade_key_hybrid`. Proves: (a) quantum break of classical P-256 + `KEK_p256` + per-key ephemeral ECDH never exposes `mlKemSeed`, `pq_ss`, or any sealed key; (b) break of ML-KEM-768 + `KEK_mlkem` + `pq_ss` never exposes `p256PrivateKey`, `ecdh_ss`, or any sealed key; (c) leaking pre-upgrade unprotected keys never exposes post-upgrade keys (`protect()` rotation forward secrecy); and (d) compromise is scoped strictly to a key's own unprotected epoch or a rotation that actually sealed that key. |
| **Authenticity, AAD integrity & key-substitution resistance** (`3` `all-traces`) | `header_aad_authenticity` (an unlock method opens only the lock it was set up for, by `protect()` or `addUnlockMethod()`, unless a method's secret or both halves compromised), `key_substitution_resistance` (unconditional `sk_rec = sk_h` for protected-session signatures via post-sign verification against `record.publicKey`), and `key_metadata_aad_integrity` (any protected-session signature under an honest key's `publicKey` authenticates exact `vault`, `id`, `type`, `createdAt`, and optional `label`, discharging only if that key's own unprotected epoch or a rotation that actually sealed it was compromised). |
| **Passwords** (`password.spthy`: `4` `all-traces`, `3` `exists-trace`) | `secrecy_password`, `secrecy_browser_key`, `password_needs_browser_key_too` (the lock stays closed while either the password or the browser-held key is secret), and `unlocked_lock_is_the_users` (what a password unlocks was set up with it, whatever storage holds, unless someone else knows it). Witnesses: `reach_unlock`, `reach_both_leaks_open_the_lock`, `reach_known_password_plants_lock`. |

**Model boundary (matching §1.2):** `Unlock_Oracle`, `Sign_Oracle`, and
`Storage_Reseal_Key` all consume active Dolev-Yao storage inputs (`In(...)`).
`Sign_Oracle` models protected-session signing (`!UnlockedSession` established
via `Unlock_Oracle`); unprotected-mode signing is not modeled separately because
its key resides in the browser profile per §1.2, though it runs the same
`keyAad` + post-sign verification path in `src/key-types/sealed.ts`.
`Generate_Key_Protected` seals to the lock's own public key; that the code
never seals to any but the pinned header, which is the lock's own once
`unlock()` has succeeded, is what
[`adversary.qnt`](../../../../formal/vault/adversary.qnt) checks, and
`header_aad_authenticity` here justifies its assumption that a storage writer
cannot set up an unlock method the user's passkey opens;
`unlocked_lock_is_the_users` does so for a password.

## Dependencies

Three pinned packages from the `@noble` suite, with no dependencies outside it.
`@noble/hashes` and `@noble/curves` are independently audited;
`@noble/post-quantum@0.8.0` is currently self-audited only (not yet
independently audited):

- `@noble/hashes@2.5.0`: synchronous SHA-256 for deterministic `keyId()`,
  `rpIdHash`, and WebAuthn challenges before prompts (preserving user gestures),
  and Argon2id, absent from WebCrypto.
- `@noble/curves@2.5.0`: `secp256k1` (absent from WebCrypto), strict RFC 8032
  `ed25519` verification (avoiding WebKit's verify crash), and P-256 point
  validation / ECDSA public-key recovery (avoiding WebKit's off-curve raw import
  quirk).
- `@noble/post-quantum@0.8.0`: FIPS 203 `ml_kem768` (hybrid storage sealing,
  paired with classical WebCrypto P-256) and FIPS 204 `ml_dsa65` (post-quantum
  signatures), absent from WebCrypto.

## Alternatives considered

| Topic | Chosen | Rejected | Reason & Trade-off |
|---|---|---|---|
| **Language** | Pure TypeScript (`WebCrypto` + `@noble/*`) | Rust compiled to WASM (`wasm-bindgen`) | Keeps `P-256`, `AES-256-GCM`, `Ed25519`, and `HKDF` keys as browser non-extractable `CryptoKey`s (WASM linear memory is readable from same-origin JS anyway), avoids `.wasm` loading / `wasm-unsafe-eval` CSP friction, and fits `libID`'s pure-TS workspace. Trade-off: JS memory zeroization is best-effort rather than deterministic `zeroize`. |
| **Protected storage sealing** | Hybrid `ECDH P-256 + ML-KEM-768` | Pure P-256 ECIES; or symmetric key + staging queue | Pure P-256 is vulnerable to harvest-now-decrypt-later quantum attacks on stored `ml-dsa-65` keys. A symmetric-only key cannot seal new keys while locked without an unencrypted or differently keyed staging area. Hybrid KEM gives quantum resistance + classical hardening + lock-free generation; trade-off is ~1.1 KB per key ciphertext and re-sealing on `protect()`. |
| **secp256k1 digest & recovery** | Default SHA-256 + optional `{ prehashed: true }` (32B); always returns `{ bytes, recovery }` | Always SHA-256 without recovery id; or always requiring 32B digest | Supports Ethereum `keccak256` + `ecrecover` without Vault knowing about keccak/Ethereum, while preserving polymorphic `vault.sign(anyKey, arbitraryBytes)`. |
| **Replaced lock** | Pin one lock per `Lock` object by its `id` and wrapping public key; reopen if it changes | Adopt a new lock; or pin the whole header | A new lock may as well be an attacker's. Pinning the whole header would make every other tab reopen whenever an unlock method is added, and gains nothing: an edited method unlocks nothing. Trade-off: after another tab wipes and re-protects, this tab has to be reopened. |
| **Before protection** | Generate and store keys, but sign nothing | Store no private key before `protect()` (`requireProtection` does that); or sign as well | An app can register a key without a prompt, before the user has decided to stay. Refusing to sign keeps it from becoming a way of working. Trade-off: that first key was readable in the profile until `protect()`. |
| **Unlocking without a passkey** | Password, stretched with Argon2id and an HMAC under a browser-held key | PBKDF2 from WebCrypto | PBKDF2 needs no JavaScript hash, but is far cheaper to guess on GPUs. Trade-off: about half a second per unlock, and longer on slow phones. |
| **Password strength** | Any password that is not empty | Minimum length or a strength estimate | Rules belong where the user is asked, with the wording and the reason. |
| **Concurrency** | Optimistic retry over single IndexedDB transactions | Web Locks API | IndexedDB transactions already serialize storage mutations and avoid holding locks across user-interactive WebAuthn prompts. Trade-off: wasted crypto work under rare concurrent races. |
| **Vaults and locks** | A `Lock` with any number of vaults, in one database | A database for each vault, which refers to a lock in another | IndexedDB has no transaction across databases, so `protect()` and `wipe()` could stop halfway, and a vault could be left with a lock that is gone. Trade-off: a vault cannot move to another lock. |
| **One passkey that unlocks and signs** | Separate calls: `protect()`, and `add()` or `generate()` | `protect()` that also stores its passkey as a key | Protecting a lock and adding a key are different things, which a user may want at different times, and the lock knows nothing of keys this way. What one call learned of a passkey is kept in memory, so `add('passkey', { unlock: lock })` after `protect()` or `unlock()` needs no prompt of its own. Trade-off: a passkey from another device still takes two, as its public key takes two signatures. |
| **Key types** | Registry in `key-types.ts` (`KeyType` contract) | Core `switch (type)` | Adding `ml-dsa-44`, `ml-dsa-87`, or another scheme is a local addition with zero core edits (enforced by unit test in `src/vault.test.ts`). |

## Known limits

- **Post-quantum library audit status:** `ml-dsa-65` and the ML-KEM-768 half of
  hybrid sealing rely on `@noble/post-quantum@0.8.0`, which has been
  self-audited by its author but has not yet undergone an independent
  third-party audit; storage sealing retains classical WebCrypto ECDH P-256 as a
  hybrid fallback.
- **No recovery:** losing every unlock method loses all sealed keys; `wipe()` is
  the only way to start over.
- **Not tried on real devices:** how long Argon2id takes on phones, and whether
  Safari still accepts the click after it when `addUnlockMethod()` creates a
  passkey from a password, or a third prompt when it proves one
  passkey and creates another on a security key. If not, it fails with `cancelled` and changes nothing.
- **Orphan credentials at passkey providers:** a passkey stays at the user's
  provider after `wipe()`, `removeUnlockMethod()`, and `vault.delete()`
  (relevant to YubiKey resident-key slot limits), as it may unlock another
  device or sign there (§2.3). Vault only asks for the removal of one that it
  just created and could not set up, through the WebAuthn Signal API where the
  browser has it, but not if the lock or page is closed meanwhile, or after a
  `generate('passkey')` that fails after its prompt. Unlock passkeys include
  their creation date to help users distinguish active from stale credentials.
- **Best-effort `BroadcastChannel`:** notifications can be lost if a tab closes
  immediately after commit or in opaque origins; external edits outside Vault
  are not notified.
- **Browser passkey/PRF matrix:** Chromium virtual-authenticator WebAuthn/PRF
  paths are fully automated in Playwright; Firefox and Safari real
  hardware/platform authenticator quirks (two-step `hmac-secret`, Safari focus
  delay, Safari < 26.4 lacking security-key PRF) are handled in code and
  unit-tested via mocks, and require physical authenticators for live
  verification.
