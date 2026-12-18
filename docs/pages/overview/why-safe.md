---
title: What protects you and whom you trust
description: What the chain checks in every libID binding, what you rely on others for, and what to do if a binding is wrong, in plain words.
sidebar:
  order: 2
---

Some of libID is checked by the chain on every binding. The rest rests on a
few parties you have to trust, named in [Who does what](/docs/overview/#who-does-what).
This page lists both. [How libID protects a binding](/docs/protocol/protections/)
gives the rule and the contract line behind each one.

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

These parties are trusted, not checked.

- **The platform:** a platform that lies can bind any of its own accounts.
- **The notary:** a notary key that signs a false sign-in can bind any X or
  GitHub account until its key is removed. A false copy of Google's or
  Telegram's keys can bind accounts there for up to 30 days. The notary also
  sees the access token of each X and GitHub sign-in it watches. The notary
  is the one service whose key carries power over bindings. Its key is an
  AWS KMS key that only the notary service can use. Running the notary
  inside a TEE (a trusted execution environment) is planned, and so is
  spreading it across independent operators.
- **The contract owners:** one owner key chooses the verifiers, the notary
  keys and the key lists, and can upgrade the contracts. Through any of
  these they can change any binding. Every such change is a public
  transaction; the contracts add no waiting period before it takes effect.
  The owner key is an AWS KMS key: its private key never leaves KMS, and AWS
  access policies decide who can have it sign. Upgrades are planned to move
  under governance, or, once the protocol matures, the registry stops being
  upgradeable and becomes append-only: new verifiers can still be added, but
  the contracts no longer change.
- **Audits:** No outside firm has audited the contracts yet; outside audits
  are planned. Frontier AI models have reviewed the contracts and tried to
  break them.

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
