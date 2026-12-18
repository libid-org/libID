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

<!-- generated: networks owners -->
| Network | Owner of every libID contract |
| --- | --- |
| Every [mainnet](/docs/reference/addresses/#mainnets) | `0x7e00d33b5c571ca2b2879309C4846Ddd80f4128e` |
| Sepolia, Arbitrum Sepolia, Eden testnet | `0xDAEb247f5A90C53F2D7A80A81f6cb6acB0D8b907` |
<!-- /generated -->

On every mainnet that key owns `IdentityRegistry`, `HandleEscrow`,
`CeremonyProofVerifier`, `NotaryService`, the four platform verifiers,
`GoogleJwtRoots`, `TelegramJwtRoots`, `ReferralSplitterV2` and `LibidFactory`,
and the testnet key owns the same contracts on the testnets. On Ethereum it also owns the
`handles.link` name in ENS, and so chooses its resolver. Check it yourself:

```sh
cast call $IDENTITY_REGISTRY 'owner()(address)' --rpc-url $RPC_URL
```

Each [network's page](/docs/networks/) gives `IDENTITY_REGISTRY` and
`RPC_URL`. On Sepolia it prints the testnet owner in the table above.
`cast codesize` on either owner prints `0`: no contract code, so a single
key. See [Addresses](/docs/reference/addresses/) for the other contracts.

See [What a binding proves](/docs/concepts/trust/#whom-you-trust) for what
the owner of a contract can do.

## Reporting a problem

Please do not open a public issue for a security problem. Email
[security@lib.id](mailto:security@lib.id). See
[SECURITY.md](https://github.com/libid-org/libID/blob/main/SECURITY.md) for
what to include.
