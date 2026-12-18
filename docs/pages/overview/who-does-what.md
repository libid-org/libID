---
title: Who does what
description: Each party in a libID binding, what it does, what it can see, and what it cannot do, in plain words.
sidebar:
  order: 2
---

A binding passes through a few hands. Each one has a single job.

```mermaid
flowchart LR
  You -->|sign in| Platform[Google, X,<br/>GitHub, Telegram]
  You -->|use| App
  App -->|runs| Browser[Your browser<br/>makes the proof]
  Notary -. watches X and GitHub sign-ins .-> Browser
  Browser -->|proof| Chain[Registry and<br/>verifiers on chain]
  Keeper -->|Google and Telegram keys| Chain
  Owners[Contract owners] -. choose verifiers and keys .-> Chain
```

| Who | Does | Sees | Cannot |
| --- | --- | --- | --- |
| You | choose the account and send the proof | everything about your own account | — |
| The app | runs the sign-in and builds the transaction, including its service fee | your account's id and handle | change the account or wallet a proof names |
| The platform | confirms you own the account | that you signed in to this app | bind an account on another platform |
| The notary | watches X and GitHub sign-ins and signs what it saw | the sessions it watches, your access token included | sign anything once its key is removed |
| The OAuth Bridge | gives the app its sign-in settings | Telegram accounts it relays, and Google's sign-in answer on its callback page | decide what the chain accepts |
| The keeper | brings Google's and Telegram's current keys on chain | public key lists | add a key the notary did not read from the platform |
| The verifiers | check each proof on chain | the proof and its public inputs | widen a proof's time limits |
| The contract owners | choose the verifiers, notary keys and key lists, and can upgrade the contracts | what is on chain | write a binding directly, though a verifier they choose or an upgrade can change stored bindings; every change they make is public |
| The chain | records who sent a transaction and when | what is on chain | — |

The chain keeps only fingerprints of your account's id and handle, and your
handle written out only when you choose to show it. Anyone who knows or
guesses your handle or id can still find your wallet
([why](/specs/ceremony-common/#12-security-considerations)). [How libID protects a binding](/docs/protocol/protections/)
gives each party's full detail, with the rules behind it.
