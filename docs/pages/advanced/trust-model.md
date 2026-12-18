---
title: Trust model
description: Where to find every party libID relies on, and what limits the damage when one misbehaves.
sidebar:
  order: 5
---

[What a binding proves](/docs/concepts/trust/) is the short version. Two
pages list every party libID relies on, what each can do if it misbehaves,
and what limits it:

- [Who does what](/docs/overview/#who-does-what), in plain words.
- [Protections](/docs/protocol/protections/#the-trust-boundaries), with the
  contract lines that enforce each limit.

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
