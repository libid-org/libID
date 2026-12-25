# `@libid/vault` — Design

`@libid/vault` is a browser-native private-key vault over IndexedDB with post-quantum-resistant hybrid storage encryption (`ECDH P-256 + ML-KEM-768 + AES-256-GCM`), post-quantum signatures (`ml-dsa-65`), classical signing keys (`ed25519`, `secp256k1`), and WebAuthn passkeys (`passkey`). Private key material never leaves the vault; applications think only in scopes, keys, signatures, and protection state.

---

## 1. Threat Model

### 1.1 Assets

| Asset | Storage & lifetime |
|---|---|
| Sealed private keys (`ed25519`, `secp256k1`, `ml-dsa-65`) | IndexedDB, sealed to the vault's hybrid wrapping public key (`P-256 + ML-KEM-768`); never returned by any API |
| Passkey private keys & unlock passkey | Hardware/platform authenticator only |
| Hybrid wrapping private key pair (opens all sealed keys) | **Unprotected:** non-extractable WebCrypto ECDH P-256 `CryptoKey` + ML-KEM-768 64-byte seed encrypted under a non-extractable WebCrypto AES-256-GCM `CryptoKey`. **Protected:** P-256 private key wrapped (`wrapKey('pkcs8')`) and ML-KEM-768 seed encrypted under domain-separated AES-256-GCM KEKs derived from the unlock passkey's 32-byte PRF output |
| Unlock passkey PRF secret | Memory only during `protect()` / `unlock()`, validated to be 32 bytes, imported as a non-extractable HKDF `CryptoKey`, and source bytes wiped |
| Public key metadata (`id`, `scope`, `type`, `publicKey`, `createdAt`, `label`) | IndexedDB in the clear; not secret |

### 1.2 Adversaries & Guarantees

Trusted base: the browser engine, WebCrypto, IndexedDB, OS process isolation, and origin isolation. Out of scope: compromised browser/OS/extensions, physical side-channel attacks against JS curve/lattice execution, and preventing XSS inside the vault's own origin.

