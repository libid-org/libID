# `@libid/vault` — Design

`@libid/vault` is a browser-native private-key vault over IndexedDB, protected by passkeys or a password, that seals keys to a post-quantum hybrid key pair (`ECDH P-256 + ML-KEM-768 + AES-256-GCM`), post-quantum signatures (`ml-dsa-65`), classical signing keys (`ed25519`, `secp256k1`), and WebAuthn passkeys (`passkey`). Private key material never leaves the vault; applications think only in scopes, keys, signatures, and protection state.

---

## 1. Threat Model

### 1.1 Assets

| Asset | Storage & lifetime |
|---|---|
| Sealed private keys (`ed25519`, `secp256k1`, `ml-dsa-65`) | IndexedDB; never returned by any API. **Unprotected:** encrypted under one AES-256-GCM key. **Protected:** sealed to the vault's hybrid wrapping public key (`P-256 + ML-KEM-768`) |
| Passkey private keys & unlock passkeys | Hardware/platform authenticator only |
| Unprotected vault's AES-256-GCM key | IndexedDB, as a non-extractable WebCrypto `CryptoKey` |
| Protected vault's hybrid wrapping private key pair (opens all sealed keys) | IndexedDB, with the P-256 private key (`wrapKey('pkcs8')`) and the 64-byte ML-KEM-768 seed each encrypted, once per unlock method, under its own AES-256-GCM key derived from that method's 32-byte secret |
| Secret of an unlock method: a passkey's PRF output, or `HMAC(browser-held key, Argon2id(password))` | Memory only during `protect()` / `unlock()` / `addUnlockMethod()`, imported as a non-extractable HKDF `CryptoKey`, and source bytes wiped |
| Browser-held key next to a password | IndexedDB, as a non-extractable WebCrypto `CryptoKey` (HMAC-SHA-256) |
| Public key metadata (`id`, `scope`, `type`, `publicKey`, `createdAt`, `label`) | IndexedDB in the clear; not secret |

### 1.2 Adversaries & Guarantees

Trusted base: the browser engine, WebCrypto, IndexedDB, OS process isolation, and origin isolation. Out of scope: compromised browser/OS/extensions, physical side-channel attacks against JS curve/lattice execution, and preventing XSS inside the vault's own origin.

