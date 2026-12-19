---
title: Addresses
description: libID contract addresses on every network, and on a local stack.
sidebar:
  order: 3
---

libID deploys every contract through a factory with CREATE3. An address
depends only on the contract's name and the factory, and each environment
has its own factory. So a contract has one address on every testnet and
another on every production network. Upgrades keep a contract at the same
address.

## Mainnets

Every mainnet has these contracts at these addresses:

<!-- generated: networks addresses group=mainnet -->
| Contract | Address |
| --- | --- |
| `IdentityRegistry` | `0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA` |
| `HandleEscrow` | `0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5` |
| `CeremonyProofVerifier` | `0xcFEE504d5A290d72c52b9Ffd61D54444D727233B` |
| `NotaryService` | `0x4f624a90AE152e524b12258ce6aA9df6Ed70DDfB` |
| GitHub platform verifier | `0x4f6D4a3486A00B260A1dD91F9Dde6F333De6861F` |
| X platform verifier | `0xE9b6D548A070FcAA5B43344C0b495d982AAA9Fc4` |
| Google platform verifier | `0x731F3943879cCf40a21A7B84E9B7Ec01776CB9cc` |
| `GoogleJwtRoots` | `0xA2C959B2940bdB8f97Af52401c1603000A3aa46b` |
| Telegram platform verifier | `0xCCfe178d593d8Dd04920C36763Ac7Cc69999b9d4` |
| `TelegramJwtRoots` | `0x0FB0995D80D91c7D529CCACEE0e8C9b68645e714` |
| `ReferralSplitterV2` | `0xe424F0eD601FD7dF44bcA8C6381dE4210cA3A8Ef` |
| `LibidFactory` | `0x4aB4177683b8C3f40C487f9e765f77F0c5f5A023` |
<!-- /generated -->

## Testnets

Every testnet has these contracts at these addresses:

<!-- generated: networks addresses group=testnet -->
| Contract | Address |
| --- | --- |
| `IdentityRegistry` | `0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D` |
| `HandleEscrow` | `0xE7eb0c675B757C12B1312dF652242b863624Bfab` |
| `CeremonyProofVerifier` | `0x6E4585c4f1aC48a20f49bB61163C466DC4f35004` |
| `NotaryService` | `0xfCf39134654e3542B956Ee6E315cA650E6bA3b8C` |
| GitHub platform verifier | `0x13Cdf6d5666A42E0Eb586809F46ce10E469D11f7` |
| X platform verifier | `0x655Be95A91A26B4ADe476A8992Ee25C98BB774a6` |
| Google platform verifier | `0x355143c93A645ae914b1315eB1B580072207e0f2` |
| `GoogleJwtRoots` | `0x4D9C43D4CF161452b7F66415FA492f4fc42eA583` |
| Telegram platform verifier | `0x52f9E6927254f6247c81CeBCDe09Bd499490210a` |
| `TelegramJwtRoots` | `0x698c698779B69C686a6Ad39Cf6CC8E96cB4866ad` |
| `ReferralSplitterV2` | `0x3C4956b8647c5A7484Bb0B676430B3789D29521D` |
| `LibidFactory` | `0x5294f6c0f1F086f70c9b510Ba7990085D5976281` |
<!-- /generated -->

## Exceptions

Contracts that are not at their group's address, or that only one network
has:

<!-- generated: networks exceptions -->
| Contract | Network | Address | Why |
| --- | --- | --- | --- |
| `HandleResolver` | [Ethereum](/docs/networks/ethereum/) | `0xc09bF842BAD6350a1600277a11D954c6891974CE` | ENS resolver of `handles.link` |
| `HandleResolver` | [Sepolia](/docs/networks/sepolia/) | `0x20E9fED3075Fd19c446FaAC8Dd55e6E633629c16` | ENS resolver of `testnet.handles.link` |
<!-- /generated -->

`HandleResolver` answers for the ENS names under `handles.link`, so it only
exists on the chain ENS runs on. See [How it works](/docs/ens/how-it-works/).

[All networks](/docs/networks/) lists which networks are mainnets and which
are testnets.

Most apps only need `IdentityRegistry`, and `HandleEscrow` to send funds to
a handle. `ReferralSplitterV2` takes the service fee of a bind sent with
`bindWithFeeCall`, and pays part of it to a referrer's handle. It accepts
exactly its `fee()`, or one wei for a waived fee. Your code
talks to the others only if it builds proofs itself.

The same address on two networks does not by itself mean the same version:
an upgrade on one network does not change the other. The addresses are not
final. They follow each deployment.