| Adversary or event | Mode | Guaranteed | Not guaranteed | Verification |
|---|---|---|---|---|
| **Offline copy of browser profile or disk** (including harvest-now-decrypt-later quantum adversary) | Unprotected | No raw private key or seed bytes are stored in plaintext; the wrapping secrets are held behind non-extractable WebCrypto `CryptoKey`s and sealed under hybrid `P-256 + ML-KEM-768`. | **Not protected against disk compromise:** the browser stores non-extractable `CryptoKey` backing bytes inside the profile, so a profile copy can open sealed keys. | [`src/storage.test.ts`](src/storage.test.ts) |
| | Protected | Both wrapping private halves are encrypted at rest under `HKDF-SHA-256(WebAuthn PRF) -> AES-256-GCM`, and every sealed key is additionally encrypted under hybrid `P-256 + ML-KEM-768 -> AES-256-GCM`. `protect()` rotates both wrapping key pairs so pre-upgrade wrapping keys cannot open keys generated after upgrade. | A profile copy **plus** the unlock passkey (or the cloud account syncing it) opens sealed keys. IndexedDB overwrites (`protect()`, `delete()`, `wipe()`) are logical: Chromium's LevelDB/SQLite files and SSD flash blocks may retain pre-upgrade unprotected headers or old records until compacted/overwritten. For maximum confidentiality, call `protect()` on an empty vault before generating sensitive keys. | [`src/protection.test.ts`](src/protection.test.ts), [`e2e/passkey.spec.ts`](e2e/passkey.spec.ts) |
| **Storage writer** (same-origin script or profile editor) adds, modifies, swaps, or deletes records | Both | Every read and `delete()` is strictly parsed (including deterministic `id` verification) and fails closed with `corrupted` (unknown fields, wrong `v`, out-of-range `createdAt`, wrong store schema/`keyPath`, bad `CryptoKey` attributes/usages, invalid public keys, impossible ciphertext or credential-id lengths, keys without header). `list()` and `delete()` catch `id`, `scope`, `type`, or sealed `publicKey` edits (and passkey `credentialId` edits); `sign()` catches edits to `label`, `createdAt`, ciphertext, or key substitution via AAD + post-sign verification; `add('passkey')` verifies any existing record's `publicKey` against the live assertion. Any context that has already observed a protected header (locked or unlocked) catches partial edits in any direction (`header.wrappingPublicKey` swapped while protection fields stay unchanged, or `header.protection` edited or downgraded to `'none'` while `wrappingPublicKey` stays unchanged), wipes held unlock state, aborts mutations before committing, and keeps failing closed across failed reads until wipe or full header replacement. | Generating a sealed key needs no secret, so a freshly synthesized, self-consistent injected key cannot be distinguished from a legitimate one. Silent record deletion is not detected. A `wrappingPublicKey` swap performed **before** a locked context opens (where an attacker later re-seals the new key back to the original public key and restores the header) cannot be detected without a secret. Replacing the **entire** header (new `credentialId`, `salt`, `wrapped*`, and `wrappingPublicKey`) is indistinguishable from another tab wiping and re-protecting until `unlock()` fails. A passkey record's `publicKey` is not authenticated by `list()` alone (only by `sign()` or `add()`), and its `label`/`createdAt` are not authenticated. | [`src/storage.test.ts`](src/storage.test.ts), [`src/protection.test.ts`](src/protection.test.ts), [`src/passkey.test.ts`](src/passkey.test.ts), [`e2e/vault.spec.ts`](e2e/vault.spec.ts), [`e2e/passkey.spec.ts`](e2e/passkey.spec.ts) |
| **Older consistent snapshot restored** | Both | — | **Not detected.** IndexedDB is the sole persistent store, so no external monotonic counter exists: deleted keys reappear and newer keys vanish. | Not protected |
| **Malicious same-origin script or untrusted subdomain** | Unprotected | No API returns private key bytes; `Scope` exposes no reference to `Vault` or sibling scopes. | **Not a same-origin sandbox:** same-origin code can call `sign()` or read IndexedDB directly. Cross-consumer isolation requires separate origins (e.g. hosting Vault in a dedicated origin behind `@libid/popup`). | [`src/vault.test.ts`](src/vault.test.ts) |
| | Protected | While locked, same-origin code cannot sign with sealed keys. While unlocked, the P-256 wrapping private key stays non-extractable inside WebCrypto and unlocked state lives only in private fields of one `Vault` instance until `lock()` or `close()`. | **Not protected against active same-origin XSS:** the PRF input is a public constant, so malicious same-origin code that hooks or invokes `navigator.credentials.get()` during one user-approved prompt can capture the raw PRF output and decrypt current and future sealed keys offline (and because `rp.id` is `location.hostname`, subdomains or other ports on the same host share the RP ID; host Vault on a dedicated hostname with no untrusted subdomains). Rotation requires `wipe()`. | [`src/unlock.ts`](src/unlock.ts), [`src/protection.test.ts`](src/protection.test.ts) |
| **Lost, deleted, or replaced unlock passkey** | Protected | Failed `unlock()` writes nothing and never downgrades (`cancelled` if missing/declined, `not-found` if replaced). Listing and generating new keys still work; `wipe()` resets the vault. | **All sealed keys are permanently unrecoverable** (no recovery/backup mechanism). | [`src/protection.test.ts`](src/protection.test.ts) |
| **Lost, deleted, or replaced passkey key** | Both | Key stays listed; `sign()` fails with `cancelled`. Caller can remove it via `scope.delete()`. | Browsers report both user decline and missing credential as `NotAllowedError` (`cancelled`); replaced credential is not protected. | [`src/passkey.test.ts`](src/passkey.test.ts) |
| **Secrets in memory** | Both | `ed25519` private keys, P-256 wrapping private keys, and PRF HKDF keys exist only as WebCrypto `CryptoKey`s. `secp256k1` scalars, `ml-dsa-65` seeds/expanded keys, `ml-kem-768` seeds/decapsulation keys, and raw PRF output buffers are zeroed via `wipeBytes()` in `finally` blocks and on `lock()` / `close()`. In unprotected mode, the ML-KEM-768 seed is decrypted only for one `unseal()` lease and wiped immediately. `lock()`/`close()` invalidate any in-flight `unlock()` or `protect()` via a monotonic epoch so completed async work never re-unlocks or retains secrets. | **Best-effort in JS:** JavaScript engines do not guarantee zeroization against GC copies, JIT spills, immutable `BigInt` temporaries created inside `@noble/curves` during `secp256k1` signing, or OS swap; `CryptoKey` handles remain alive until collected. | [`src/seal.ts`](src/seal.ts), [`src/unlock.ts`](src/unlock.ts), [`src/protection.test.ts`](src/protection.test.ts) |
| **Crash or tab close mid-operation** | Both | Every multi-record mutation commits in one IndexedDB `readwrite` transaction with `{ durability: 'strict' }` after all crypto finishes. | Hardware/OS failure beneath IndexedDB's own `strict` durability implementation is not tested. | [`e2e/crash.spec.ts`](e2e/crash.spec.ts) |

