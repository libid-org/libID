---
title: Security
description: Audit status, admin keys, and how to report a problem.
sidebar:
  order: 3
---

## Audits

The libID contracts, circuits and notary have not been audited.

## Admin keys

The contracts are upgradeable proxies. Their owners can upgrade them and
change which proofs are accepted. On every network, one key owns all of them.
It is a single ordinary account, not a multisig or a contract, and a change
it makes takes effect at once, with no waiting period.

| Networks | Owner of every libID contract |
| --- | --- |
| The mainnets: Ethereum, Arbitrum One, Base, BNB Smart Chain, Eden, Avalanche C-Chain, OP Mainnet, Monad, Arc and Polygon PoS | `0x7e00d33b5c571ca2b2879309C4846Ddd80f4128e` |
| The testnets: Sepolia, Arbitrum Sepolia and the Eden testnet | `0xDAEb247f5A90C53F2D7A80A81f6cb6acB0D8b907` |

On every mainnet that key owns `IdentityRegistry`, `HandleEscrow`,
`CeremonyProofVerifier`, `NotaryService`, the four platform verifiers,
`GoogleJwtRoots`, `TelegramJwtRoots`, `ReferralSplitterV2` and `LibidFactory`.
On Ethereum it also owns the
`handles.link` name in ENS, and so chooses its resolver. Check it yourself:

```sh
cast call 0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA 'owner()(address)' \
  --rpc-url https://ethereum-rpc.publicnode.com
```

The address above is `IdentityRegistry` on every mainnet. On Sepolia, with
`IdentityRegistry` at its testnet address:

```sh
cast call 0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D 'owner()(address)' \
  --rpc-url https://sepolia.gateway.tenderly.co
```

It prints `0xDAEb247f5A90C53F2D7A80A81f6cb6acB0D8b907`. `cast codesize` on
either owner prints `0`: no contract code, so a single key. See
[Addresses](/docs/reference/addresses/) for the other contracts.

See [What a binding proves](/docs/concepts/trust/#whom-you-trust) for what
the owner of a contract can do.

## Reporting a problem

Please do not open a public issue for a security problem. Email
[security@lib.id](mailto:security@lib.id). See
[SECURITY.md](https://github.com/libid-org/libID/blob/main/SECURITY.md) for
what to include.
