# @libid/vault

Store private keys securely in the browser, protected by a passkey or a password.

**Specification:** [Vault](https://lib.id/specs/vault/).

Use this package when an application needs to sign in the browser on its own:
a wallet, session keys, or device keys, with no server or extension that holds
them.

## How it works

A `Vault` is a named set of keys in IndexedDB. It generates keys and signs with
them; private keys never leave it. A `Lock` protects all the vaults behind it:
the user unlocks it with a passkey or a password, and that opens every one.

Vault supports `ed25519`, `secp256k1`, `ml-dsa-65` (post-quantum), and passkeys.
It generates and stores keys without a prompt, even while the lock is locked,
but a stored key signs only once the lock is protected and unlocked. From then
on the keys are encrypted at rest with a hybrid of P-256 and ML-KEM-768 that
only the user's passkey or password opens.

Keys exist only in this browser profile, and Vault has no export or backup:
[what an application has to do about that](docs/api.md#keys-can-be-lost).

## Use and develop

- [API guide](docs/api.md) — locks, vaults, signing, passkeys, errors, and browser support.
- [Design](docs/design.md) — decisions, alternatives, dependencies, and known limits.
- [Testing](docs/testing.md) — which tests cover which guarantee, and what needs real devices.
- [Formal models](../../../formal/vault/README.md) — what is proved, and how to run it.

Run from this package:

```sh
pnpm build
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm test:e2e
pnpm demo
```
