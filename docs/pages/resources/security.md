---
title: Security
description: Audit status, the owner key, the notary key, and where to report a wrong binding or a security problem.
sidebar:
  order: 3
---

## Audits

No outside firm has audited the contracts yet; outside audits are planned.
Frontier AI models have reviewed the contracts and tried to break them. See
[What you rely on](/docs/overview/why-safe/#what-you-rely-on).

## Admin keys

The contracts are upgradeable proxies. Their owners can upgrade them and
change which proofs are accepted. On every network, one key owns all of them.
It is a single ordinary account, not a multisig or a contract, and a change
it makes takes effect at once, with no waiting period.

The owner key is an AWS KMS key: its private key never leaves KMS, and AWS
access policies decide who can have it sign. Upgrades are planned to move
under governance, or, once the protocol matures, the registry stops being
upgradeable and becomes append-only: new verifiers can still be added, but
the contracts no longer change. See [What you rely on](/docs/overview/why-safe/#what-you-rely-on).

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
`handles.link` name in ENS, and so chooses its resolver, and `HandleResolver`,
the resolver that answers for those names; the testnet key owns Sepolia's.
Check it yourself:

```sh
cast call $IDENTITY_REGISTRY 'owner()(address)' --rpc-url $RPC_URL
```

Each [network's page](/docs/networks/) gives `IDENTITY_REGISTRY` and
`RPC_URL`. On Sepolia it prints the testnet owner in the table above.
`cast codesize` on either owner prints `0`: no contract code, so a single
key. See [Addresses](/docs/reference/addresses/) for the other contracts.

See [What a binding proves](/docs/concepts/trust/#whom-you-trust) for what
the owner of a contract can do.

## Watching the owners

Every change the owners make is a public event on chain:

- a new verifier: `VerifierConfigured`, `ProofVerifierConfigured`;
- a notary key added or removed: `NotaryTrustChanged`;
- a new key list, notary service or proof checker behind a verifier:
  `JwtRootsChanged`, `NotaryServiceChanged`, `TrustRootsChanged`;
- an upgrade: `Upgraded`;
- the owner handed to another key: `OwnershipTransferStarted`, then
  `OwnershipTransferred`;
- a gateway signer or URL of `HandleResolver`: `SignerChanged`,
  `UrlsChanged`. A signer it trusts can answer any address for a
  `handles.link` name, with no binding moved;
- a fee, its recipient, the referrer's share or a discount: `FeeChanged`
  and `FeeRecipientSet` on `NotaryService`; `FeeSet`, `ShareSet`,
  `TreasurySet`, `DiscountAllowed` and `DiscountDisallowed` on
  `ReferralSplitterV2`.

[Contracts](/docs/protocol/contracts/) lists the addresses to watch.

## Notary key

The notary is the one service whose key carries power over bindings. Its key
is an AWS KMS key that only the notary service can use. Running the notary
inside a TEE (a trusted execution environment) is planned, and so is spreading
it across independent operators. See
[What you rely on](/docs/overview/why-safe/#what-you-rely-on).

## Reporting a problem

To report a wrong binding or another problem, open an issue on
[libID's GitHub](https://github.com/libid-org/libID/issues). Report anything
security-related privately, through a
[GitHub security advisory](https://github.com/libid-org/libID/security/advisories/new)
or to [security@lib.id](mailto:security@lib.id).
Please do not open a public issue for a security problem. See
[SECURITY.md](https://github.com/libid-org/libID/blob/main/SECURITY.md) for
what to include.