| Adversary or event | Mode | Guaranteed | Not guaranteed | Verification |
|---|---|---|---|---|
| **Offline copy of browser profile or disk** (including harvest-now-decrypt-later quantum adversary) | Unprotected | No private key bytes are stored in plaintext; the key that opens them is a non-extractable WebCrypto `CryptoKey`. | **Not protected against disk compromise:** the browser stores the `CryptoKey`'s bytes inside the profile, so a profile copy can open every key. This is what a key generated without any prompt costs. It cannot sign here before `protect()`, but a copy made earlier still opens it, so replace such a key with one generated afterwards. | [`src/storage.test.ts`](src/storage.test.ts) |
| | Protected | Both wrapping private halves are encrypted at rest under `HKDF-SHA-256(unlock secret) -> AES-256-GCM`, and every sealed key is additionally encrypted under hybrid `P-256 + ML-KEM-768 -> AES-256-GCM`. `protect()` creates a new key pair, so what an unprotected vault leaked cannot open keys generated later. | **A quantum computer needs no sealed key to forge `ed25519`, `secp256k1`, or passkey signatures:** their public keys are stored in the clear, and it derives the private key from those. Post-quantum sealing protects `ml-dsa-65` keys. A profile copy **plus** an unlock passkey (or the cloud account syncing it) opens sealed keys. **With a password, a profile copy lets an attacker guess it offline:** the browser-held key is in the copy too, so only the password's strength and Argon2id (64 MiB, 3 passes per guess) stand in the way. IndexedDB overwrites (`protect()`, `delete()`, `wipe()`, `removeUnlockMethod()`) are logical, and a removed method or old password still opens copies made before: Chromium's LevelDB/SQLite files and SSD flash blocks may retain pre-upgrade unprotected headers or old records until compacted/overwritten. For maximum confidentiality, call `protect()` on an empty vault before generating sensitive keys. | [`src/protection.test.ts`](src/protection.test.ts), [`e2e/passkey.spec.ts`](e2e/passkey.spec.ts) |
| **Storage writer** (same-origin script or profile editor) adds, modifies, swaps, or deletes records | Both | Reads are strictly parsed (deterministic `id`, unknown fields, wrong `v`, out-of-range `createdAt`, wrong store schema, bad `CryptoKey` attributes, invalid public keys, impossible lengths, keys without a header) and fail closed with `corrupted`. A malformed key record breaks only itself: `list()` reports it as `unreadable`, `delete()` removes it, and `protect()` refuses to run while it exists, naming it in the error. `sign()` catches edits to `label`, `createdAt`, ciphertext, or the key itself through AAD and post-sign verification; `add('passkey')` verifies an existing record's `publicKey` and `appData` against the live assertion. **Header pinning (§3):** once a `Vault` object has seen a protected vault, it uses and stores no key while storage holds any other, whether swapped, downgraded, evicted, or set up again. Editing its unlock methods can only keep the user from unlocking: a method opens no vault but the one it was set up for, and Vault asks the browser to forget only passkeys that say they do nothing but unlock (§2.3) and that this object created or that opened the vault, never one that storage merely names. A new object pins what it finds, but a successful `unlock()` proves that the vault was made with the user's own passkey or password. With `requireProtection`, no key is ever stored in an unprotected vault, including after eviction. | **Before the first `unlock()`** of a new `Vault` object, a planted protected header is believed: keys generated then are sealed to whoever planted it, so unlock before generating keys that matter. With a password, that proves nothing against someone who knows it. `unlock()` does not prove the header is the *latest* one. An unprotected vault can be replaced unnoticed; `requireProtection` only keeps new keys out of one. A malformed record under a scope name no app can use blocks `protect()` until `wipe()`. `protect()` notices keys added or removed meanwhile, but not an existing record edited in place, which could as well be edited right after. A freshly synthesized, self-consistent key record looks like a legitimate one, and silent deletion of one is not detected. A passkey record's `publicKey` and `appData` are authenticated by `sign()` and `add()` but not by `list()`, `appData` by `sign()` only if the authenticator returns the user handle, and its `label`/`createdAt` never are. | [`src/storage.test.ts`](src/storage.test.ts), [`src/protection.test.ts`](src/protection.test.ts), [`src/passkey.test.ts`](src/passkey.test.ts), [`e2e/vault.spec.ts`](e2e/vault.spec.ts), [`e2e/passkey.spec.ts`](e2e/passkey.spec.ts), [`spec/adversary.qnt`](spec/adversary.qnt) |
| **Older consistent snapshot restored** | Both | — | **Not detected.** IndexedDB is the sole persistent store, so no external monotonic counter exists: deleted keys reappear and newer keys vanish. | Not protected |
| **Malicious same-origin script or untrusted subdomain** | Unprotected | No API returns private key bytes; `Scope` exposes no reference to `Vault` or sibling scopes. | **Not a same-origin sandbox:** `sign()` refuses, but same-origin code can read IndexedDB directly and use the key there. Cross-consumer isolation requires separate origins (e.g. hosting Vault in a dedicated origin behind `@libid/popup`). | [`src/vault.test.ts`](src/vault.test.ts) |
| | Protected | While locked, same-origin code cannot sign with sealed keys. Adding an unlock method takes one the vault already has, even while unlocked. Passwords can be tried only in this browser, as the HMAC key next to them cannot be exported. While unlocked, the P-256 wrapping private key stays non-extractable inside WebCrypto and unlocked state lives only in private fields of one `Vault` instance until `lock()` or `close()`. | **Not protected against active same-origin XSS:** the PRF input is a public constant, so malicious same-origin code that hooks or invokes `navigator.credentials.get()` during one user-approved prompt can capture the raw PRF output and decrypt current and future sealed keys offline or read a password as it is typed (and every origin that may use the `rpId`, by default `location.hostname`, can do so: subdomains of it and other ports; host Vault on a dedicated hostname with no untrusted subdomains, and set a parent domain as `rpId` only if all of it is trusted). With a passkey that also signs, the same prompt can sign anything else instead. Rotation requires `wipe()`. | [`src/unlock.ts`](src/unlock.ts), [`src/protection.test.ts`](src/protection.test.ts) |
| **Lost unlock passkey or forgotten password** | Protected | Any other unlock method still works, and the last one cannot be removed. Failed `unlock()` writes nothing and never downgrades (`cancelled` if the passkey is missing or declined, `not-found` if another passkey answers, `wrong-password`). Listing and generating new keys still work; `wipe()` resets the vault. | **Without any unlock method left, all sealed keys are permanently unrecoverable** (no recovery/backup mechanism). | [`src/protection.test.ts`](src/protection.test.ts) |
| **Lost, deleted, or replaced passkey key** | Both | Key stays listed; `sign()` fails with `cancelled`. Caller can remove it via `scope.delete()`. | Browsers report both user decline and missing credential as `NotAllowedError` (`cancelled`); replaced credential is not protected. If the passkey also unlocks, the row above applies too: add another unlock method. | [`src/passkey.test.ts`](src/passkey.test.ts) |
| **Secrets in memory** | Both | `ed25519` private keys, P-256 wrapping private keys, and PRF HKDF keys exist only as WebCrypto `CryptoKey`s. `secp256k1` scalars, `ml-dsa-65` seeds/expanded keys, `ml-kem-768` seeds/decapsulation keys, raw PRF output buffers, password bytes, and what they are stretched to are zeroed via `wipeBytes()` in `finally` blocks and on `lock()` / `close()`. `lock()` dismisses an open `unlock()` prompt, `close()` dismisses every prompt, and after either, an `unlock()` or `protect()` still running never leaves the vault unlocked. | **Best-effort in JS:** a password passed as a string cannot be zeroed; pass bytes if that matters. JavaScript engines do not guarantee zeroization against GC copies, JIT spills, immutable `BigInt` temporaries created inside `@noble/curves` during `secp256k1` signing, or OS swap; `CryptoKey` handles remain alive until collected. | [`src/seal.ts`](src/seal.ts), [`src/wiping.test.ts`](src/wiping.test.ts), [`src/protection.test.ts`](src/protection.test.ts) |
| **Crash or tab close mid-operation** | Both | Every multi-record mutation commits in one IndexedDB `readwrite` transaction with `{ durability: 'strict' }` after all crypto finishes. | Hardware/OS failure beneath IndexedDB's own `strict` durability implementation is not tested. | [`e2e/crash.spec.ts`](e2e/crash.spec.ts) |