---

## 2. Storage Layout & Post-Quantum Key Hierarchy

### 2.1 IndexedDB Schema

One IndexedDB database (default `'vault'`), schema version `1`, two object stores (`meta` with `keyPath: null` and `keys` with `keyPath: ['scope', 'id']`, both validated on open):

| Store | Key | Record contents | Integrity check |
|---|---|---|---|
| `meta` | `'header'` | `{ v: 1, wrappingPublicKey: { p256, mlKem768 }, protection }` | Strict shape, on-curve P-256 SPKI, valid FIPS 203 §7.2 ML-KEM-768 modulus check, exact `CryptoKey` type/extractability/algorithm/usages (unprotected), or dual-KEK AES-GCM AAD over all header fields (protected). Any foreign key in `meta` or keys without a header -> `corrupted`. |
| `keys` | `[scope, id]` | Sealed key: `{ v: 1, scope, id, type, publicKey, createdAt, label?, sealed: { ephemeralPublicKey, kemCiphertext, iv, ciphertext } }` | `id = base64url(SHA-256(encode('vault/v1/key-id', scope, type, publicKey)))` verified on `list()`; AAD binds every stored field; post-sign verification catches key substitution. |
| `keys` | `[scope, id]` | Passkey key: `{ v: 1, scope, id, type, publicKey, credentialId, createdAt, label? }` | `id = base64url(SHA-256(encode('vault/v1/key-id', scope, type, credentialId)))` verified on `list()`; P-256 SPKI validated on read; ES256 assertion + UV + origin + challenge verified on `sign()` and `add()`. |

All hashed and authenticated tuples use unambiguous binary TLV framing (`1-byte tag || 4-byte uint32 length || payload`, [`src/bytes.ts`](src/bytes.ts)), preventing boundary ambiguity and type collisions.

### 2.2 Hybrid Post-Quantum Key Hierarchy

```text
Per-vault hybrid wrapping key pair: (ECDH P-256, FIPS 203 ML-KEM-768)
├─ Public half (in header, cleartext): { p256 (91B SPKI), mlKem768 (1,184B ek) }
│    └─ Used alone to seal new keys → generating keys NEVER needs unlock or prompt
└─ Private half
   ├─ Unprotected mode:
   │    ├─ p256PrivateKey: non-extractable WebCrypto ECDH P-256 CryptoKey (['deriveKey'])
   │    └─ wrappedMlKemSeed: 64B FIPS 203 seed encrypted under a non-extractable WebCrypto
   │                         AES-256-GCM CryptoKey (AAD = encode('vault/v1/header-unprotected-mlkem', v, p256, mlKem768))
   └─ Protected mode (single unlock passkey with WebAuthn PRF + UV):
        ├─ KEK_p256  = HKDF-SHA-256(PRF, salt, 'vault/v1/unlock/p256')  → AES-256-GCM wrapKey('pkcs8')
        ├─ KEK_mlkem = HKDF-SHA-256(PRF, salt, 'vault/v1/unlock/mlkem') → AES-256-GCM encrypt(64B seed)
        └─ AAD = encode('vault/v1/header', v, wrappingPublicKey.p256, wrappingPublicKey.mlKem768, 'passkey', credentialId, salt)

Per-key hybrid sealing (seal.ts):
  1. Ephemeral WebCrypto ECDH P-256 keypair → non-extractable HKDF base key (ecdhSecret never enters JS)
  2. ML-KEM-768.encapsulate(mlKem768)       → (kemCiphertext [1,088B], pqSecret [32B])
  3. info = SHA-512(encode('vault/v1/seal-p256-mlkem768', recP256, ephP256, recMlKem, kemCiphertext))
  4. AES-256-GCM key = HKDF-SHA-256(salt = pqSecret, IKM = ecdhSecret, info)   [Dual-PRF combiner]
  5. Encrypt/wrap key material with fresh 96-bit IV + AAD over all key record fields:
       - ed25519:   WebCrypto wrapKey('pkcs8') (private bytes never enter JS)
       - secp256k1: raw 32-byte scalar (validated 1 <= d < n on unseal)
       - ml-dsa-65: 32-byte FIPS 204 seed ξ (expanded to 4,032B signing key on demand & wiped)
```

