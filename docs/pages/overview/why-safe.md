---
title: What protects you and whom you trust
description: What the chain checks in every libID binding, whom you rely on and the road ahead, and what to do if a binding is wrong, in plain words.
sidebar:
  order: 2
---

libID is built so that the chain, not a company, decides what counts. The
chain checks every proof, anyone can read a binding, and anyone can run the
open services around it. The notary is the one libID service whose word
the chain accepts; the plan is to spread it across independent operators.
Today an owner key chooses the verifiers, the notary keys and the key
lists and can upgrade the contracts; upgrades are planned to end as the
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

- **The notary, the one libID service whose word the chain accepts.** It
  vouches for X and GitHub sign-ins, which those platforms do not sign,
  and reads Google's and Telegram's signing keys for the chain. Its key is an AWS KMS key that
  only the notary service can use. It relays each X and GitHub sign-in
  encrypted and never sees its access token. A false notary record could bind an X or
  GitHub account until its key is removed, and a false copy of Google's or
  Telegram's keys could bind accounts there for up to 30 days. The plan
  spreads that trust: the notary will run inside a TEE (a trusted
  execution environment), then across independent operators.
- **The owner key.** Today one owner key chooses the
  verifiers, the notary keys and the key lists, and can upgrade the
  contracts; through these it could change any binding. It is an AWS KMS
  key: its private key never leaves KMS, and AWS access policies decide who
  can have it sign. Every change it makes is a public transaction.
  Upgrades are planned to move under governance, or, once the protocol
  matures, to end: the registry becomes append-only, so new verifiers can
  still be added, but the contracts no longer change.
- **Each platform, for its own accounts,** as with any sign-in on the web:
  libID takes a platform's word only for the accounts it runs.
- **The ceremony code your app loads,** from a CCDP Distribution, as with
  any web page's code: it handles your sign-in in your browser and chooses
  what the proof authorizes, so false code there could use your sign-in to
  link your account to another wallet, though it cannot make a proof
  without your sign-in or change what the chain accepts.
- **Audits:** an outside audit is planned. Frontier AI models have reviewed
  the contracts and tried to break them.

## If a binding is wrong

Sign in again and send a new proof from the right wallet: a newer proof
replaces the binding. The one exception is a binding that a faulty verifier
stamped with a time far in the future: no newer proof can replace it, and
only the owners can undo it, by an upgrade. If you think the contracts or a
notary key have been misused, every change the owners make is a public
event on chain; [Security](/docs/resources/security/#watching-the-owners)
lists them, and the registry shows which wallet each account is bound to.

To report a wrong binding or another problem, open an issue on
[libID's GitHub](https://github.com/libid-org/libID/issues). Report anything
security-related privately, through a
[GitHub security advisory](https://github.com/libid-org/libID/security/advisories/new)
or to [security@lib.id](mailto:security@lib.id).
