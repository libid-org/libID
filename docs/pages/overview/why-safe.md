---
title: What protects you and whom you trust
description: What the chain checks in every libID binding, the one service you trust and the road to remove it, and what to do if a binding is wrong, in plain words.
sidebar:
  order: 2
---

libID is built so that the chain, not a company, decides what counts. The
chain checks every proof, anyone can read a binding, and anyone can run the
open services around it. One service is trusted, the notary, and it can be
spread across independent operators, which removes that last trust point.
Contract upgrades, held by the owners today, are planned to end as the
protocol matures. [Who does what](/docs/overview/#who-does-what) names each
party, and [How libID protects a binding](/docs/protocol/protections/) gives
the rule and the contract line behind each check.

## What the chain checks

**Your proof**

- Your proof works only when your own wallet sends it.
- A proof is used once at each registry. Since it works only from your
  wallet's address, nobody else can replay it, unless someone else controls
  that address on another chain, as can happen with a contract wallet
  ([Contract wallets](/docs/how-binding-works/#the-steps)).
- An older proof never replaces a newer one.

**The app**

- The app cannot swap the account or the wallet a proof names.
- The app sets the transaction's service fee, and nothing else checks it:
  read it in your wallet before you approve.
- Unless your handle is shown, the chain keeps only its fingerprint. Anyone
  who knows or guesses the handle can still match it
  ([why](/specs/ceremony-common/#12-security-considerations)).

**The platforms and the notary**

- Each platform's word counts only for its own accounts.
- A notary's record of an X or GitHub sign-in counts only if a trusted
  notary key signed it, and only within an hour, so an old record cannot be
  replayed.
- The chain learns Google's and Telegram's signing keys only from copies a
  notary read from those platforms, and stops trusting a key at most 30
  days after the last copy that lists it.

**On chain**

- Every proof is checked by the verifier the owners selected, with the
  same time limits for every caller. The owners can replace a verifier at
  any time, in a public transaction.
- The registry has no button that writes a binding directly.
- The OAuth Bridge has no say in what the chain accepts.
- Anyone can run the keeper, and it can submit only key lists a notary read.

## What you rely on

- **The notary, the one trusted service.** It vouches for X and GitHub
  sign-ins, which those platforms do not sign, and reads Google's and
  Telegram's signing keys for the chain. Its key is an AWS KMS key that
  only the notary service can use, and it sees the access token of each X
  and GitHub sign-in it watches. A false notary record could bind an X or
  GitHub account until its key is removed, and a false copy of Google's or
  Telegram's keys could bind accounts there for up to 30 days. The road
  ahead removes this last trust point: the notary runs inside a TEE (a
  trusted execution environment), then across independent operators.
- **The owner key, until upgrades end.** Today one owner key chooses the
  verifiers, the notary keys and the key lists, and can upgrade the
  contracts; through these it could change any binding. It is an AWS KMS
  key: its private key never leaves KMS, and AWS access policies decide who
  can have it sign. Every change it makes is a public transaction. As the
  protocol matures, upgrades move under governance, then end: the registry
  becomes append-only, so new verifiers can still be added, but the
  contracts no longer change.
- **Each platform, for its own accounts,** as with any sign-in on the web:
  libID takes a platform's word only for the accounts it runs.
- **Audits:** an outside audit is planned. Frontier AI models have reviewed
  the contracts and tried to break them.

## If a binding is wrong

Sign in again and send a new proof from the right wallet: a newer proof
replaces the binding. The one exception is a binding a misbehaving verifier
wrote with a time far in the future; only the owners can undo it, by an
upgrade. If you think the contracts or a notary key have been misused,
every change the owners make is public on chain: a new verifier
(`VerifierConfigured`, `ProofVerifierConfigured`), a notary key added or
removed (`NotaryTrustChanged`), a new key list, notary service or proof
checker behind a verifier (`JwtRootsChanged`, `NotaryServiceChanged`,
`TrustRootsChanged`), and an upgrade (`Upgraded`).
[Contracts](/docs/protocol/contracts/) lists the addresses to watch, and
the registry shows which wallet each account is bound to.

To report a wrong binding or another problem, open an issue on
[libID's GitHub](https://github.com/libid-org/libID/issues). Report anything
security-related privately, through a
[GitHub security advisory](https://github.com/libid-org/libID/security/advisories/new)
or to [security@lib.id](mailto:security@lib.id).
