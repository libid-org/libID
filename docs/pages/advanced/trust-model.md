---
title: Trust model
description: Every party libID relies on, what each can do if it misbehaves, and what limits the damage.
sidebar:
  order: 5
---

[What a binding proves](/docs/concepts/trust/) is the short version. This page
lists each party, from the [specification](/specs/#system-model-and-specification-ownership).
[Who does what](/docs/overview/#who-does-what) says the same in plain words,
and [Protections](/docs/protocol/protections/#the-trust-boundaries) gives the
contract lines that enforce each limit.

| Party | Trusted for | If it misbehaves |
| --- | --- | --- |
| The user | choosing the account and approving the binding | nothing beyond their own account |
| The app | running the [libID ceremony](/docs/reference/packages/#typescript-libidceremony) and its configuration, and disclosing the handle, or making it the primary handle, only when the user asks | can refuse to work, disclose a handle the user wanted kept private, or set it as the primary handle, but cannot change the account, the wallet, or the proof's time limits |
| The platform (GitHub, X, Google, Telegram) | saying who owns an account | can bind any account on that platform |
| The notary | signing true records of the user's GitHub and X sessions, and of Google's and Telegram's key lists | can bind any GitHub or X account, and, by sending a false key list to `GoogleJwtRoots.rotate` or `TelegramJwtRoots.rotate`, any Google or Telegram account |
| Google's and Telegram's signing keys | signing true sign-in tokens | a stolen key can bind any account on its platform |
| The OAuth Bridge | serving the sign-in settings, and for Telegram swapping the sign-in code for the token with the app's client secret | can stop sign-ins, and sees each user's Telegram identity, but cannot change what the chain accepts |
| The CCDP publisher | supplying the browser code and proving files, and a prover that keeps the user's identity private | false code can leak the user's account or sign-in; it cannot change the rules the contracts check |
| The proof verifier and platform verifiers | checking proofs correctly | a faulty one accepts false bindings for every platform it covers |
| The contract owners | choosing verifiers and keys, and upgrading | can change every rule, and so bind any account; can upgrade `HandleEscrow` and move the funds it holds |
| The chain | ordering transactions and reporting time | the usual risks of the chain |

## What limits the damage

- A proof names the operation it is for: one bind for one holder, or an
  Operation List whose entries are each read only by the contract they are
  for. The holder must send a bind itself, so a stolen proof cannot bind a
  different address.
- Each proof can be used once at each registry, only by the wallet it
  names, and an older proof cannot replace a newer one.
- Replacing a verifier or a key stops new bindings made with it. It does not
  undo bindings already written.
- A faulty verifier can write or move any binding. A binding it wrote with a
  time far in the future stays until the owners upgrade the registry, since
  no honest proof is newer.

## What is not covered

The specification lists what it does not defend against: a user misreading a
platform's consent screen, a compromised browser or build of the sign-in
flow, and several parties colluding. See
[Enforceable guarantees](/specs/#enforceable-guarantees-and-accepted-boundaries).
