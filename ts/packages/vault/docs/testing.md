# Testing

Run from `ts/packages/vault`:

```sh
pnpm test             # unit tests, with fake-indexeddb and a fake authenticator
pnpm test:e2e         # Chromium, Firefox, and WebKit
pnpm typecheck:e2e
pnpm demo             # to try it by hand
```

`pnpm lint`, `pnpm fmt:check`, and `pnpm test:packages` run from `ts/`.

## What covers which guarantee

The rows are the adversaries of the
[threat model](../../../../specs/vault.md#12-adversaries--guarantees).

| Guarantee against | Tests |
|---|---|
| Offline copy of the browser profile, unprotected | [`storage`](../src/storage.test.ts) |
| Offline copy of the browser profile, protected | [`protection`](../src/protection.test.ts), [`e2e/passkey`](../e2e/passkey.spec.ts) |
| Storage writer | [`storage`](../src/storage.test.ts), [`protection`](../src/protection.test.ts), [`passkey`](../src/passkey.test.ts), [`e2e/vault`](../e2e/vault.spec.ts), [`e2e/passkey`](../e2e/passkey.spec.ts) |
| Script of the same origin | [`vault`](../src/vault.test.ts), [`protection`](../src/protection.test.ts) |
| Lost passkey or forgotten password | [`protection`](../src/protection.test.ts), [`unlock-methods`](../src/unlock-methods.test.ts), [`passkey`](../src/passkey.test.ts) |
| Secrets in memory | [`wiping`](../src/wiping.test.ts), [`protection`](../src/protection.test.ts) |
| Crash or tab close | [`e2e/crash`](../e2e/crash.spec.ts) |

[`format.test.ts`](../src/format.test.ts) opens locks kept in a file and compares
what this build writes with them, so that the storage format does not change by
accident. [`concurrency.test.ts`](../src/concurrency.test.ts) and
[`one-passkey.test.ts`](../src/one-passkey.test.ts) cover races between tabs, and
passkeys that both unlock and sign.

What tests cannot reach in every order is modeled in
[`formal/vault`](../../../../formal/vault/README.md). CI does not run that.

## Real devices

Chrome 159 on an Android phone was tried by hand with the demo. Protecting,
unlocking, and signing while unlocking took one prompt each. Argon2id took 1.3
seconds, and Chrome still let the click create a passkey after it.

Playwright runs passkeys only in Chromium, with a virtual authenticator. What
Firefox and Safari do is handled in code and tested with a fake one, and has not
been tried on real devices:

- Security keys that take a second prompt for their PRF output, and Safari before
  26.4, which gives none for them.
- Safari, which has to get the focus back before a second prompt.
- How long Argon2id takes on an iPhone, and whether Safari still accepts the click
  after it when `addUnlockMethod()` creates a passkey from a password, or a third
  prompt when it proves one passkey and creates another on a security key. If
  not, it fails with `cancelled` and changes nothing.
