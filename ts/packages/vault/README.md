# `@libid/vault`

Browser-native private-key vault over IndexedDB with passkey or password protection, post-quantum keys and sealing, and strict ACID guarantees.

**Specification:** [Vault](https://lib.id/specs/vault/): threat model, storage format, cryptography, versioning, lifecycle, and concurrency. The [design notes](https://github.com/libid-org/libID/blob/main/ts/packages/vault/docs/design.md) cover tests, formal models, rejected alternatives, and known limits.

- **Vaults and a lock:** a `Vault` is a named set of keys. A `Lock` protects all the vaults behind it: unlocking it once opens every one. Code that is handed only a `Vault` cannot unlock or wipe anything, or reach other vaults.
- **No plaintext keys at rest:** private keys (`ed25519`, `secp256k1`, `ml-dsa-65`) are encrypted under a non-extractable browser key, or, once protected, sealed to a hybrid **ECDH P-256 + FIPS 203 ML-KEM-768 → HKDF-SHA-256 → AES-256-GCM** key pair only the user's passkey or password opens.
- **No signature without protection:** keys can be generated silently right away, but a stored key signs only once `lock.protect()` has sealed all of them to a passkey (WebAuthn PRF) or a password (Argon2id). It commits the new header and every key in one `durability: 'strict'` transaction. `Lock.open({ requireProtection: true })` stores no private key before that either.
- **Several ways to unlock:** add and remove passkeys, on this device or on a phone or security key, and one password, without touching the keys.
- **Bound to the lock it opened:** once a `Lock` object has seen a protected lock, any other in storage (tampered with, evicted, or set up again) makes every call that reaches storage throw `replaced`, or `corrupted` or `incompatible` if it cannot be read, and nothing is written. Only `wipe()` still works, if the header is missing or damaged, but not if a newer version wrote it.
- **One passkey for both:** a passkey can unlock the lock, be a signing key, or both. Protecting the lock and adding the key are separate, and either can come at any time. One prompt can unlock and sign, or unlock and add the key, at once, and so can the one that creates a passkey for the lock. Only a passkey from another device takes two: protect the lock with it first.
- **Cheap to add, gated to use:** generating sealed keys never prompts or unlocks, even while the lock is locked.
- **Pluggable key types:** `ed25519` (RFC 8032), `secp256k1` (SHA-256 or prehashed 32-byte digest with `recovery` for EVM `ecrecover`), `ml-dsa-65` (FIPS 204 post-quantum), and `passkey` (WebAuthn ES256 over a message or, for on-chain verifiers, a prehashed 32-byte digest, with UV verification and fresh-device 2-assertion recovery).
- **Fail-closed & multi-tab safe:** strict record validation, single-transaction ACID mutations, optimistic retry convergence, and `BroadcastChannel` change notifications.

## Usage

```ts
import { keccak_256 } from '@noble/hashes/sha3.js'
import { Lock, Vault } from '@libid/vault'

const lock = await Lock.open()
const vault = new Vault(lock, 'wallet') // more vaults may share the lock

// Check once on load (outside click handlers so user gestures stay intact) whether to offer a
// passkey first. Offer a password either way: the user can decline the passkey.
const hasDevicePasskey = await Lock.hasDevicePasskey()

// Generate classical & post-quantum keys (no prompt, no unlock)
const edKey = await vault.generate('ed25519', { label: 'Primary' })
const secpKey = await vault.generate('secp256k1', { label: 'EVM Session' })
const pqKey = await vault.generate('ml-dsa-65', { label: 'PQ Root' })

// Records this version cannot read are listed apart. `vault.delete()` accepts them, but delete only
// those whose `error.code` is `corrupted`: an `incompatible` one is a good key of a newer version.
const { keys, unreadable } = await vault.list()

// Protect before the first signature: `sign()` throws `unprotected` until then. Start a passkey
// prompt from its own user gesture (click handler) with no preceding await.
onProtectClick(() => lock.protect()) // passkey on this device
onProtectExternallyClick(() => lock.protect({ type: 'passkey', external: true }))
onPasswordSubmit((password) => lock.protect({ type: 'password', password }))

// Sign (private key material never leaves the vault)
const msg = new TextEncoder().encode('hello')
const edSig = await vault.sign(edKey, msg)
const pqSig = await vault.sign(pqKey, msg, { context: new TextEncoder().encode('app.v1') })
const ethSig = await vault.sign(secpKey, keccak_256(msg), { prehashed: true })
// ethSig = { type: 'secp256k1', bytes: Uint8Array(64), recovery: 0 | 1 }

// Unlock when lock.state() === 'locked', by a method in `await lock.unlockMethods()`
onUnlockClick(() => lock.unlock()) // 1 prompt
onUnlockSubmit((password) => lock.unlock({ type: 'password', password })) // may be `wrong-password`

// Add another way to unlock, by proving one there is. A new password replaces the old one.
onAddPasswordSubmit((password) =>
  lock.addUnlockMethod({ type: 'passkey' }, { type: 'password', password }),
)
onRemoveClick((method) => lock.removeUnlockMethod(method.id))

// Passkeys as keys, which work without protection. One carries up to 40 bytes of yours, such as an
// account address, which come back with `add()` on a new device.
onCreatePasskeyClick(() => vault.generate('passkey', { label: '@alice', appData: address }))
onSignPasskeyClick((passkey) => vault.sign(passkey, msg))
// One there is already, such as on a new device: 1 prompt if it unlocked the lock before, else 2
onAddPasskeyClick(() => vault.add('passkey'))

// Protect the lock with a passkey there is, instead of creating one: a key, or one the user picks
onProtectWithKeyClick((passkey) => lock.protect({ type: 'passkey', use: passkey }))
onNewDeviceClick(() => lock.protect({ type: 'passkey', use: 'existing' }))
// Then one prompt signs and unlocks, and the other keys can sign right after
onApproveClick((passkey) => vault.sign(passkey, msg, { unlock: lock }))
// Or it unlocks and adds the passkey as a key. No prompt if that passkey has unlocked the lock
onAddUnlockPasskeyClick(() => vault.add('passkey', { unlock: lock }))
// So a new user needs one prompt for a protected lock and a passkey as a key
onNewAccountClick(async () => {
  await lock.protect({ type: 'passkey', label: '@alice', appData: address })
  await vault.add('passkey', { unlock: lock })
})
```

Passkeys belong to the host name of the page. To use them on several subdomains, open each lock with their common domain, `Lock.open({ rpId: 'wallet.example' })`: every origin under it can then ask for them, so host nothing untrusted there. It cannot be changed for passkeys that exist: Vault remembers it with each, so keys go on signing if you change it, as long as the page may use both. One prompt only covers one domain, though. `unlock()` asks for passkeys of the current one, and for older ones only if the lock has none of it; `add()` and `'existing'` never find older ones. To use those, open the lock with their `rpId`, which `unlockMethods()` lists.

Choose the name of a vault for good, the same on every device: keys and passkeys carry a hash of it, so under another name `add()` finds none of them. A passkey that `protect()` created belongs to no vault, and any can add it. The name of a lock, `Lock.open({ name })`, only names its database: another one has vaults and unlock methods of its own.

**Keys can be lost for good.** They exist only in this browser profile, and Vault has no export or backup. Losing the last way to unlock loses every key sealed in the lock, so offer a second one. A user who clears the site's data, or a browser that evicts it, deletes all keys at once: ask for `navigator.storage.persist()`, which not every browser grants, and do not take an empty lock as proof of a new user. Never let such a key be the only way to something valuable. A passkey used as a key lives with its provider instead, and `add()` finds it again.

A key generated before `protect()` was readable to whoever copied the browser profile until then. Use it for what must not wait for a prompt, and replace it with one generated afterwards.

Vault takes any password that is not empty: how strong it has to be is up to the app, and matters, as whoever copies the browser profile can try passwords offline. `unlock()` checks it only while the lock is locked, so it does not confirm who is there in an unlocked one.

Whatever goes wrong in storage, WebCrypto or a passkey prompt is a `VaultError` with a `code`, and `retryable` is `true` only for `unavailable`. A closed lock or a wrong argument throws `InvalidStateError` or `TypeError` instead, before storage or a prompt is touched.

When the `code` is `'incompatible'`, a newer version of Vault wrote what is stored, for example in a tab opened after an update. Nothing is lost: have the user reload.

When it is `'replaced'`, another tab wiped the lock or something tampered with it. Close it, tell the user, and call `Lock.open()` again. In a newly opened protected lock, unlock before generating keys that matter: only `unlock()` proves it is the user's own.

## Requirements & Develop

Requires TypeScript >= 5.7 (for generic `Uint8Array<ArrayBuffer>` DOM declarations) or TypeScript 7, and a browser supporting IndexedDB and WebCrypto (`ECDH` P-256, `AES-GCM`, `HKDF`, `Ed25519`).

Run from `ts/packages/vault` (or via `pnpm -C ts --filter @libid/vault <script>`):

```sh
pnpm build            # emit dist/ ESM + .d.ts declarations
pnpm typecheck        # strict TypeScript check on src/
pnpm typecheck:e2e    # strict TypeScript check on e2e/ and demo/
pnpm test             # Vitest unit tests (crypto, corruption, mocked WebAuthn, concurrency)
pnpm test:coverage    # unit tests with V8 coverage
pnpm test:e2e         # Playwright E2E across Chromium, Firefox, and WebKit
pnpm spec:typecheck   # Quint type & effect check of the models in formal/vault
pnpm spec:test        # executable Quint scenario tests
pnpm spec:run         # high-speed Quint Rust simulator (30k randomized traces)
pnpm spec:verify      # exhaustive TLC model checking + observation search (requires Java 21 or newer)
pnpm spec:crypto      # Tamarin Prover unified stateful & hybrid PQ crypto proofs (36 lemmas)
pnpm demo             # start interactive local demo page via Vite
pnpm build:demo       # build static demo bundle into demo/dist/
```

Workspace-wide checks from `ts/`:

```sh
pnpm lint             # Biome + Oxlint
pnpm fmt:check        # Biome format check
pnpm test:packages    # pack npm tarball and verify TS 5 (>= 5.7), TS 7, and Vite consumers
```

## Browser Support Matrix

| Capability | Chromium | Firefox | WebKit / Safari |
|---|---|---|---|
| IndexedDB ACID, multi-tab sync, hybrid `P-256 + ML-KEM-768` sealing, `ed25519`, `secp256k1`, `ml-dsa-65` | Supported (automated E2E) | Supported (automated E2E) | Supported (automated E2E; retries WebKit's ~0.7% Ed25519 `OperationError` and validates P-256 SPKI & Ed25519 strictly) |
| Passkey keys (`generate`, `sign`, fresh-device `add`, UV check) | Supported (automated via CDP virtual authenticator) | Supported (manual check needed for live authenticators) | Supported (waits briefly for page focus on chained second prompt in Safari 27.2+) |
| Password protection | Supported (automated E2E) | Supported (automated E2E) | Supported (automated E2E) |
| Passkey PRF protection (`protect`, 1-prompt `unlock`) | Supported (1 prompt with inline PRF; 2 prompts on `hmac-secret`-only security keys; automated via CDP) | 2 prompts on `protect()` for `hmac-secret` security keys; 1 prompt on `unlock()`. Hybrid phone prompts may cancel cleanly without changing the lock. | Supported on platform/hybrid passkeys (1 prompt) and Safari 26.4+ security keys (2 prompts on `protect()`, 1 on `unlock()`). Safari < 26.4 with security keys fails cleanly with `unsupported`. |
