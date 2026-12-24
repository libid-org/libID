---
title: Audits and reports
description: Audit status, the events that show every change the owners make, and where to report a wrong binding or a security problem.
---

## Audits

No outside firm has audited the contracts yet; outside audits are planned.
Frontier AI models have reviewed the contracts and tried to break them.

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
- a fee, its recipient or the referrer's share: `FeeChanged` and
  `FeeRecipientSet` on `NotaryService`; `FeeSet`, `ShareSet` and
  `TreasurySet` on `ReferralSplitterV2`.

[Addresses](/docs/reference/addresses/) lists the contracts to watch.

## Reporting a problem

To report a wrong binding or another problem, open an issue on
[libID's GitHub](https://github.com/libid-org/libID/issues). Report anything
security-related privately, through a
[GitHub security advisory](https://github.com/libid-org/libID/security/advisories/new)
or to [security@lib.id](mailto:security@lib.id).
Please do not open a public issue for a security problem. See
[SECURITY.md](https://github.com/libid-org/libID/blob/main/SECURITY.md) for
what to include.