---

## 2. Storage Layout & Post-Quantum Key Hierarchy

### 2.1 IndexedDB Schema

One IndexedDB database (default `'vault'`), schema version `1`, two object stores (`meta` with `keyPath: null` and `keys` with `keyPath: ['scope', 'id']`, both validated on open):

| Store | Key | Record contents | Integrity check |
|---|---|---|---|
| `meta` | `'header'` | Unprotected: `{ v: 1, kind: 'none', id, key }` | Strict shape, 16-byte random `id`, exact `CryptoKey` type/extractability/algorithm/usages. |
| `meta` | `'header'` | Protected: `{ v: 1, kind: 'protected', id, wrappingPublicKey: { p256, mlKem768 }, methods }`, with one or more methods `{ v: 1, type: 'passkey', salt, credentialId, rpId, ...wrapped }` and at most one `{ v: 1, type: 'password', salt, memory, passes, key, ...wrapped }`, where `wrapped` is `{ p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed }` | Strict shape, bounded Argon2id parameters, exact `CryptoKey` attributes, on-curve P-256 SPKI, valid FIPS 203 §7.2 ML-KEM-768 modulus check; on `unlock()`, AES-GCM AAD over the vault's `id` and public keys and the method's fields, and the unwrapped seed checked against `mlKem768`. Keys without a header -> `corrupted`. |
| `keys` | `[scope, id]` | Sealed key: `{ v: 1, scope, id, type, publicKey, createdAt, label?, sealed: { iv, ciphertext, kem? } }`, with `kem: { ephemeralPublicKey, kemCiphertext }` in a protected vault | `id = base64url(SHA-256(encode('vault/v1/key-id', scope, type, publicKey)))` verified on `list()`; AAD binds every stored field; post-sign verification catches key substitution. |
| `keys` | `[scope, id]` | Passkey key: `{ v: 1, scope, id, type, publicKey, credentialId, rpId, appData?, createdAt, label? }` | `id = base64url(SHA-256(encode('vault/v1/key-id', scope, type, credentialId)))` verified on `list()`; P-256 SPKI validated on read; ES256 assertion + UV + origin + challenge verified on `sign()` and `add()`. |

All hashed and authenticated tuples use unambiguous binary TLV framing (`1-byte tag || 4-byte uint32 length || payload`, [`src/bytes.ts`](src/bytes.ts)), preventing boundary ambiguity and type collisions.

### 2.2 Hybrid Post-Quantum Key Hierarchy

