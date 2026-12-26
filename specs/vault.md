---
title: Vault
description: libID specification of the browser key vault; threat model, storage format, hybrid post-quantum sealing, passkeys, versioning, lifecycle, and concurrency.
---

# Vault

Part of the [libID protocol specification](libid.md).

Vault keeps private keys in the browser's IndexedDB, protected by passkeys or a
password, and seals them to a post-quantum hybrid key pair. It has two parts:

- A **vault** is a named set of keys. It generates, lists, and deletes them, and
  signs with them; private keys never leave it.
- A **lock** protects all the vaults behind it. It holds the ways to unlock
  them, passkeys and a password, and one unlock opens every vault, in that tab
  only, until it is locked or closed.

A lock and its vaults are stored in one database, so that a change that concerns
several vaults, such as protecting or wiping them, is one transaction. Another
lock is another database: the two share nothing.

This document defines what Vault guarantees and against whom, what it
stores, and how it behaves. It names operations as `@libid/vault` does. Their
signatures and options, dependencies, and test evidence belong to
[that package](https://github.com/libid-org/libID/tree/main/ts/packages/vault).

## 1. Threat Model

### 1.1 Assets

| Asset | Storage & lifetime |
|---|---|
| Sealed private keys (`ed25519`, `secp256k1`, `ml-dsa-65`) | IndexedDB; never returned by any API. **Unprotected:** encrypted under one AES-256-GCM key. **Protected:** sealed to the lock's hybrid wrapping public key (`P-256 + ML-KEM-768`) |
| Passkey private keys & unlock passkeys | Hardware/platform authenticator only |
| Unprotected lock's AES-256-GCM key | IndexedDB, as a non-extractable WebCrypto `CryptoKey` |
| Protected lock's hybrid wrapping private key pair (opens all sealed keys) | IndexedDB, with the P-256 private key (`wrapKey('pkcs8')`) and the 64-byte ML-KEM-768 seed each encrypted, once per unlock method, under its own AES-256-GCM key derived from that method's 32-byte secret |
| Secret of an unlock method: a passkey's PRF output, or `HMAC(browser-held key, Argon2id(password))` | Memory only during `protect()` / `unlock()` / `addUnlockMethod()`, imported as a non-extractable HKDF `CryptoKey`, and source bytes wiped |
| Browser-held key next to a password | IndexedDB, as a non-extractable WebCrypto `CryptoKey` (HMAC-SHA-256) |
| Public key metadata (`id`, `vault`, `type`, `publicKey`, `createdAt`, `label`) | IndexedDB in the clear; not secret |

### 1.2 Adversaries & Guarantees

Trusted base: the browser engine, WebCrypto, IndexedDB, OS process isolation,
and origin isolation. Out of scope: compromised browser/OS/extensions, physical
side-channel attacks against JS curve/lattice execution, and preventing XSS
inside the lock's own origin.

| Adversary or event | Mode | Guaranteed | Not guaranteed |
|---|---|---|---|
| **Offline copy of browser profile or disk** (including harvest-now-decrypt-later quantum adversary) | Unprotected | No private key bytes are stored in plaintext; the key that opens them is a non-extractable WebCrypto `CryptoKey`. | **Not protected against disk compromise:** the browser stores the `CryptoKey`'s bytes inside the profile, so a profile copy can open every key. This is what a key generated without any prompt costs. It cannot sign here before `protect()`, but a copy made earlier still opens it, so replace such a key with one generated afterwards. |
| | Protected | Both wrapping private halves are encrypted at rest under `HKDF-SHA-256(unlock secret) -> AES-256-GCM`, and every sealed key is additionally encrypted under hybrid `P-256 + ML-KEM-768 -> AES-256-GCM`. `protect()` creates a new key pair, so what an unprotected lock leaked cannot open keys generated later. | **A quantum computer needs no sealed key to forge `ed25519`, `secp256k1`, or passkey signatures:** their public keys are stored in the clear, and it derives the private key from those. Post-quantum sealing protects `ml-dsa-65` keys. A profile copy **plus** an unlock passkey (or the cloud account syncing it) opens sealed keys. **With a password, a profile copy lets an attacker guess it offline:** the browser-held key is in the copy too, so only the password's strength and Argon2id (64 MiB, 3 passes per guess) stand in the way. IndexedDB overwrites (`protect()`, `delete()`, `wipe()`, `removeUnlockMethod()`) are logical, and a removed method or old password still opens copies made before: Chromium's LevelDB/SQLite files and SSD flash blocks may retain pre-upgrade unprotected headers or old records until compacted/overwritten. For maximum confidentiality, call `protect()` on an empty lock before generating sensitive keys. |
| **Storage writer** (same-origin script or profile editor) adds, modifies, swaps, or deletes records | Both | Reads are strictly parsed (deterministic `id`, unknown fields, wrong `v`, out-of-range `createdAt`, wrong store schema, bad `CryptoKey` attributes, invalid public keys, impossible lengths, keys without a header) and fail closed with `corrupted`. A malformed key record breaks only itself: `list()` reports it as `unreadable`, `delete()` removes it, and `protect()` refuses to run while it exists, naming it in the error. `sign()` catches edits to `label`, `createdAt`, ciphertext, or the key itself through AAD and post-sign verification; `add('passkey')` verifies an existing record's `publicKey` and `appData` against the live assertion. **Header pinning (§3):** once a `Lock` object has seen a protected lock, it uses and stores no key while storage holds any other, whether swapped, downgraded, evicted, or set up again. Editing its unlock methods can only keep the user from unlocking: a method opens no lock but the one it was set up for, and Vault never asks the browser to forget a passkey that storage names. A new object pins what it finds, but a successful `unlock()` proves that the lock was made with the user's own passkey or password. With `requireProtection`, no private key is ever stored in an unprotected lock, including after eviction. That of a passkey never is stored. | **Before the first `unlock()`** of a new `Lock` object, a planted protected header is believed: keys generated then are sealed to whoever planted it, so unlock before generating keys that matter. With a password, that proves nothing against someone who knows it. `unlock()` does not prove the header is the *latest* one. An unprotected lock can be replaced unnoticed; `requireProtection` only keeps new keys out of one. A malformed record under a vault name no app can use blocks `protect()` until `wipe()`. `protect()` notices keys added or removed meanwhile, but not an existing record edited in place, which could as well be edited right after. A freshly synthesized, self-consistent key record looks like a legitimate one, and silent deletion of one is not detected. A passkey record's `publicKey` and `appData` are authenticated by `sign()` and `add()` but not by `list()`, `appData` by `sign()` only if the authenticator returns the user handle, and its `label`/`createdAt` never are. |
| **Older consistent snapshot restored** | Both | — | **Not detected.** IndexedDB is the sole persistent store, so no external monotonic counter exists: deleted keys reappear and newer keys vanish. |
| **Malicious same-origin script or untrusted subdomain** | Unprotected | No API returns private key bytes; `Vault` exposes no reference to `Lock` or sibling vaults. | **Not a same-origin sandbox:** `sign()` refuses, but same-origin code can read IndexedDB directly and use the key there. Cross-consumer isolation requires separate origins (e.g. hosting Vault in a dedicated origin behind `@libid/popup`). |
| | Protected | While locked, same-origin code cannot sign with sealed keys. Adding an unlock method takes one the lock already has, even while unlocked. Passwords can be tried only in this browser, as the HMAC key next to them cannot be exported. While unlocked, the P-256 wrapping private key stays non-extractable inside WebCrypto and unlocked state lives only in private fields of one `Lock` instance until `lock()` or `close()`. | **Not protected against active same-origin XSS:** the PRF input is no secret, as the lock's `id` is stored in the clear, so malicious same-origin code that hooks or invokes `navigator.credentials.get()` during one user-approved prompt can capture the raw PRF output and decrypt current and future sealed keys offline or read a password as it is typed (and every origin that may use the `rpId`, by default `location.hostname`, can do so: subdomains of it and other ports; host Vault on a dedicated hostname with no untrusted subdomains, and set a parent domain as `rpId` only if all of it is trusted). With a passkey that also signs, the same prompt can sign anything else instead. Rotation requires `wipe()`. |
| **Lost unlock passkey or forgotten password** | Protected | Any other unlock method still works, and the last one cannot be removed. Failed `unlock()` writes nothing and never downgrades (`cancelled` if the passkey is missing or declined, `not-found` if another passkey answers, `wrong-password`). Listing and generating new keys still work; `wipe()` resets the lock. | **Without any unlock method left, all sealed keys are permanently unrecoverable** (no recovery/backup mechanism). |
| **Lost, deleted, or replaced passkey key** | Both | Key stays listed; `sign()` fails with `cancelled`. Caller can remove it via `vault.delete()`. | Browsers report both user decline and missing credential as `NotAllowedError` (`cancelled`); replaced credential is not protected. If the passkey also unlocks, the row above applies too: add another unlock method. |
| **Secrets in memory** | Both | `ed25519` private keys, P-256 wrapping private keys, and PRF HKDF keys exist only as WebCrypto `CryptoKey`s. `secp256k1` scalars, `ml-dsa-65` seeds/expanded keys, `ml-kem-768` seeds/decapsulation keys, raw PRF output buffers, password bytes, and what they are stretched to are zeroed via `wipeBytes()` in `finally` blocks and on `lock()` / `close()`. `lock()` dismisses an open `unlock()` prompt, `close()` dismisses every prompt, and after either, an `unlock()` or `protect()` still running never leaves the lock unlocked. | **Best-effort in JS:** a password passed as a string cannot be zeroed; pass bytes if that matters. JavaScript engines do not guarantee zeroization against GC copies, JIT spills, immutable `BigInt` temporaries created inside `@noble/curves` during `secp256k1` signing, or OS swap; `CryptoKey` handles remain alive until collected. |
| **Crash or tab close mid-operation** | Both | Every multi-record mutation commits in one IndexedDB `readwrite` transaction with `{ durability: 'strict' }` after all crypto finishes. | Hardware/OS failure beneath IndexedDB's own `strict` durability implementation is not tested. |

## 2. Storage Layout & Post-Quantum Key Hierarchy

### 2.1 IndexedDB Schema

A lock is one IndexedDB database, named after it (default `'vault'`), schema
version `1`, two object stores (`meta` with `keyPath: null` and `keys` with `keyPath: ['vault', 'id']`,
both validated on open):

| Store | Key | Record contents | Integrity check |
|---|---|---|---|
| `meta` | `'header'` | Unprotected: `{ v: 1, kind: 'none', id, key }` | Strict shape, 16-byte random `id`, exact `CryptoKey` type/extractability/algorithm/usages. |
| `meta` | `'header'` | Protected: `{ v: 1, kind: 'protected', id, wrappingPublicKey: { p256, mlKem768 }, methods }`, with one or more methods `{ v: 1, type: 'passkey', salt, credentialId, rpId, publicKeys, ...wrapped }` and at most one `{ v: 1, type: 'password', salt, memory, passes, key, ...wrapped }`, where `wrapped` is `{ p256Iv, wrappedP256PrivateKey, mlKemIv, wrappedMlKemSeed }` | Strict shape, bounded Argon2id parameters, exact `CryptoKey` attributes, on-curve P-256 SPKI, valid FIPS 203 §7.2 ML-KEM-768 modulus check; on `unlock()`, AES-GCM AAD over the lock's `id` and public keys and the method's fields, and the unwrapped seed checked against `mlKem768`. Keys without a header -> `corrupted`. |
| `keys` | `[vault, id]` | Sealed key: `{ v: 1, vault, id, type, publicKey, createdAt, label?, sealed: { iv, ciphertext, kem? } }`, with `kem: { ephemeralPublicKey, kemCiphertext }` in a protected lock | `id = base64url(SHA-256(encode('vault/v1/key-id', vault, type, publicKey)))` verified on `list()`; `vault` is the vault's name; AAD binds every stored field; post-sign verification catches key substitution. |
| `keys` | `[vault, id]` | Passkey key: `{ v: 1, vault, id, type, publicKey, credentialId, rpId, appData?, createdAt, label? }` | `id = base64url(SHA-256(encode('vault/v1/key-id', vault, type, credentialId)))` verified on `list()`; P-256 SPKI validated on read; ES256 assertion + UV + origin + challenge verified on `sign()` and on every prompt of `add()`. |

All hashed and authenticated tuples use unambiguous binary TLV framing
(`1-byte tag || 4-byte uint32 length || payload`), preventing boundary ambiguity
and type collisions.

### 2.2 Hybrid Post-Quantum Key Hierarchy

```text
Unprotected lock: one non-extractable WebCrypto AES-256-GCM CryptoKey, encrypting each key directly
  (step 5 below; hybrid sealing would add nothing, as the key opening it would sit next to it)

Protected lock: hybrid wrapping key pair (ECDH P-256, FIPS 203 ML-KEM-768)
├─ Public half (in header, cleartext): { p256 (91B SPKI), mlKem768 (1,184B ek) }
│    └─ Used alone to seal new keys → generating keys NEVER needs unlock or prompt
└─ Private half, wrapped once per unlock method:
     ├─ secret    = passkey:  WebAuthn PRF output for encode('vault/v1/unlock', id), with UV
     │              password: HMAC-SHA-256(browser-held key, Argon2id(password, salt, 64 MiB, 3 passes, 1 lane))
     ├─ KEK_p256  = HKDF-SHA-256(secret, salt, encode('vault/v1/unlock/p256'))  → AES-256-GCM wrapKey('pkcs8')
     ├─ KEK_mlkem = HKDF-SHA-256(secret, salt, encode('vault/v1/unlock/mlkem')) → AES-256-GCM encrypt(64B seed)
     └─ AAD = encode('vault/v1/header', method.v, id, wrappingPublicKey.p256, wrappingPublicKey.mlKem768,
                     type, salt, passkey: credentialId, rpId, ...publicKeys | password: memory, passes)

Per-key hybrid sealing:
  1. Ephemeral WebCrypto ECDH P-256 keypair → non-extractable HKDF base key (ecdhSecret never enters JS)
  2. ML-KEM-768.encapsulate(mlKem768)       → (kemCiphertext [1,088B], pqSecret [32B])
  3. info = SHA-512(encode('vault/v1/seal-p256-mlkem768', recP256, ephP256, recMlKem, kemCiphertext))
  4. AES-256-GCM key = HKDF-SHA-256(salt = pqSecret, IKM = ecdhSecret, info)   [Dual-PRF combiner]
  5. Encrypt/wrap key material with fresh 96-bit IV + AAD over all key record fields:
       - ed25519:   WebCrypto wrapKey('pkcs8') (private bytes never enter JS)
       - secp256k1: raw 32-byte scalar (validated 1 <= d < n on unseal)
       - ml-dsa-65: 32-byte FIPS 204 seed ξ (expanded to 4,032B signing key on demand & wiped)
```

- **Why Dual-PRF HKDF (`salt = pqSecret`, `IKM = ecdhSecret`,
  `info = SHA-512(transcript)`):**
  - `HKDF-Extract` computes `HMAC-SHA-256(pqSecret, ecdhSecret)`. If a quantum
    computer breaks P-256, `pqSecret` keys HMAC-SHA-256 as a 256-bit PRF; if
    ML-KEM-768 were ever broken, `ecdhSecret` provides ~256 bits of min-entropy
    extracted by HMAC-SHA-256.
  - Hashing the transcript with SHA-512 (64 bytes) binds both public keys and
    both ciphertexts while staying well under OpenSSL/WebCrypto's 1,024-byte
    HKDF `info` cap. (Note: AES-GCM itself is not key-committing; key
    substitution against a sealed record is caught by post-sign signature
    verification against `record.publicKey`.)
  - Every symmetric cipher is AES-256-GCM (128-bit post-quantum security against
    Grover's algorithm).

- **Why the lock's `id` is in the PRF input:** the same passkey can unlock
  several locks, one after another in the same browser included, and gives each
  another secret. One that leaked opens no other lock.
- **Why a browser-held key next to a password:** what a script reads from
  IndexedDB is no use for guessing elsewhere, as every guess needs an HMAC under
  a key it cannot export. It does not help against a copy of the whole profile
  (§1.2).
- **Password input:** strings are normalized to NFC, so that the same password
  typed on another keyboard matches; bytes are taken as they are. Argon2id runs
  in JavaScript, about 0.3–0.6 s on a desktop, while the page keeps drawing
  (gaps up to about 0.1 s) but its timers may wait. Its parameters are stored
  with each password, so new ones can use more.

### 2.3 Passkey Keys & Fresh-Device Recovery

Passkey keys are discoverable WebAuthn ES256 credentials
(`residentKey: 'required'`, `userVerification: 'required'`). User verification
and the RP ID hash are checked in `authenticatorData` on both creation and
assertions, and the public key is read from there too. `user.id` is a 16-byte
mark, 8 random bytes so that multiple passkeys never overwrite each other at the
authenticator, and up to 40 bytes of `appData`, which `add()` returns on any
device. The mark says for good who made the passkey: vaults of one name, on
whatever device (`SHA-256(encode('vault/v1/passkey-key', vault))[0..16]`), or a
lock (`SHA-256(encode('vault/v1/passkey-unlock'))[0..16]`). `add()` accepts one
made by a vault of the same name or by a lock.

`sign()` uses `SHA-256(data)` as the WebAuthn challenge, or `data` itself with
`{ prehashed: true }`: verifiers such as ERC-7913 ones get a 32-byte hash and
expect it as the challenge. The signature is returned as the authenticator made
it, so a verifier that accepts only low-S needs it normalized first.

On a fresh device, `vault.add('passkey')` runs a discoverable `get()`, verifies
the vault mark in `userHandle`, and checks if the key is already stored
(verifying the stored `publicKey` against the live assertion before returning it
with 1 prompt). Otherwise it issues a second `get()` for that `credentialId`
(waiting briefly for page focus on Safari) and recovers the unique P-256 SPKI
public key shared by both ECDSA assertions, reconstructing the exact `id`,
`publicKey`, and `appData` that `generate('passkey')` originally stored.

Any passkey can unlock the lock and be a key. `protect()` and
`addUnlockMethod()` create one, or with `use` ask for the PRF output of one there
is, by its credential id or, with `'existing'`, whichever the user picks. That
neither reads nor writes a key record, and the two stay independent: `delete()`
removes the key, and `removeUnlockMethod()` the method. Vault asks for PRF
whenever it creates a passkey, since some authenticators enable it only then.

An unlock method stores what is known of the passkey's public key when it is set
up, in `publicKeys`: the key itself if the passkey was just created, or the two
that one signature leaves possible. They are public, and bound by the AAD, so a
method edited to name another key no longer unlocks.

The signature that unlocks the lock then leaves one key. So with
`{ unlock: lock }`, `add()` stores the passkey that unlocks the lock as a key
with that one prompt, or without any if it has unlocked the lock before or was
just created for it. That takes no other passkey, and ends with `cancelled` if
the lock is locked or wiped meanwhile. If its key is not settled yet, or the
authenticator left out the user handle, it prompts again. What it goes by
without a prompt of its own is the key returned at creation, or that a signature
made with UV for the relying party fits a key in `publicKeys`; the origin and
challenge of the prompt that unlocks are not checked, as nothing depends on them.

The `Lock` remembers all that in memory. Without `{ unlock }`, `add()` still has
the user pick a passkey, but needs no second assertion if it is the one that last
unlocked the lock or was set up for it.

Such a passkey can sign and unlock with one prompt: with `{ unlock: lock }`,
`sign()` asks for the PRF output together with the signature. It unlocks the
lock only after the signature has been verified, and returns the signature only
if that worked. It takes the `Lock`, so that code with only a `Vault` still
cannot unlock anything.

The browser is asked to forget a passkey only if Vault just created it and could
not set it up. After a `wipe()`, one may still unlock another device it is synced
to, and whoever accepts its signatures still does.

### 2.4 Versioning, Migration & Eviction

- **Versioning:** the header, every unlock method, and every key record name
  their own version (`v`), and their kind or type, so that old and new ones can
  be stored side by side and replaced one by one. The IndexedDB version covers
  only the object stores. A build that comes across a newer version, or a
  well-formed name it does not know (`/^[a-z0-9-]{1,32}$/`), says
  `incompatible`, so the user reloads or updates; it does not touch the lock
  then, and `wipe()` refuses (an app that must start over can delete the
  database). Such a key is only listed as `unreadable`: it can be deleted, the
  other keys work, `protect()`, which would have to re-seal it, throws, and
  `wipe()` erases it with the rest. Anything else unexpected, an unknown field
  at a known version included, is `corrupted`. So is a database without the
  object stores, which Vault does not wipe either.

  How to change each part. The old reader always stays:

  | What changes | How |
  |---|---|
  | A field of a record | Raise the `v` of that part, even to add a field |
  | How keys are sealed or wrapped, stronger password hashing | Raise the `v` of the key records or of the unlock method, and rewrite each at the next `unlock()`. The Argon2id parameters are stored already. New wrapping keys are a new lock to other tabs, which throw `replaced` until reopened |
  | A way to unlock | New `type` of method |
  | An algorithm to sign with, or another encoding of its keys or signatures | New key `type`: the name fixes the algorithm, encodings, and what is sealed. A passkey with another algorithm needs another vault mark too, and an algorithm whose public key cannot be recovered from signatures needs another way to `add()` it |
  | Chains, accounts | Nothing: they are `vault`, `label`, and `appData`, which mean nothing to Vault |
  | The app's domain | Passkeys keep the `rpId` they were created with, stored with each, and work while the page may use it. A prompt can only ask for those of one `rpId`: `unlock()` takes the current one, or else that of the first passkey, and a `Lock` opened with the `rpId` of another asks for that |
  | The object stores | Raise the IndexedDB version and convert in `onupgradeneeded`. Older tabs let go of the database, and say `incompatible` |

  Fixed for good, as they are outside the lock or name things in it: vault
  names (not the lock's, which only names the database), the marks in passkeys, how a key's `id` is made, and every `vault/v1/…`
  constant, where `v1` is a part of the name.
- **Eviction & `navigator.storage.persist()`:** Vault never calls
  `navigator.storage.persist()` — persistence is origin-wide, prompts in
  Firefox, and offers no guarantee; the application decides. If storage is
  evicted (or deleted while open), `onversionchange` drops the connection, and
  the next call sees an empty lock, or throws `replaced` if the object had
  pinned a protected one. Applications expecting protection set
  `requireProtection`, so that no private key ends up in an unprotected lock
  that quietly took its place.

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

- **Header pinning:** The first protected lock a `Lock` object reads or
  creates is pinned in memory by its `id` and wrapping public key. Every later
  transaction first compares storage with it; on any difference the call throws
  `replaced` (or `corrupted` or `incompatible`, if what is there cannot be
  read), the object locks, and nothing is written. That covers a tampered or
  evicted lock, and equally one that another tab wiped and set up again: the
  two cannot be told apart, so the app tells the user and calls `Lock.open()`
  again. If the pinned lock comes back, the object works again but stays
  locked. Only the object's own `wipe()` clears the pin. Unlock methods are not
  part of it, so tabs keep working while another one changes them.
- **Unlock methods:** `protect()` sets up the first one.
  `addUnlockMethod(current, added)` opens the private key with `current`, wraps
  it for `added`, and commits that only if storage still holds the same lock,
  next to whatever methods it has by then. `removeUnlockMethod()` needs the
  lock unlocked and keeps the last one. Neither touches a key record.
- **No signature without protection:** `sign()` throws `unprotected` for stored
  keys until `protect()`, so that no app can leave it out. Passkeys used as keys
  ask the user themselves, whether the lock is locked or not, even one that
  also unlocks it.
- **No downgrade:** No code path writes an unprotected header over a protected
  one. Failed `unlock()` writes nothing. Deleting the header while key records
  exist enters `Corrupted` (never `Empty`), recoverable only via `wipe()`.
  `wipe()` erases a lock whose header is absent or unreadable too (not a
  database that does not open, §2.4), but throws `replaced` rather than erase a
  valid one other than the pinned.
- **Whether to offer a passkey:** `Lock.hasDevicePasskey()` asks the browser
  whether this device itself can verify the user, and whether it knows PRF.
  `true` is not a promise: only the prompt can tell, so `protect()` leaves the
  lock as it was on `cancelled` and `unsupported`, and the app offers a
  password. `false` can be wrong too: browsers on iOS 26.2 other than Safari
  always said so, although passkeys worked. Then an app that only proposes a
  password loses little, and one that also leaves a way to ask for a passkey
  loses nothing. No list of devices or browsers is needed. `protect()` creates
  the passkey on this device unless asked for an `external` one, so that nobody
  is sent to look for their phone.
- **User gestures:** Every call that may show a WebAuthn prompt
  (`generate('passkey')`, `add('passkey')`, `sign(passkeyKey, ...)`, `protect()`
  on an unprotected lock, and `unlock()` and `addUnlockMethod()` with cached
  credential ids) calls `navigator.credentials.create/get` synchronously before
  its first `await`. Only `unlock()`, and `sign()` and `add()` with `unlock`, read
  storage first, while the object has not yet seen that the passkey unlocks the
  lock.
  `Lock.open()` sees what already exists, so this only concerns what another
  tab set up since; calling `state()` beforehand, for example from `onChange()`,
  avoids it.

## 4. Concurrency & ACID Guarantees

IndexedDB transactions auto-commit in Firefox and WebKit if an `await` settles
in a non-IDB task (including `crypto.subtle`). All asynchronous cryptography
therefore executes **outside** IndexedDB transactions (records are parsed inside
them, synchronously), followed by a single atomic `readwrite` transaction
(`{ durability: 'strict' }`) over `['meta', 'keys']` that re-checks
preconditions:

- **Concurrent first-time setup:** Two tabs calling `generate()` on an empty
  lock each prepare a candidate header and sealed key; the winner inserts the
  header, and the loser detects the mismatch inside its commit transaction and
  encrypts the generated key under the winning header (up to 3 attempts, else
  retryable `unavailable`).
- **Atomic `protect()`:** Fails without prompting if this object already pinned
  a protected lock; otherwise sets up the unlock method (checking UV and
  `rpIdHash` of a passkey), generates a hybrid wrapping key pair, re-seals every
  key outside any transaction, and commits the new header and all keys in one
  `durability: 'strict'` transaction only if the header and the set of key ids
  are unchanged (this build never changes a stored key otherwise, and derives
  its id from it) and no newer build has rewritten a key meanwhile
  (`incompatible`). If it fails, it asks the browser to forget the passkey it
  created, once a fresh read shows that storage does not name it.
- **Concurrent `add('passkey')`:** Commits via optimistic header checks without
  re-prompting, and if another tab inserted the same `[vault, id]` concurrently,
  verifies that the stored record's `publicKey`, `rpId`, and `appData` are those
  of the presented passkey before returning it.
- **Stale contexts & notifications:** `openDatabase` handles `onblocked`, aborts
  upgrades if closed mid-open, aborts transactions that have not committed when
  `close()` is called, and closes immediately on `onversionchange` so
  upgrades/deletes never stall. After every committed write that mutates
  storage, a best-effort data-free `'changed'` message is sent over
  `BroadcastChannel('libid-vault:' + name)`.

## 5. Formal Models

The protocol and its cryptography are modeled next to this document, in
[`specs/vault/`](https://github.com/libid-org/libID/tree/main/specs/vault).

What one tab does to its own state and to storage is written once, as pure
functions split where the implementation awaits
([`protocol.qnt`](https://github.com/libid-org/libID/tree/main/specs/vault/protocol.qnt),
in [Quint](https://quint-lang.org/)). Two environments then run that same
protocol, and TLC checks every reachable state of each; a third model covers the
database connection. An audit kept apart from the protocol watches each step and
records any violation.

| Spec | Environment | Verified in every reachable state |
|---|---|---|
| [`adversary.qnt`](https://github.com/libid-org/libID/tree/main/specs/vault/adversary.qnt) | One tab, while a storage writer may put **any** header and key records in IndexedDB before every step: swaps, partial edits, downgrades, eviction, garbage, replays, and restoring the original, in any order | Nothing is sealed to, written next to, or deleted beside any lock but the pinned one; the pin changes only through the tab's own `wipe()`; `replaced`, `lock()`, and `close()` end the unlocked state and every `unlock()` in flight; `requireProtection` never stores a private key unprotected; an unlocked lock, or one that gets another unlock method, is one the user made |
| [`vault.qnt`](https://github.com/libid-org/libID/tree/main/specs/vault/vault.qnt) | Two honest tabs, each with one write, one `unlock()`, and one `addUnlockMethod()` in flight, over any number of wipes, re-protects, and reopens | All of the above for both tabs; no stored key is lost, resurrected, or sealed to another header; no keys without a header; no unlock method is lost, resurrected, or left opening another lock, and one always remains |
| [`connection.qnt`](https://github.com/libid-org/libID/tree/main/specs/vault/connection.qnt) | `Connection` and `openDatabase` under blocked upgrades, version changes, forced closes, and `close()` | No open handle, new store, or waiting caller after `close()`; a transaction still running either commits, and its writer is told so, or is aborted, so a caller told the lock is closed has written nothing |

None of them tells vaults apart: a lock treats the keys of all its vaults alike.

The cryptography of §2.2 and the lock's lifecycle are proved in
[Tamarin](https://tamarin-prover.com/)
([`crypto.spthy`](https://github.com/libid-org/libID/tree/main/specs/vault/crypto.spthy))
against an attacker who controls storage: sealed keys stay secret if either
P-256 or ML-KEM-768 is broken, keys made after `protect()` stay secret if what
the unprotected lock held leaks, an unlock method opens only the lock it was
set up for, and there is no downgrade without `wipe()`. A second model
([`password.spthy`](https://github.com/libid-org/libID/tree/main/specs/vault/password.spthy))
shows that a password opens the lock only together with the browser-held key,
and that what it unlocks is the user's own.
