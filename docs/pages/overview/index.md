---
title: How libID works
description: What libID gives a person and an app, and the path from a social account to a wallet binding, in plain words.
sidebar:
  order: 1
---

libID lets a person show that a wallet belongs to the owner of a Google, X,
GitHub or Telegram account. The chain keeps only a fingerprint of the
account, not its id.

- **For a person:** one sign-in ties your account to your wallet. You choose
  whether your handle is written out on chain.
- **For an app:** read on chain which account a wallet proved, with no
  server to trust and no account data to store.

## Words used here

- **Wallet:** the address you send transactions from.
- **Handle:** your account's public name, such as an X username.
- **Fingerprint:** a hash: the same input always gives the same one, and it
  cannot be turned back into the input. Anyone who has the input can
  compute it and compare.
- **Proof:** a short piece of data that shows a fact without revealing the
  data behind it.
- **Binding:** the record on chain that ties an account to a wallet.
- **Registry:** the contract that keeps every binding.
- **Notary:** a service that watches a sign-in with X or GitHub and signs
  what it saw.

## From your account to your wallet

```mermaid
sequenceDiagram
  actor You
  participant App
  participant Platform as Google, X, GitHub or Telegram
  participant Browser as Your browser
  participant Registry as Registry on chain
  You->>App: Choose an account to bind
  App->>Platform: Open the platform's sign-in
  You->>Platform: Sign in and approve
  Platform->>Browser: Answer about your account
  Note over Browser: For X and GitHub, a notary<br/>watches and signs the session
  Browser->>Browser: Make the proof
  You->>Registry: Send the proof from your wallet
  Registry->>Registry: Check the proof, then store the binding
```

1. **Sign in.** You sign in on the platform as you always do. Google and
   Telegram answer with a signed statement about your account; for X and
   GitHub, a notary watches the session and signs what it saw.
2. **Make the proof.** Your browser turns that answer into a proof. The
   proof names your wallet and the action you approved.
3. **Send it.** You send the proof in a transaction from that wallet.
4. **Stored.** The registry checks the proof and writes the binding, keyed
   by fingerprints of your account's id and handle. Your handle is written
   out only if you chose to show it. The fingerprints carry no secret:
   anyone who knows or guesses your handle or id can compute them and find
   your wallet. That is what lets an app find your wallet from your handle,
   for example to pay you
   ([why](/specs/ceremony-common/#12-security-considerations)).

[Who does what](/docs/overview/who-does-what/) names each party, and
[Why it is safe](/docs/overview/why-safe/) says what protects you at each
step.
