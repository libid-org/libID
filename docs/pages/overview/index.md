---
title: How libID works
description: What libID gives a person and an app, and the path from a social account to a wallet binding, in plain words.
sidebar:
  order: 1
---

libID lets a person show that a wallet belongs to the owner of a Google, X,
GitHub or Telegram account. The chain stores a fingerprint of the account
instead of its id. A fingerprint is not a secret: anyone who knows your
handle can compute it and find your wallet. That is the point, since it lets
someone pay you by handle.

- **For a person:** you sign in once inside an app that uses libID, and your
  account is tied to your wallet.
- **For an app:** read from the registry contract which wallet an account
  bound, with no libID server to call and no account data to store.

## From your account to your wallet

1. **Sign in.** The app opens a popup where you sign in to Google, X,
   GitHub or Telegram as you always do, and approve. Google and Telegram
   answer with a signed statement about your account. For X and GitHub, a
   notary watches the sign-in and signs what it saw.
2. **Make the proof.** Your browser turns that answer into a proof. The
   proof names your wallet and the action you approved.
3. **Send it.** The app asks your wallet to send one transaction. It
   includes the fee the app charges, if any; check it before you approve.
4. **Stored.** The registry checks the proof and stores the binding under
   fingerprints of your account's id and handle. Whether your handle is
   also written out in plain text is chosen in the app; a well-behaved app
   asks you
   ([why](/specs/ceremony-common/#12-security-considerations)).

An app then reads the binding straight from the registry: given a handle,
it returns the wallet that bound it.

## Words used here

- **Wallet:** the app that holds your keys, and the address it sends
  transactions from.
- **Handle:** your account's public name, such as an X username.
- **Fingerprint:** a hash of a value. The same value always gives the same
  fingerprint, and the fingerprint cannot be turned back into the value,
  but anyone who has the value can compute it and compare. The rest of
  these docs call it a node.
- **Proof:** a short piece of data that shows a fact without revealing the
  data behind it.
- **Binding:** the record on chain that ties an account to a wallet.
- **Registry:** the contract that keeps every binding.
- **Notary:** a service that watches a sign-in with X or GitHub and signs
  what it saw.

## Who does what

| Who | Does | Sees | Cannot |
| --- | --- | --- | --- |
| You | choose the account, sign in and send the proof from your wallet | everything about your own account | — |
| The app | runs the sign-in, builds the transaction and sets its service fee | your account's id and handle | change the account or wallet a proof names |
| The platform (Google, X, GitHub, Telegram) | confirms you own the account | that you signed in to this app | vouch for another platform's accounts |
| The notary | watches X and GitHub sign-ins and signs what it saw; signs readings of Google's and Telegram's published keys | the sign-in, including the access token the platform issues, which can read your profile (and on X, your posts) | sign anything that counts once its key is removed |
| The OAuth Bridge, the server holding the app's sign-in registrations | gives the app its sign-in settings, names the CCDP Distribution, relays Telegram sign-ins; anyone can run one | Telegram accounts it relays; Google's answer reaches only the callback page it serves, in your browser, not its server | decide what the chain accepts |
| The CCDP Distribution, the server the Bridge names | serves the ceremony code your popup runs | requests for its public files; the code it serves runs in your browser and handles your sign-in there | make a proof without your sign-in on the platform |
| The keeper, a program anyone can run from its open code and public image | brings Google's and Telegram's current keys on chain | public key lists | submit a key list a notary did not read |
| The verifiers, contracts on chain | check each proof | the proof and its public inputs | widen a proof's time limits for a caller |
| The contract owners, one owner key | choose the verifiers, notary keys and key lists, and upgrade the contracts; through those choices they can change any binding | what is on chain | change anything without a public transaction |
| The chain | records who sent each transaction and when | what is on chain | — |

[What protects you](/docs/overview/why-safe/) says what the chain checks
and whom you trust, and [How libID protects a binding](/docs/protocol/protections/)
gives each party's full detail, with the rules behind it.