- **Why Dual-PRF HKDF (`salt = pqSecret`, `IKM = ecdhSecret`, `info = SHA-512(transcript)`):**
  - `HKDF-Extract` computes `HMAC-SHA-256(pqSecret, ecdhSecret)`. If a quantum computer breaks P-256, `pqSecret` keys HMAC-SHA-256 as a 256-bit PRF; if ML-KEM-768 were ever broken, `ecdhSecret` provides ~256 bits of min-entropy extracted by HMAC-SHA-256.
  - Hashing the transcript with SHA-512 (64 bytes) binds both public keys and both ciphertexts while staying well under OpenSSL/WebCrypto's 1,024-byte HKDF `info` cap. (Note: AES-GCM itself is not key-committing; key substitution against a sealed record is caught by post-sign signature verification against `record.publicKey`.)
  - Every symmetric cipher is AES-256-GCM (128-bit post-quantum security against Grover's algorithm).

### 2.3 Passkey Keys & Fresh-Device Recovery

Passkey keys are discoverable WebAuthn ES256 credentials (`residentKey: 'required'`, `userVerification: 'required'`). User verification is checked in `authenticatorData` on both creation (`getAuthenticatorData()`) and assertions. Each credential uses a 32-byte `user.id` of 16-byte scope mark (`SHA-256(encode('vault/v1/passkey-scope', scope))[0..16]`) plus 16 random bytes so multiple passkeys in one scope never overwrite each other at the authenticator.

On a fresh device, `scope.add('passkey')` runs a discoverable `get()`, verifies the scope mark in `userHandle`, and checks if the key is already stored (verifying the stored `publicKey` against the live assertion before returning it with 1 prompt). Otherwise it issues a second `get()` for that `credentialId` (waiting briefly for page focus on Safari) and recovers the unique P-256 SPKI public key shared by both ECDSA assertions, reconstructing the exact `id` and `publicKey` that `generate('passkey')` originally stored.

### 2.4 Versioning, Migration, Eviction & Dependencies

- **Versioning:** `FORMAT_VERSION = 1` governs both the IndexedDB schema version and every record's `v` field. A newer IndexedDB schema rejects `Vault.open()` with `incompatible`. A database at version 1 missing the required store schema rejects `Vault.open()` with `corrupted` (such a foreign database is not wiped by Vault). A well-formed unknown key type (`/^[a-z0-9-]{1,32}$/`) rejects reads/deletes in its scope and blocks vault-wide `protect()` with `incompatible` (adding new key types like `ml-dsa-44` or `ml-dsa-87` needs no format bump). A future v2 schema upgrade would run structural changes inside `onupgradeneeded` and lazily re-seal v1 records outside transactions.
- **Eviction & `navigator.storage.persist()`:** Vault never calls `navigator.storage.persist()` — persistence is origin-wide, prompts in Firefox, and offers no guarantee; the application decides. If storage is evicted (or deleted while open), `onversionchange` drops the connection and the vault cleanly observes `'empty'`. Applications expecting protection should check `await vault.state()` before calling `generate()`.
- **Dependencies:** Three pinned packages from the `@noble` suite, with no dependencies outside it. `@noble/hashes` and `@noble/curves` are independently audited; `@noble/post-quantum@0.8.0` is currently self-audited only (not yet independently audited):
  - `@noble/hashes@2.5.0`: synchronous SHA-256 for deterministic `keyId()`, `rpIdHash`, and WebAuthn challenges before prompts (preserving user gestures and synchronous transaction checks).
  - `@noble/curves@2.5.0`: `secp256k1` (absent from WebCrypto), strict RFC 8032 `ed25519` verification (avoiding WebKit's verify crash), and P-256 point validation / ECDSA public-key recovery (avoiding WebKit's off-curve raw import quirk).
  - `@noble/post-quantum@0.8.0`: FIPS 203 `ml_kem768` (hybrid storage sealing, paired with classical WebCrypto P-256) and FIPS 204 `ml_dsa65` (post-quantum signatures), absent from WebCrypto.

---

## 3. Lifecycle & State Transitions

```mermaid
stateDiagram-v2
  [*] --> Empty
  Empty --> Unprotected: generate, add
  Empty --> Protected: protect
  Unprotected --> Protected: protect
  state Protected {
    Locked --> Unlocked: unlock
    Unlocked --> Locked: lock, close, or header replaced
  }
  Unprotected --> Corrupted: header deleted or tampered
  Protected --> Corrupted: header deleted or tampered
  Unprotected --> Empty: wipe or eviction
  Protected --> Empty: wipe or eviction
  Corrupted --> Empty: wipe
```

- **No downgrade:** No code path writes an unprotected header over a protected one. Failed `unlock()` writes nothing. Deleting the header while key records exist enters `Corrupted` (never `Empty`), recoverable only via `wipe()`.
- **User gestures:** Every call that may show a WebAuthn prompt (`generate('passkey')`, `add('passkey')`, `sign(passkeyKey, ...)`, `protect()` on an unprotected vault, and `unlock()` with a cached credential id) calls `navigator.credentials.create/get` synchronously before its first `await`.

---

## 4. Concurrency & ACID Guarantees

IndexedDB transactions auto-commit in Firefox and WebKit if an `await` settles in a non-IDB task (including `crypto.subtle`). All asynchronous cryptography therefore executes **outside** IndexedDB transactions (only synchronous parsing and `sha256` `keyId` validation run inside transactions), followed by a single atomic `readwrite` transaction (`{ durability: 'strict' }`) over `['meta', 'keys']` that re-checks preconditions:

- **Concurrent first-time setup:** Two tabs calling `generate()` on an empty vault each prepare a candidate header and sealed key; the winner inserts the header, and the loser detects the mismatch inside its commit transaction and re-seals the generated key to the winning header (up to 3 attempts, else retryable `unavailable`).
- **Atomic `protect()`:** Fast-fails without prompting if this context already observed a protected vault; otherwise creates the unlock passkey (checking UV and `rpIdHash`), generates fresh P-256 + ML-KEM-768 wrapping keys, pre-expands the old decapsulation key and new encapsulation key once across bounded batches of sealed keys outside any transaction, and commits the new header + all re-sealed records in one `durability: 'strict'` transaction only if the header and full key snapshot are unchanged.
- **Concurrent `add('passkey')`:** Commits via optimistic header checks without re-prompting, and if another tab inserted the same `[scope, id]` concurrently, verifies the stored record's `publicKey` matches the recovered public key before returning it.
- **Stale contexts & notifications:** `openDatabase` handles `onblocked`, aborts upgrades if closed mid-open, and closes immediately on `onversionchange` so upgrades/deletes never stall. After every committed write that mutates storage, a best-effort data-free `'changed'` message is sent over `BroadcastChannel('libid-vault:' + name)`.

### 4.1 Formal Verification (Quint / TLC)

The concurrent protocol, adversarial storage-writer model, and IndexedDB connection lifecycle are formally specified in [Quint](https://quint-lang.org/) under `spec/` and verified with `quint test`, the Rust simulator (`quint run`), and exhaustive TLC breadth-first model checking (`quint verify --backend=tlc --search-observations`):

| Spec | Scope | Key Invariants Verified Exhaustively (0 states left on queue) |
|---|---|---|
| [`spec/vault.qnt`](spec/vault.qnt) | Two-tab concurrent protocol (`generate`, `add`, `protect`, `unlock` incl. `failIfReplaced`, `sign`, `delete`, `state`, `lock`, `wipe`, `close`, late post-close `see`) | No keys without header, every sealed key matches current header's wrapping key (zero torn rotation), no direct downgrade, closed tabs hold neither `#held` nor `#observedProtected`, zero WebAuthn prompts after `close()`, `sign()` racing `close()` never misclassifies as `locked`, monotonic `lockEpoch`/`headerEpoch` soundness, `failIfReplaced` never hides wiped/replaced unlock passkeys (`vault` exhaustive + `vault_sim` larger bounds). |
| [`spec/adversary.qnt`](spec/adversary.qnt) | Adversarial storage writer + tamper latch (partial downgrade, protection edit, `wrappingPublicKey` swap, missing/malformed headers, single-key corruption, mid-tx `close()`, ABA sequences) | Latched tamper faults block every read and write (including `tryProtect()` commit), no key is sealed to a partially swapped attacker `wrappingPublicKey` across intervening malformed reads, missing headers with surviving keys trigger header corruption, mid-transaction `close()` aborts tampered deletes without mutating storage, single-key corruption in `Scope.delete()` never locks the vault or aborts concurrent `unlock()`, malformed/tampered header reads wipe `#held`, preserve `#observedProtected`, and invalidate any in-flight `unlock()` without bounded-epoch saturation. |
| [`spec/connection.qnt`](spec/connection.qnt) | `Connection` + `openDatabase` + `IDBTransaction` (`onblocked`, `onupgradeneeded`, `onsuccess` valid/bad schema, `onerror`, `onversionchange`, forced-close retry, `close()`) | Zero leaked open `IDBDatabase` handles after `close()`, zero store creation after `close()` or `onblocked`, exact `#closeWaiters` accounting, zero deadlocked waiters after `close()`, coalesced forced-close reconnects. |

Live TypeScript conformance against these invariants is additionally tested by a deterministic multi-tab stateful concurrency suite in [`src/concurrency.test.ts`](src/concurrency.test.ts) and targeted interleaving tests in [`src/protection.test.ts`](src/protection.test.ts).

### 4.2 Symbolic Cryptographic & Stateful Protocol Verification (Tamarin Prover)

The hybrid post-quantum sealing envelope (`ECDH P-256 + ML-KEM-768 -> Dual-PRF HKDF-SHA-256 -> AES-256-GCM`), WebAuthn PRF domain-separated dual-KEK wrapping, header & key metadata AAD binding (both absent and tagged optional labels), active storage-read re-sealing during `protect()`, post-sign key-substitution verification, and an authoritative linear vault lifecycle (`'empty' -> 'unprot' -> 'migrating' -> 'prot' -> 'empty'` via a single injective `VaultState` fact, with **zero lifecycle restrictions** — only `restriction Equality`) are formally proved in a single unified [Tamarin Prover 1.13](https://tamarin-prover.com/) model ([`spec/crypto.spthy`](spec/crypto.spthy), checked by `pnpm spec:crypto` via [`spec/verify-tamarin.mjs`](spec/verify-tamarin.mjs) with `--quit-on-warning` and full derivation checks) under an active Dolev-Yao IndexedDB storage adversary with `Unlock_Oracle`, `Sign_Oracle`, `Storage_Reseal_Key`, and per-epoch / per-rotation compromise oracles:

| Category | Verified Lemmas (`31/31`, zero well-formedness/derivation warnings) |
|---|---|
| **Non-vacuity reachability witnesses** (`8` `exists-trace`) | `reach_unlock_header`, `reach_resealed_key_sign_no_label`, `reach_post_upgrade_key_sign_tagged_label`, `reach_classical_compromise`, `reach_pq_compromise`, `reach_both_halves_break_recovers_key`, `reach_prf_leak_recovers_key`, `reach_wipe_unprotected_and_reprotect`. Confirms honest unlock, active storage-read re-seal + sign (`no_label`), post-upgrade lock-free keygen + sign (`tagged_label`), legitimate post-wipe unprotected generation + independent re-protection, and key recovery when both halves or the PRF secret leak. |
| **Authoritative linear lifecycle safety** (`6` `all-traces`, zero lifecycle restrictions) | `protected_phase_locked_until_wipe`, `rotation_never_reused_after_wipe`, `no_downgrade_without_wipe`, `no_double_protect_without_wipe`, `no_keygen_under_wiped_rotation`, `no_reseal_after_protect_commit`. Proved directly from the injective `VaultState` multiset transitions: no unprotected generation or second protection without an intervening `wipe()`, no key generation under a wiped rotation, and no re-sealing after `protect()` commits. |
| **Hybrid PQ/classical secrecy & per-key rotation isolation** (`14` `all-traces`) | `unprot_and_prot_wrapping_keys_disjoint`, `unprot_key_identifies_vault_epoch`, `secrecy_prf_secret`, `secrecy_unprot_wrap_key`, `secrecy_unprot_mlkem_seed`, `secrecy_unprot_pq_shared_secret`, `secrecy_wrapping_mlkem_seed_under_classical_break`, `secrecy_wrapping_p256_sk_under_pq_break`, `secrecy_sealed_pq_shared_secret`, `secrecy_sealed_ephemeral_dh`, `secrecy_sealed_ecdh_shared_secret`, `secrecy_post_upgrade_key_hybrid`, `secrecy_preupgrade_key_scoped`, `secrecy_resealed_preupgrade_key_hybrid`. Proves: (a) quantum break of classical P-256 + `KEK_p256` + per-key ephemeral ECDH never exposes `mlKemSeed`, `pq_ss`, or any sealed key; (b) break of ML-KEM-768 + `KEK_mlkem` + `pq_ss` never exposes `p256PrivateKey`, `ecdh_ss`, or any sealed key; (c) leaking pre-upgrade unprotected keys never exposes post-upgrade keys (`protect()` rotation forward secrecy); and (d) compromise is scoped strictly to a key's own unprotected epoch or a rotation that actually sealed that key. |
| **Authenticity, AAD integrity & key-substitution resistance** (`3` `all-traces`) | `header_aad_authenticity` (`UnlockedHeader ==> ProtectedHeaderCreated`, unless PRF or both halves compromised), `key_substitution_resistance` (unconditional `sk_rec = sk_h` for protected-session signatures via post-sign verification against `record.publicKey`), and `key_metadata_aad_integrity` (any protected-session signature under an honest key's `publicKey` authenticates exact `scope`, `id`, `type`, `createdAt`, and optional `label`, discharging only if that key's own unprotected epoch or a rotation that actually sealed it was compromised). |

**Model boundary (matching §1.2):** `Unlock_Oracle`, `Sign_Oracle`, `Begin_Protect_Vault` (unprotected ML-KEM unwrap), and `Storage_Reseal_Key` all consume active Dolev-Yao storage inputs (`In(...)`). `Sign_Oracle` models protected-session signing (`!UnlockedSession` established via `Unlock_Oracle`); unprotected-mode signing (`src/unlock.ts`) is not separately modeled because its wrapping secrets reside in the browser profile per §1.2, though it executes the same `unseal()` + `keyAad` + post-sign verification path in `src/key-types/sealed.ts`. Post-upgrade lock-free `Generate_Key_Protected` seals to the active protected rotation's wrapping public key — consistent with §1.2 and [`spec/adversary.qnt`](spec/adversary.qnt), because full replacement of the entire stored header before a locked context ever opens cannot be detected without a secret.

---

## 5. Public API & Usage

```ts
import { keccak_256 } from '@noble/hashes/sha3.js'
import { Vault } from '@libid/vault'

const vault = await Vault.open()
const scope = vault.scope('https://app.example')

// Check browser PRF capability once on load (outside click handlers)
const canProtect = (await Vault.protectionSupport()) === 'unknown'

// Classical & post-quantum keys generate without unlocking or prompting
const edKey = await scope.generate('ed25519', { label: 'Identity' })
const evmKey = await scope.generate('secp256k1', { label: 'EVM Session' })
const pqKey = await scope.generate('ml-dsa-65', { label: 'PQ Root' })

const msg = new TextEncoder().encode('hello')
const edSig = await scope.sign(edKey, msg)
const pqSig = await scope.sign(pqKey, msg, { context: new TextEncoder().encode('app.v1') })

// Ethereum / EVM ecrecover signing without Vault knowing about keccak256
const digest = keccak_256(msg)
const ethSig = await scope.sign(evmKey, digest, { prehashed: true })
// ethSig.bytes = 64B compact low-S (r || s), ethSig.recovery = 0 | 1 (v = 27 + recovery)

// Passkeys and protection: invoke each WebAuthn action directly from its own click handler
// with no preceding await so browser user gesture activation is preserved:
onCreatePasskeyClick(() => scope.generate('passkey', { label: 'Laptop' }))
onSignPasskeyClick((pk) => scope.sign(pk, msg))
onRecoverPasskeyClick(() => scope.add('passkey')) // fresh device recovery

onProtectClick(() => {
  if (canProtect) return vault.protect() // atomic upgrade + hybrid key rotation (leaves this tab unlocked)
})

onUnlockClick(() => vault.unlock()) // 1 prompt per context when vault.state() === 'locked'
```

All operational errors (IndexedDB, WebCrypto, WebAuthn, corruption, version mismatch) are `VaultError` with exhaustive `code` (`unavailable`, `corrupted`, `incompatible`, `not-found`, `cancelled`, `unsupported`, `locked`, `protected`) and `retryable` (`true` only for `unavailable`). Programming errors (closed vault, invalid arguments, unknown option keys) throw `InvalidStateError` or `TypeError` before touching storage or prompting.

---

## 6. Alternatives Considered & Rejected

| Topic | Chosen | Rejected | Reason & Trade-off |
|---|---|---|---|
| **Language** | Pure TypeScript (`WebCrypto` + `@noble/*`) | Rust compiled to WASM (`wasm-bindgen`) | Keeps `P-256`, `AES-256-GCM`, `Ed25519`, and `HKDF` keys as browser non-extractable `CryptoKey`s (WASM linear memory is readable from same-origin JS anyway), avoids `.wasm` loading / `wasm-unsafe-eval` CSP friction, and fits `libID`'s pure-TS workspace. Trade-off: JS memory zeroization is best-effort rather than deterministic `zeroize`. |
| **Storage sealing** | Hybrid `ECDH P-256 + ML-KEM-768` | Pure P-256 ECIES; or symmetric key + staging queue | Pure P-256 is vulnerable to harvest-now-decrypt-later quantum attacks. A symmetric-only key cannot seal new keys while locked without an unencrypted or differently keyed staging area. Hybrid KEM gives quantum resistance + classical hardening + lock-free generation; trade-off is ~1.1 KB per key ciphertext and re-sealing on `protect()`. |
| **secp256k1 digest & recovery** | Default SHA-256 + optional `{ prehashed: true }` (32B); always returns `{ bytes, recovery }` | Always SHA-256 without recovery id; or always requiring 32B digest | Supports Ethereum `keccak256` + `ecrecover` without Vault knowing about keccak/Ethereum, while preserving polymorphic `scope.sign(anyKey, arbitraryBytes)`. |
| **Unlock passkeys** | Single unlock passkey per vault | Multi-passkey KEK slots | Keeps the state machine, prompt UX, and API minimal. Trade-off: losing the unlock passkey permanently loses sealed keys unless synced by the passkey provider. |
| **Concurrency** | Optimistic retry over single IndexedDB transactions | Web Locks API | IndexedDB transactions already serialize storage mutations and avoid holding locks across user-interactive WebAuthn prompts. Trade-off: wasted crypto work under rare concurrent races. |
| **Key types** | Registry in `key-types.ts` (`KeyType` contract) | Core `switch (type)` | Adding `ml-dsa-44`, `ml-dsa-87`, or another scheme is a local addition with zero core edits (enforced by unit test in `src/vault.test.ts`). |

---

## 7. Known Limitations

- **Post-quantum library audit status:** `ml-dsa-65` and the ML-KEM-768 half of hybrid sealing rely on `@noble/post-quantum@0.8.0`, which has been self-audited by its author but has not yet undergone an independent third-party audit; storage sealing retains classical WebCrypto ECDH P-256 as a hybrid fallback.
- **Single unlock passkey with no recovery:** losing the unlock passkey loses all sealed keys; `wipe()` is the only way to start over.
- **Orphan credentials at passkey providers:** `scope.delete()` on a passkey key and a failed `protect()` after credential creation leave the credential at the user's authenticator/provider (relevant to YubiKey resident-key slot limits). Unlock passkeys include their creation date to help users distinguish active from stale credentials.
- **Best-effort `BroadcastChannel`:** notifications can be lost if a tab closes immediately after commit or in opaque origins; external edits outside Vault are not notified.
- **Browser passkey/PRF matrix:** Chromium virtual-authenticator WebAuthn/PRF paths are fully automated in Playwright; Firefox and Safari real hardware/platform authenticator quirks (two-step `hmac-secret`, Safari focus delay, Safari < 26.4 lacking security-key PRF) are handled in code and unit-tested via mocks, and require physical authenticators for live verification.
