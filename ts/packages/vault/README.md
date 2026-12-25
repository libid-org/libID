# `@libid/vault`

Browser-native private-key vault over IndexedDB with passkey protection, post-quantum keys and sealing, and strict ACID guarantees.

- **No plaintext keys at rest:** private keys (`ed25519`, `secp256k1`, `ml-dsa-65`) are encrypted under a non-extractable browser key, or, once protected, sealed to a hybrid **ECDH P-256 + FIPS 203 ML-KEM-768 → HKDF-SHA-256 → AES-256-GCM** key pair only the unlock passkey opens.
- **Optional, upgradeable passkey protection:** works silently without a passkey; `vault.protect()` re-seals every key and commits the new header and all keys atomically in one `durability: 'strict'` transaction under WebAuthn PRF. `Vault.open({ requireProtection: true })` stores no key without it.
- **Bound to the vault it opened:** once a `Vault` object has seen a protected vault, any other in storage (tampered with, evicted, or set up again) makes every call that reaches storage throw `replaced`, or `corrupted` or `incompatible` if it cannot be read, and nothing is written. Only `wipe()` still works, if the header is missing or unreadable but the database opens.
- **Cheap to add, gated to use:** generating sealed keys never prompts or unlocks, even while a protected vault is locked.
- **Pluggable key types:** `ed25519` (RFC 8032), `secp256k1` (SHA-256 or prehashed 32-byte digest with `recovery` for EVM `ecrecover`), `ml-dsa-65` (FIPS 204 post-quantum), and `passkey` (WebAuthn ES256 with UV verification and fresh-device 2-assertion recovery).
- **Fail-closed & multi-tab safe:** strict record validation, single-transaction ACID mutations, optimistic retry convergence, and `BroadcastChannel` change notifications.

See `DESIGN.md` in the `@libid/vault` package directory in this repository for the threat model, cryptographic construction, state machine, concurrency model, and trade-offs.

## Usage

```ts
import { keccak_256 } from '@noble/hashes/sha3.js'
import { Vault } from '@libid/vault'

const vault = await Vault.open()
const scope = vault.scope('https://app.example')

// Check PRF capability once on load (outside click handlers so user gestures stay intact)
const canProtect = await Vault.canProtect()

// Generate classical & post-quantum keys (no prompt, no unlock)
const edKey = await scope.generate('ed25519', { label: 'Primary' })
const secpKey = await scope.generate('secp256k1', { label: 'EVM Session' })
const pqKey = await scope.generate('ml-dsa-65', { label: 'PQ Root' })

// Records this version cannot read are listed apart, and `scope.delete()` accepts them
const { keys, unreadable } = await scope.list()

// Sign (private key material never leaves the vault)
const msg = new TextEncoder().encode('hello')
const edSig = await scope.sign(edKey, msg)
const pqSig = await scope.sign(pqKey, msg, { context: new TextEncoder().encode('app.v1') })
const ethSig = await scope.sign(secpKey, keccak_256(msg), { prehashed: true })
// ethSig = { type: 'secp256k1', bytes: Uint8Array(64), recovery: 0 | 1 }

// Passkey keys & vault protection: invoke each WebAuthn action from its own user gesture
// (click handler) with no preceding await:
onCreatePasskeyClick(() => scope.generate('passkey', { label: 'Laptop' }))
onSignPasskeyClick((passkey) => scope.sign(passkey, msg))
onRecoverPasskeyClick(() => scope.add('passkey')) // fresh device recovery

onProtectClick(() => {
  if (canProtect) return vault.protect() // upgrades vault and leaves this context unlocked
})

onUnlockClick(() => vault.unlock()) // 1 prompt when vault.state() === 'locked'
```

When a call throws a `VaultError` with `code === 'replaced'`, another tab wiped the vault or something tampered with it. Close it, tell the user, and call `Vault.open()` again. In a newly opened protected vault, unlock before generating keys that matter: only `unlock()` proves it is the user's own.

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
pnpm spec:typecheck   # Quint type & effect check on spec/*.qnt
pnpm spec:test        # executable Quint scenario tests
pnpm spec:run         # high-speed Quint Rust simulator (30k randomized traces)
pnpm spec:verify      # exhaustive TLC model checking + observation search (requires Java 21 or newer)
pnpm spec:crypto      # Tamarin Prover unified stateful & hybrid PQ crypto proofs (28 lemmas)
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
| Passkey PRF protection (`protect`, 1-prompt `unlock`) | Supported (1 prompt with inline PRF; 2 prompts on `hmac-secret`-only security keys; automated via CDP) | 2 prompts on `protect()` for `hmac-secret` security keys; 1 prompt on `unlock()`. Hybrid phone prompts may cancel cleanly without changing vault. | Supported on platform/hybrid passkeys (1 prompt) and Safari 26.4+ security keys (2 prompts on `protect()`, 1 on `unlock()`). Safari < 26.4 with security keys fails cleanly with `unsupported`. |