```text
Unprotected vault: one non-extractable WebCrypto AES-256-GCM CryptoKey, encrypting each key directly
  (step 5 below; hybrid sealing would add nothing, as the key opening it would sit next to it)

Protected vault: hybrid wrapping key pair (ECDH P-256, FIPS 203 ML-KEM-768)
├─ Public half (in header, cleartext): { p256 (91B SPKI), mlKem768 (1,184B ek) }
│    └─ Used alone to seal new keys → generating keys NEVER needs unlock or prompt
└─ Private half, wrapped once per unlock method:
     ├─ secret    = passkey:  WebAuthn PRF output for encode('vault/v1/unlock', id), with UV
     │              password: HMAC-SHA-256(browser-held key, Argon2id(password, salt, 64 MiB, 3 passes, 1 lane))
     ├─ KEK_p256  = HKDF-SHA-256(secret, salt, 'vault/v1/unlock/p256')  → AES-256-GCM wrapKey('pkcs8')
     ├─ KEK_mlkem = HKDF-SHA-256(secret, salt, 'vault/v1/unlock/mlkem') → AES-256-GCM encrypt(64B seed)
     └─ AAD = encode('vault/v1/header', method.v, id, wrappingPublicKey.p256, wrappingPublicKey.mlKem768,
                     type, salt, passkey: credentialId, rpId | password: memory, passes)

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

- **Why the vault's `id` is in the PRF input:** the same passkey can unlock several vaults, one after another in the same browser included, and gives each another secret. One that leaked opens no other vault.
- **Why a browser-held key next to a password:** what a script reads from IndexedDB is no use for guessing elsewhere, as every guess needs an HMAC under a key it cannot export. It does not help against a copy of the whole profile (§1.2).
- **Password input:** strings are normalized to NFC, so that the same password typed on another keyboard matches; bytes are taken as they are. Argon2id runs in JavaScript, about 0.3–0.6 s on a desktop, while the page keeps drawing (gaps up to about 0.1 s) but its timers may wait. Its parameters are stored with each password, so new ones can use more.

### 2.3 Passkey Keys & Fresh-Device Recovery

Passkey keys are discoverable WebAuthn ES256 credentials (`residentKey: 'required'`, `userVerification: 'required'`). User verification and the RP ID hash are checked in `authenticatorData` on both creation and assertions, and the public key is read from there too. `user.id` is a 16-byte mark, random bytes so that multiple passkeys never overwrite each other at the authenticator (8 for a passkey of a scope, 16 for one that only unlocks), and up to 40 bytes of `appData`, which `add()` returns on any device. The mark says what the passkey is for, for good: a scope (`SHA-256(encode('vault/v1/passkey-scope', scope))[0..16]`), or only unlocking.

`sign()` uses `SHA-256(data)` as the WebAuthn challenge, or `data` itself with `{ prehashed: true }`: verifiers such as ERC-7913 ones get a 32-byte hash and expect it as the challenge. The signature is returned as the authenticator made it, so a verifier that accepts only low-S needs it normalized first.

On a fresh device, `scope.add('passkey')` runs a discoverable `get()`, verifies the scope mark in `userHandle`, and checks if the key is already stored (verifying the stored `publicKey` against the live assertion before returning it with 1 prompt). Otherwise it issues a second `get()` for that `credentialId` (waiting briefly for page focus on Safari) and recovers the unique P-256 SPKI public key shared by both ECDSA assertions, reconstructing the exact `id`, `publicKey`, and `appData` that `generate('passkey')` originally stored.

A passkey of a scope can unlock the vault as well. `protect()` and `addUnlockMethod()` with `key: { scope }` create one, reading the public key and the PRF output from the same prompt, and with `existing: true` they use one the user has, by the two assertions above, the first of which also returns the PRF output. The key record and the unlock method are committed in one transaction, or neither. The two stay independent afterwards: `delete()` removes the key, and `removeUnlockMethod()` the method. Vault asks for PRF whenever it creates a passkey, since some authenticators enable it only then.

The browser is never asked to forget a passkey of a scope once it is stored: whoever accepts its signatures still does after a `wipe()`. This also holds for one that no longer does anything in this vault.

### 2.4 Versioning, Migration, Eviction & Dependencies

- **Versioning:** the header, every unlock method, and every key record name their own version (`v`, [`src/versions.ts`](src/versions.ts)), and their kind or type, so that old and new ones can be stored side by side and replaced one by one. The IndexedDB version covers only the object stores. A build that comes across a newer version, or a well-formed name it does not know (`/^[a-z0-9-]{1,32}$/`), says `incompatible`, so the user reloads or updates; it does not touch the vault then, and `wipe()` refuses (an app that must start over can delete the database). Such a key is only listed as `unreadable`: it can be deleted, the other keys work, and `protect()`, which would have to re-seal it, throws. Anything else unexpected, an unknown field at a known version included, is `corrupted`. So is a database without the object stores, which Vault does not wipe either.

  How to change each part. The old reader always stays, and [`src/format.test.ts`](src/format.test.ts) keeps opening vaults stored by earlier versions:

  | What changes | How |
  |---|---|
  | A field of a record | Raise the `v` of that part, even to add a field |
  | How keys are sealed or wrapped, stronger password hashing | Raise the `v` of the key records or of the unlock method, and rewrite each at the next `unlock()`. The Argon2id parameters are stored already. New wrapping keys are a new vault to other tabs, which throw `replaced` until reopened |
  | A way to unlock | New `type` of method |
  | An algorithm to sign with, or another encoding of its keys or signatures | New key `type`: the name fixes the algorithm, encodings, and what is sealed. A passkey with another algorithm needs another scope mark too, and an algorithm whose public key cannot be recovered from signatures needs another way to `add()` it |
  | Chains, accounts | Nothing: they are `scope`, `label`, and `appData`, which mean nothing to Vault |
  | The app's domain | Passkeys keep the `rpId` they were created with, stored with each, and work while the page may use it. `unlock()` asks for those of the current `rpId`, or else of the first one |
  | The object stores | Raise the IndexedDB version and convert in `onupgradeneeded`. Older tabs let go of the database, and say `incompatible` |

  Fixed for good, as they are outside the vault or name things in it: scope names, the marks in passkeys, how a key's `id` is made, and every `vault/v1/…` constant, where `v1` is a part of the name.
- **Eviction & `navigator.storage.persist()`:** Vault never calls `navigator.storage.persist()` — persistence is origin-wide, prompts in Firefox, and offers no guarantee; the application decides. If storage is evicted (or deleted while open), `onversionchange` drops the connection, and the next call sees an empty vault, or throws `replaced` if the object had pinned a protected one. Applications expecting protection set `requireProtection`, so that `generate()` cannot quietly start an unprotected vault in its place.
- **Dependencies:** Three pinned packages from the `@noble` suite, with no dependencies outside it. `@noble/hashes` and `@noble/curves` are independently audited; `@noble/post-quantum@0.8.0` is currently self-audited only (not yet independently audited):
  - `@noble/hashes@2.5.0`: synchronous SHA-256 for deterministic `keyId()`, `rpIdHash`, and WebAuthn challenges before prompts (preserving user gestures), and Argon2id, absent from WebCrypto.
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
    Unlocked --> Locked: lock, close, or replaced
  }
  Unprotected --> Corrupted: header deleted or tampered
  Protected --> Corrupted: header deleted or tampered
  Unprotected --> Empty: wipe or eviction
  Protected --> Empty: wipe or eviction
  Corrupted --> Empty: wipe
```

