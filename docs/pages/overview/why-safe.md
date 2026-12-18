---
title: Why it is safe
description: Each protection in a libID binding, in one plain sentence, with a link to how it works.
sidebar:
  order: 3
---

Each line below is one protection. Its link leads to how it works and the
rule that enforces it.

## Your proof

- Your proof works only when your own wallet sends it.
  [How](/docs/protocol/protections/#the-user)
- A proof is used once on each chain, so nobody can replay it there.
  [How](/docs/protocol/protections/#the-user)
- An older proof never replaces a newer one.
  [How](/docs/protocol/protections/#the-user)

## The app

- The app cannot swap the account or the wallet a proof names.
  [How](/docs/protocol/protections/#the-app)
- The app sets the transaction's service fee; check it before you send.
  [How](/docs/protocol/protections/#the-app)
- Your handle is written out on chain only when you choose to show it;
  otherwise the chain keeps only its fingerprint, which anyone who knows or
  guesses the handle can match.
  [Why](/specs/ceremony-common/#12-security-considerations)
  [How](/docs/protocol/protections/#the-app)

## The platforms and the notary

- Each platform vouches only for its own accounts: the proof is tied to
  that platform.
  [How](/docs/protocol/protections/#the-platform)
- A notary's record of an X or GitHub sign-in is accepted only under a
  trusted key, and only for an hour, so an old record cannot be replayed.
  [How](/docs/protocol/protections/#the-notary)
- Google's and Telegram's keys come only from notarized readings of the keys
  they publish, and lapse at most 30 days after the last reading that lists them.
  [How](/docs/protocol/protections/#googles-and-telegrams-signing-keys)

## On chain

- Every proof is checked by a fixed circuit with fixed time limits.
  [How](/docs/protocol/protections/#the-verifiers)
- The registry has no operation that writes a binding directly, and every
  change the contract owners make, an upgrade included, is a public
  transaction.
  [How](/docs/protocol/protections/#the-contract-owners)
- The OAuth Bridge has no say in what the chain accepts.
  [How](/docs/protocol/protections/#the-oauth-bridge)
- Anyone can run the keeper, and it can submit only readings a notary
  signed.
  [How](/docs/protocol/protections/#the-keeper)

## What you rely on

These parties are trusted, not checked. [At a glance](/docs/protocol/protections/#at-a-glance)
lists what each could do and what bounds it.

- **The platform:** a platform that lies can bind any of its own accounts.
  [How](/docs/protocol/protections/#the-platform)
- **The notary:** a notary key that signs a false session can bind any X or
  GitHub account until the key is removed, and a false reading of Google's
  or Telegram's keys can bind accounts there for up to 30 days.
  [How](/docs/protocol/protections/#the-notary)
- **The contract owners:** they choose the verifiers, the notary keys and
  the key lists. A verifier they choose or an upgrade can change stored
  bindings.
  [How](/docs/protocol/protections/#the-contract-owners)
