---
title: Packages
description: TypeScript and Rust packages for the libID contracts.
sidebar:
  order: 4
---

## TypeScript: `@libid/contracts`

```sh
npm install @libid/contracts@0.25.0 viem
```

These docs describe version 0.25.0, which matches libID-contracts v0.25.0.
It reads every network libID runs on. The package works with
[viem](https://viem.sh). It has:

- ABIs: `identityRegistryAbi`, `handleEscrowAbi`, and the other contracts.
  `bindErrorsAbi` has every error a `bind` can revert with.
- Reading helpers: `resolveHandle`, `resolveId`, `resolveHandleAndId`,
  `primaryHandleOf`, `identityCount`, `identitiesOf`.
- Keys: `platformId`, `handleNode`, `idNode`, `foldedHandleNode`.
- Handle and id rules: `normalize`, `checkId`, `RULES_GITHUB`, `RULES_X`,
  `RULES_GOOGLE`, `RULES_TELEGRAM`.
- Call builders: `calls`, one per state-changing function.
- Bind payloads: `encodeTlsNotaryProof` for GitHub and X, `encodeOidcProof`
  for Google and Telegram.
- Operations: `BIND_DOMAIN` and `bindOperation(holder)` for a bind, and
  `OPERATIONS_DOMAIN` and `encodeOperationList` for an Operation List, one
  proof that carries entries for several contracts.

`handleNode`, `idNode`, `foldedHandleNode` and the rules are also in
`@libid/contracts/platforms`, which loads without viem.

The reading helpers take a reader, `{ client, address }`, where `client` is a
viem public client and `address` is `IdentityRegistry`. They return `null` where
the contract returns a zero address or an empty string.

Source and README:
[ts/packages/contracts](https://github.com/libid-org/libID-contracts/tree/main/ts/packages/contracts).

## TypeScript: `@libid/ceremony`

```sh
npm install @libid/ceremony@0.8.2 @libid/popup@0.2.5
```

The libID ceremony: it signs the user in to GitHub, X, Google or Telegram
in a popup,
builds the proof in their browser, and hands your app the result to submit
with `bind`. These docs describe version 0.8.2. Telegram needs version
0.9.0 or later. `@libid/popup` is a peer
dependency.

See its
[README](https://github.com/libid-org/libID/tree/main/ts/packages/ceremony)
and [client guide](https://github.com/libid-org/libID/blob/main/ts/packages/ceremony/docs/client.md),
and [How binding works](/docs/advanced/how-binding-works/) for what the proof
contains.

## TypeScript: `@libid/ens`

```sh
npm install @libid/ens@0.1.1
```

The ENS name of a handle, such as `ensName('github', 'octocat')` for
`octocat.github.handles.link`. See [ENS names](/docs/ens/names/).

## TypeScript: `@libid/ledger`

```sh
npm install @libid/ledger@0.2.0
```

Shared ledger types for the libID packages. It is in development, and
exports only the `LedgerId` type today.

## Rust: `libid-contracts`

```sh
cargo add libid-contracts@0.25.0
```

Bindings for the contracts, built on [alloy](https://alloy.rs) 2. See
[docs.rs/libid-contracts](https://docs.rs/libid-contracts).

For your tests, the `testing` feature adds `StubPlatformVerifier`, a
platform verifier that accepts any binding without a proof. Enable it in
`[dev-dependencies]` only.

## Rust: `libid-identity`

```sh
cargo add libid-identity@0.25.0 --features node
```

Handle and id rules, and with the `node` feature the nodes a binding is
stored under. See [docs.rs/libid-identity](https://docs.rs/libid-identity).

## Rust: `libid-profiles`

```sh
cargo add libid-profiles@0.25.0
```

The ceremony profiles: what each platform's notarized sessions request and
reveal, byte for byte as `CeremonyProfile.sol` has them. You need it only if
you build proofs yourself. See [docs.rs/libid-profiles](https://docs.rs/libid-profiles).