- **Header pinning:** The first protected vault a `Vault` object reads or creates is pinned in memory by its `id` and wrapping public key. Every later transaction first compares storage with it; on any difference the call throws `replaced` (or `corrupted` or `incompatible`, if what is there cannot be read), the object locks, and nothing is written. That covers a tampered or evicted vault, and equally one that another tab wiped and set up again: the two cannot be told apart, so the app tells the user and calls `Vault.open()` again. If the pinned vault comes back, the object works again but stays locked. Only the object's own `wipe()` clears the pin. Unlock methods are not part of it, so tabs keep working while another one changes them.
- **Unlock methods:** `protect()` sets up the first one. `addUnlockMethod(current, added)` opens the private key with `current`, wraps it for `added`, and commits that only if storage still holds the same vault, next to whatever methods it has by then. `removeUnlockMethod()` needs the vault unlocked and keeps the last one. Neither touches a key record.
- **No signature without protection:** `sign()` throws `unprotected` for stored keys until `protect()`, so that no app can leave it out. Passkeys used as keys ask the user themselves, whether the vault is locked or not, even one that also unlocks it.
- **No downgrade:** No code path writes an unprotected header over a protected one. Failed `unlock()` writes nothing. Deleting the header while key records exist enters `Corrupted` (never `Empty`), recoverable only via `wipe()`. `wipe()` erases a vault whose header is absent or unreadable too (not a database that does not open, §2.4), but throws `replaced` rather than erase a valid one other than the pinned.
- **Whether to offer a passkey:** `Vault.hasDevicePasskey()` asks the browser whether this device itself can verify the user, and whether it knows PRF. `true` is not a promise: only the prompt can tell, so `protect()` leaves the vault as it was on `cancelled` and `unsupported`, and the app offers a password. `false` can be wrong too: browsers on iOS 26.2 other than Safari always said so, although passkeys worked. Then an app that only proposes a password loses little, and one that also leaves a way to ask for a passkey loses nothing. No list of devices or browsers is needed. `protect()` creates the passkey on this device unless asked for an `external` one, so that nobody is sent to look for their phone.
- **User gestures:** Every call that may show a WebAuthn prompt (`generate('passkey')`, `add('passkey')`, `sign(passkeyKey, ...)`, `protect()` on an unprotected vault, and `unlock()` and `addUnlockMethod()` with cached credential ids) calls `navigator.credentials.create/get` synchronously before its first `await`. Two calls read storage first while the object has not yet seen a protected vault: `unlock()`, and creating or adding a passkey with `requireProtection`. `Vault.open()` sees one that already exists, so this only concerns vaults another tab protected since; calling `state()` beforehand, for example from `onChange()`, avoids it.

---

## 4. Concurrency & ACID Guarantees

IndexedDB transactions auto-commit in Firefox and WebKit if an `await` settles in a non-IDB task (including `crypto.subtle`). All asynchronous cryptography therefore executes **outside** IndexedDB transactions (only the header is parsed inside them, synchronously), followed by a single atomic `readwrite` transaction (`{ durability: 'strict' }`) over `['meta', 'keys']` that re-checks preconditions:

- **Concurrent first-time setup:** Two tabs calling `generate()` on an empty vault each prepare a candidate header and sealed key; the winner inserts the header, and the loser detects the mismatch inside its commit transaction and encrypts the generated key under the winning header (up to 3 attempts, else retryable `unavailable`).
- **Atomic `protect()`:** Fails without prompting if this object already pinned a protected vault; otherwise sets up the unlock method (checking UV and `rpIdHash` of a passkey), generates a hybrid wrapping key pair, re-seals every key outside any transaction, and commits the new header and all keys in one `durability: 'strict'` transaction only if the header and the set of key ids are unchanged (Vault never changes a stored key otherwise, and derives its id from it). If it fails, it asks the browser to forget the passkey it created, once a fresh read shows that storage does not name it.
- **Concurrent `add('passkey')`:** Commits via optimistic header checks without re-prompting, and if another tab inserted the same `[scope, id]` concurrently, verifies the stored record's `publicKey` matches the recovered public key before returning it. `protect()` and `addUnlockMethod()` do the same for a passkey that is a key too, inside their transaction.
- **Stale contexts & notifications:** `openDatabase` handles `onblocked`, aborts upgrades if closed mid-open, aborts transactions that have not committed when `close()` is called, and closes immediately on `onversionchange` so upgrades/deletes never stall. After every committed write that mutates storage, a best-effort data-free `'changed'` message is sent over `BroadcastChannel('libid-vault:' + name)`.

### 4.1 Formal Verification (Quint / TLC)