These addresses come from the network files of
[chain-configurations](https://github.com/libid-org/chain-configurations/tree/main/networks),
where `libid-deploy plan --print-addresses` generates them. The docs copy
them with `site/scripts/networks.mjs`, and CI fails when the copy drifts
from the commit it pins. If this page and that repository disagree, trust
the repository.

## What is live

A read of every network on 2026-12-18 found:

- `IdentityRegistry` runs the same code on all 13 networks, and so does
  `HandleEscrow`.
- GitHub, X, Google and Telegram accept bindings on every network.
  `TelegramJwtRoots` is live on every network.
- `ReferralSplitterV2` is live on every network. Its discounts, added in
  libID-contracts v0.28.0, are not: `discounts()` reverts.

The registry and the escrow have had the same functions, events and errors
since v0.25.0, so the read and write calls these docs show work on every
network.

## Deployed versions

These docs describe libID-contracts v0.27.0, and `@libid/contracts` 0.27.0
matches it. Every network enforces its rules, with one exception: on
Monad, `GoogleJwtRoots` runs the code of v0.24.1. There, a Google key that a
new reading replaces stays trusted up to 30 days after the last reading that
listed it, unless Google rotates its keys again first ([v0.24.1 `JwtRootsBase.sol:364-368`](https://github.com/libid-org/libid-contracts/blob/v0.24.1/solidity/contracts/ceremony/JwtRootsBase.sol#L364-L368)).
v0.27.0, which `GoogleJwtRoots` runs on the other twelve networks, trusts it
for two hours ([v0.27.0 `JwtRootsBase.sol:800-801`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L800-L801)), and
Monad's code has no `PREVIOUS_GRACE()`.

`NotaryService`, the GitHub verifier and, on eight networks, the Google
verifier run earlier builds with the same functions, events, errors and checks
on every binding. The earlier Google verifier's `setJwtRoots`, which only the
owners call, does not check that the key list reads Google's key host.
The networks fall in two groups:

- **First eight:** Ethereum, Arbitrum One, Base, BNB Smart Chain, Eden, and
  the three testnets.
- **Last five:** Avalanche C-Chain, OP Mainnet, Monad, Arc and Polygon PoS.

Each row gives the release whose build matches the deployed code:

| Contract | First eight | Last five |
| --- | --- | --- |
| `GoogleJwtRoots` | v0.27.0 | v0.27.0; v0.24.1 on Monad |
| Google platform verifier | v0.22.0 | v0.27.0 |
| GitHub platform verifier | v0.22.0 | v0.26.0 |
| `NotaryService` | v0.26.0 | v0.26.0 |
| Every other contract | v0.27.0 | v0.27.0 |

## Local stacks

`local-dev.toml` in chain-configurations deploys the full stack the way the
public networks do: through a factory with CREATE3, with anvil's first
account as the deployer. With release v0.27.0, which
[Test on a local chain](/docs/guides/local-chain/) installs, a fresh anvil
gets:

<!-- generated: networks addresses group=local -->
| Contract | Address |
| --- | --- |
| `IdentityRegistry` | `0x155090A3A2dded2FbdF385bAC8cfFEb3a51A18ae` |
| `HandleEscrow` | `0xEd2E993A615d8D6b28000034ac58fB6389fe038e` |
| `CeremonyProofVerifier` | `0x145307aAf8DC22FB850Aae44aeA19628df20E9f6` |
| `NotaryService` | `0x278e8BA43e16e1D757FE77590EdB759d85860483` |
| GitHub platform verifier | `0x1AaFD47fb1E7c68a1c9AFC19d06cCcCD958cC4D6` |
| X platform verifier | `0x37bE0160c6E2E2e089010D178c7be3EE27602628` |
| Google platform verifier | `0xFCB24d6491120569c91370dd8Fa5441ADB1D94ee` |
| `GoogleJwtRoots` | `0x6D5BC82C9a8a6A05a9319c9e9D5FC43fF80552ac` |
| Telegram platform verifier | `0x0E1bDBb8Cf019601a3661a537eC53bC646B1033F` |
| `TelegramJwtRoots` | `0x3c2382C9e38f6808baf6630DCDC5D504bf614827` |
| `ReferralSplitterV2` | `0x7A8517448A5497B3B19F5AE0377BEefE1ba04f7e` |
| `LibidFactory` | `0x13089b18e7fDcdeDDe55F6B85451561a8B725825` |
<!-- /generated -->

To run the guides against Sepolia's contracts and bindings on your machine,
fork Sepolia instead; see [Test on a local chain](/docs/guides/local-chain/).
