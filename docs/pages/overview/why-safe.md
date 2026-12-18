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
- Your handle goes on chain only when you choose to show it.
  [How](/docs/protocol/protections/#the-app)

## The platforms and the notary

- Each platform vouches only for its own accounts.
  [How](/docs/protocol/protections/#the-platform)
- A notary's signature on an X or GitHub sign-in is accepted only from a
  trusted key, and only for an hour.
  [How](/docs/protocol/protections/#the-notary)
- Google's and Telegram's keys come only from notarized readings of the keys
  they publish, and lapse at most 30 days after the last reading that lists them.
  [How](/docs/protocol/protections/#googles-and-telegrams-signing-keys)

## On chain

- Every proof is checked by a fixed circuit with fixed time limits.
  [How](/docs/protocol/protections/#the-verifiers)
- No one can write a binding directly, and every change the contract owners
  make is a public transaction.
  [How](/docs/protocol/protections/#the-contract-owners)
- The OAuth Bridge has no say in what the chain accepts.
  [How](/docs/protocol/protections/#the-oauth-bridge)
- Anyone can run the keeper, and it can submit only readings a notary
  signed.
  [How](/docs/protocol/protections/#the-keeper)