What one tab does to its own state and to storage is written once, as pure functions mirroring `unlock.ts`, `scope.ts`, and `protect.ts` and split at their `await`s ([`spec/protocol.qnt`](spec/protocol.qnt), in [Quint](https://quint-lang.org/)). Two environments then run that same protocol, and TLC checks every reachable state of each (`pnpm spec:verify`); a third model covers the database connection. An audit kept apart from the protocol watches each step and records any violation.

| Spec | Environment | Verified in every reachable state |
|---|---|---|
| [`spec/adversary.qnt`](spec/adversary.qnt) | One tab, while a storage writer may put **any** header and key records in IndexedDB before every step: swaps, partial edits, downgrades, eviction, garbage, replays, and restoring the original, in any order | Nothing is sealed to, written next to, or deleted beside any vault but the pinned one; the pin changes only through the tab's own `wipe()`; `replaced`, `lock()`, and `close()` end the unlocked state and every `unlock()` in flight; `requireProtection` never stores a key unprotected; an unlocked vault, or one that gets another unlock method, is one the user made |
| [`spec/vault.qnt`](spec/vault.qnt) | Two honest tabs, each with one write, one `unlock()`, and one `addUnlockMethod()` in flight, over any number of wipes, re-protects, and reopens | All of the above for both tabs; no stored key is lost, resurrected, or sealed to another header, and a passkey that is both is stored as both or not at all; no keys without a header; no unlock method is lost, resurrected, or left opening another vault, and one always remains |
| [`spec/connection.qnt`](spec/connection.qnt) | `Connection` and `openDatabase` under blocked upgrades, version changes, forced closes, and `close()` | No open handle, new store, or waiting caller after `close()`; a transaction still running either commits, and its writer is told so, or is aborted, so a caller told the vault is closed has written nothing |

The state spaces of the first two are finite because ids are reused once nothing refers to them, which bounds what exists at one moment rather than how long it runs: two header ids, and in `vault.qnt` one generated key next to an external passkey that either tab may add, alone or with `protect()`, or, in a run of its own, up to two unlock methods and no keys. A third run of each adds that passkey as a key and an unlock method at once, next to another method, with a single header id. `pnpm spec:run` simulates larger bounds of these two at random. `connection.qnt` covers two calls and up to three attempts to open the database. The specs model the code by hand: [`src/concurrency.test.ts`](src/concurrency.test.ts) and [`src/protection.test.ts`](src/protection.test.ts) test the same interleavings against the code itself.

### 4.2 Symbolic Cryptographic & Stateful Protocol Verification (Tamarin Prover)

The hybrid post-quantum sealing envelope (`ECDH P-256 + ML-KEM-768 -> Dual-PRF HKDF-SHA-256 -> AES-256-GCM`), WebAuthn PRF domain-separated dual-KEK wrapping, the browser-held key of unprotected vaults, header & key metadata AAD binding (both absent and tagged optional labels), active storage-read re-sealing during `protect()`, post-sign key-substitution verification, and an authoritative linear vault lifecycle (`'empty' -> 'unprot' -> 'migrating' -> 'prot' -> 'empty'` via a single injective `VaultState` fact, with **zero lifecycle restrictions** — only `restriction Equality`) are formally proved in one [Tamarin Prover 1.13](https://tamarin-prover.com/) model ([`spec/crypto.spthy`](spec/crypto.spthy), checked by `pnpm spec:crypto` via [`spec/verify-tamarin.mjs`](spec/verify-tamarin.mjs) with `--quit-on-warning` and full derivation checks) under an active Dolev-Yao IndexedDB storage adversary with `Unlock_Oracle`, `Sign_Oracle`, `Storage_Reseal_Key`, and per-epoch / per-rotation compromise oracles. It treats the secret of every unlock method as random bytes; a second, small model ([`spec/password.spthy`](spec/password.spthy)) shows what a password needs for that:

| Category | Verified Lemmas (`29/29` and `7/7`, zero well-formedness/derivation warnings) |
|---|---|
| **Non-vacuity reachability witnesses** (`9` `exists-trace`) | `reach_unlock_header`, `reach_unlock_added_method`, `reach_resealed_key_sign_no_label`, `reach_post_upgrade_key_sign_tagged_label`, `reach_classical_compromise`, `reach_pq_compromise`, `reach_both_halves_break_recovers_key`, `reach_prf_leak_recovers_key`, `reach_wipe_unprotected_and_reprotect`. Confirms honest unlock, active storage-read re-seal + sign (`no_label`), post-upgrade lock-free keygen + sign (`tagged_label`), legitimate post-wipe unprotected generation + independent re-protection, and key recovery when both halves or the PRF secret leak. |
| **Authoritative linear lifecycle safety** (`6` `all-traces`, zero lifecycle restrictions) | `protected_phase_locked_until_wipe`, `rotation_never_reused_after_wipe`, `no_downgrade_without_wipe`, `no_double_protect_without_wipe`, `no_keygen_under_wiped_rotation`, `no_reseal_after_protect_commit`. Proved directly from the injective `VaultState` multiset transitions: no unprotected generation or second protection without an intervening `wipe()`, no key generation under a wiped rotation, and no re-sealing after `protect()` commits. |
| **Hybrid PQ/classical secrecy & per-key rotation isolation** (`11` `all-traces`) | `unprot_key_identifies_vault_epoch`, `secrecy_prf_secret`, `secrecy_unprot_key`, `secrecy_wrapping_mlkem_seed_under_classical_break`, `secrecy_wrapping_p256_sk_under_pq_break`, `secrecy_sealed_pq_shared_secret`, `secrecy_sealed_ephemeral_dh`, `secrecy_sealed_ecdh_shared_secret`, `secrecy_post_upgrade_key_hybrid`, `secrecy_preupgrade_key_scoped`, `secrecy_resealed_preupgrade_key_hybrid`. Proves: (a) quantum break of classical P-256 + `KEK_p256` + per-key ephemeral ECDH never exposes `mlKemSeed`, `pq_ss`, or any sealed key; (b) break of ML-KEM-768 + `KEK_mlkem` + `pq_ss` never exposes `p256PrivateKey`, `ecdh_ss`, or any sealed key; (c) leaking pre-upgrade unprotected keys never exposes post-upgrade keys (`protect()` rotation forward secrecy); and (d) compromise is scoped strictly to a key's own unprotected epoch or a rotation that actually sealed that key. |
| **Authenticity, AAD integrity & key-substitution resistance** (`3` `all-traces`) | `header_aad_authenticity` (an unlock method opens only the vault it was set up for, by `protect()` or `addUnlockMethod()`, unless a method's secret or both halves compromised), `key_substitution_resistance` (unconditional `sk_rec = sk_h` for protected-session signatures via post-sign verification against `record.publicKey`), and `key_metadata_aad_integrity` (any protected-session signature under an honest key's `publicKey` authenticates exact `scope`, `id`, `type`, `createdAt`, and optional `label`, discharging only if that key's own unprotected epoch or a rotation that actually sealed it was compromised). |
| **Passwords** (`password.spthy`: `4` `all-traces`, `3` `exists-trace`) | `secrecy_password`, `secrecy_browser_key`, `password_needs_browser_key_too` (the vault stays closed while either the password or the browser-held key is secret), and `unlocked_vault_is_the_users` (what a password unlocks was set up with it, whatever storage holds, unless someone else knows it). Witnesses: `reach_unlock`, `reach_both_leaks_open_the_vault`, `reach_known_password_plants_vault`. |

**Model boundary (matching §1.2):** `Unlock_Oracle`, `Sign_Oracle`, and `Storage_Reseal_Key` all consume active Dolev-Yao storage inputs (`In(...)`). `Sign_Oracle` models protected-session signing (`!UnlockedSession` established via `Unlock_Oracle`); unprotected-mode signing is not modeled separately because its key resides in the browser profile per §1.2, though it runs the same `keyAad` + post-sign verification path in `src/key-types/sealed.ts`. `Generate_Key_Protected` seals to the vault's own public key; that the code never seals to any but the pinned header, which is the vault's own once `unlock()` has succeeded, is what [`spec/adversary.qnt`](spec/adversary.qnt) checks, and `header_aad_authenticity` here justifies its assumption that a storage writer cannot set up an unlock method the user's passkey opens; `unlocked_vault_is_the_users` does so for a password.

---

## 5. Public API & Usage

```ts
import { keccak_256 } from '@noble/hashes/sha3.js'
import { Vault } from '@libid/vault'

// `requireProtection: true` refuses to store keys until the vault is protected
const vault = await Vault.open()
const scope = vault.scope('https://app.example')

// Check once on load (outside click handlers) whether to offer a passkey first
const hasDevicePasskey = await Vault.hasDevicePasskey()

// Classical & post-quantum keys generate without unlocking or prompting
const edKey = await scope.generate('ed25519', { label: 'Identity' })
const evmKey = await scope.generate('secp256k1', { label: 'EVM Session' })
const pqKey = await scope.generate('ml-dsa-65', { label: 'PQ Root' })

// The first signature needs protection. Start a passkey prompt directly from its own click handler
// with no preceding await so browser user gesture activation is preserved.
onProtectClick(() => vault.protect()) // atomic upgrade to hybrid sealing (leaves this tab unlocked)
onPasswordSubmit((password) => vault.protect({ type: 'password', password }))

const msg = new TextEncoder().encode('hello')
const edSig = await scope.sign(edKey, msg)
const pqSig = await scope.sign(pqKey, msg, { context: new TextEncoder().encode('app.v1') })

// Ethereum / EVM ecrecover signing without Vault knowing about keccak256
const digest = keccak_256(msg)
const ethSig = await scope.sign(evmKey, digest, { prehashed: true })
// ethSig.bytes = 64B compact low-S (r || s), ethSig.recovery = 0 | 1 (v = 27 + recovery)

// 1 prompt or password per context when vault.state() === 'locked'
onUnlockClick(() => vault.unlock())
onUnlockSubmit((password) => vault.unlock({ type: 'password', password }))

// More ways to unlock, each added by proving one there is
onAddSecurityKeyClick(() =>
  vault.addUnlockMethod({ type: 'passkey' }, { type: 'passkey', external: true }),
)
onRemoveClick((method) => vault.removeUnlockMethod(method.id)) // from vault.unlockMethods()

// Passkeys as keys
onCreatePasskeyClick(() => scope.generate('passkey', { label: 'Laptop' }))
onSignPasskeyClick((pk) => scope.sign(pk, msg))
onRecoverPasskeyClick(() => scope.add('passkey')) // fresh device recovery

// Or one passkey that also unlocks, and carries some bytes of the app's own
const key = { scope: 'https://app.example', label: '@alice', appData: address }
onProtectClick(() => vault.protect({ type: 'passkey', key }))
const existing = { scope: 'https://app.example', existing: true }
onNewDeviceClick(() => vault.protect({ type: 'passkey', key: existing })) // returns `appData` too
```

All operational errors (IndexedDB, WebCrypto, WebAuthn, corruption, version mismatch) are `VaultError` with exhaustive `code` (`unavailable`, `corrupted`, `incompatible`, `not-found`, `cancelled`, `unsupported`, `wrong-password`, `locked`, `protected`, `unprotected`, `last-method`, `replaced`) and `retryable` (`true` only for `unavailable`). Programming errors (closed vault, invalid arguments, unknown option keys) throw `InvalidStateError` or `TypeError` before touching storage or prompting. On `replaced`, close the vault, tell the user it changed, and open it again.

---

## 6. Alternatives Considered & Rejected

| Topic | Chosen | Rejected | Reason & Trade-off |
|---|---|---|---|
| **Language** | Pure TypeScript (`WebCrypto` + `@noble/*`) | Rust compiled to WASM (`wasm-bindgen`) | Keeps `P-256`, `AES-256-GCM`, `Ed25519`, and `HKDF` keys as browser non-extractable `CryptoKey`s (WASM linear memory is readable from same-origin JS anyway), avoids `.wasm` loading / `wasm-unsafe-eval` CSP friction, and fits `libID`'s pure-TS workspace. Trade-off: JS memory zeroization is best-effort rather than deterministic `zeroize`. |
| **Protected storage sealing** | Hybrid `ECDH P-256 + ML-KEM-768` | Pure P-256 ECIES; or symmetric key + staging queue | Pure P-256 is vulnerable to harvest-now-decrypt-later quantum attacks on stored `ml-dsa-65` keys. A symmetric-only key cannot seal new keys while locked without an unencrypted or differently keyed staging area. Hybrid KEM gives quantum resistance + classical hardening + lock-free generation; trade-off is ~1.1 KB per key ciphertext and re-sealing on `protect()`. |
| **secp256k1 digest & recovery** | Default SHA-256 + optional `{ prehashed: true }` (32B); always returns `{ bytes, recovery }` | Always SHA-256 without recovery id; or always requiring 32B digest | Supports Ethereum `keccak256` + `ecrecover` without Vault knowing about keccak/Ethereum, while preserving polymorphic `scope.sign(anyKey, arbitraryBytes)`. |
| **Replaced vault** | Pin one vault per `Vault` object by its `id` and wrapping public key; reopen if it changes | Adopt a new vault; or pin the whole header | A new vault may as well be an attacker's. Pinning the whole header would make every other tab reopen whenever an unlock method is added, and gains nothing: an edited method unlocks nothing. Trade-off: after another tab wipes and re-protects, this tab has to be reopened. |
| **Before protection** | Generate and store keys, but sign nothing | Store nothing before `protect()` (`requireProtection` does that); or sign as well | An app can register a key without a prompt, before the user has decided to stay. Refusing to sign keeps it from becoming a way of working. Trade-off: that first key was readable in the profile until `protect()`. |
| **Unlocking without a passkey** | Password, stretched with Argon2id and an HMAC under a browser-held key | PBKDF2 from WebCrypto | PBKDF2 needs no JavaScript hash, but is far cheaper to guess on GPUs. Trade-off: about half a second per unlock, and longer on slow phones. |
| **Password strength** | Any password that is not empty | Minimum length or a strength estimate | Rules belong where the user is asked, with the wording and the reason. |
| **Concurrency** | Optimistic retry over single IndexedDB transactions | Web Locks API | IndexedDB transactions already serialize storage mutations and avoid holding locks across user-interactive WebAuthn prompts. Trade-off: wasted crypto work under rare concurrent races. |
| **Key types** | Registry in `key-types.ts` (`KeyType` contract) | Core `switch (type)` | Adding `ml-dsa-44`, `ml-dsa-87`, or another scheme is a local addition with zero core edits (enforced by unit test in `src/vault.test.ts`). |

---

## 7. Known Limitations

- **Post-quantum library audit status:** `ml-dsa-65` and the ML-KEM-768 half of hybrid sealing rely on `@noble/post-quantum@0.8.0`, which has been self-audited by its author but has not yet undergone an independent third-party audit; storage sealing retains classical WebCrypto ECDH P-256 as a hybrid fallback.
- **No recovery:** losing every unlock method loses all sealed keys; `wipe()` is the only way to start over.
- **Not tried on real devices:** how long Argon2id takes on phones, and whether Safari still accepts the click after it when `addUnlockMethod()` creates a passkey from a password, or a third prompt when it proves one passkey and adds an existing one. If not, it fails with `cancelled` and changes nothing.
- **Orphan credentials at passkey providers:** `scope.delete()` on a passkey key, `wipe()` while locked, wiping the vault or removing an unlock passkey through a `Vault` object that neither created that passkey nor unlocked with it, closing the vault or page during `protect()` or while a passkey is being created, or a `generate('passkey')` that fails after its prompt, leave a credential at the user's authenticator/provider (relevant to YubiKey resident-key slot limits). So does everything done with a passkey that also signs (§2.3), but for the `protect()` or `addUnlockMethod()` that failed to store it. Otherwise, after a failed `protect()`, `removeUnlockMethod()`, or a `wipe()` while unlocked, Vault asks for its removal through the WebAuthn Signal API where the browser has it. Unlock passkeys include their creation date to help users distinguish active from stale credentials.
- **Best-effort `BroadcastChannel`:** notifications can be lost if a tab closes immediately after commit or in opaque origins; external edits outside Vault are not notified.
- **Browser passkey/PRF matrix:** Chromium virtual-authenticator WebAuthn/PRF paths are fully automated in Playwright; Firefox and Safari real hardware/platform authenticator quirks (two-step `hmac-secret`, Safari focus delay, Safari < 26.4 lacking security-key PRF) are handled in code and unit-tested via mocks, and require physical authenticators for live verification.
