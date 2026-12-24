---
title: The keeper
description: How the keeper keeps Google's and Telegram's signing keys trusted on chain, when it submits a notarized reading and what that costs, and what it protects and assumes.
---

A Google or Telegram proof verifies only under a signing key the issuer's
key list (`GoogleJwtRoots`, `TelegramJwtRoots`) trusts, and the list learns
keys only from notarized readings of the issuer's published key set. The
[keeper](https://github.com/libid-org/keeper) is a service that submits
those readings. Submitting is open to anyone: `rotate` takes no role and no
allowlist, only the Notary Fee and gas, but each reading must carry the
signature of a notary key the Notary Service trusts. Anyone can run an OAuth
Bridge or a keeper: their code is open and their images are public
([What you rely on](/docs/security/whom-you-trust/#what-you-rely-on)). Keeper links show the
[v0.9.0](https://github.com/libid-org/keeper/tree/v0.9.0) release, contract
links the
[`libid-contracts` v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0)
release.

![Every hour, 1: the keeper asks Google or Telegram which keys it publishes now. 2: it asks the key list on chain how long it trusts each key: 30 days at most, with one list on each network. 3: if a key is new, gone or near its end, it asks the notary, trusted, to read them again; the notary asks Google or Telegram the same and signs what it saw. 4: the keeper brings the reading and the notary fee to the key list, which checks who signed, the host, the request, the time and the keys, then keeps them. Anyone can do this, not only the keeper. When no key calls for it, it stops after step 2.](../diagrams/keeper-hour.svg)
![Every hour, 1: the keeper asks Google or Telegram which keys it publishes now. 2: it asks the key list on chain how long it trusts each key: 30 days at most, with one list on each network. 3: if a key is new, gone or near its end, it asks the notary, trusted, to read them again; the notary asks Google or Telegram the same and signs what it saw. 4: the keeper brings the reading and the notary fee to the key list, which checks who signed, the host, the request, the time and the keys, then keeps them. Anyone can do this, not only the keeper. When no key calls for it, it stops after step 2.](../diagrams/keeper-hour.dark.svg)

## What it does

- **It polls every hour.** Each tick fetches each issuer's published key
  set directly and asks each configured key list, on every network, how
  long it trusts each published key
  ([`config.rs:64`](https://github.com/libid-org/keeper/blob/v0.9.0/src/config.rs#L64),
  [`JwtRootsBase.sol:380`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L380)).
- **It rotates when trust runs short.** A list needs a reading when a
  published key is untrusted, expired or within seven days of expiry, the
  list's own renewal margin, or when the list trusts a key the issuer no
  longer publishes
  ([`config.rs:68`](https://github.com/libid-org/keeper/blob/v0.9.0/src/config.rs#L68),
  [`JwtRootsBase.sol:406`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L406)).
  An unchanged set is read again about 23 days after its last reading; a
  key the issuer starts publishing is read at the next poll, unless a hold
  or the cap below delays it.
- **One notarized reading serves every network.** The keeper asks the notary
  for one reading per issuer per tick, and submits it to each list that
  needs it
  ([`run.rs:338`](https://github.com/libid-org/keeper/blob/v0.9.0/src/run.rs#L338)).
- **It submits only the set it decided on.** If the notarized reading lists
  other keys than the poll saw, as while the issuer's servers disagree, the
  keeper submits nothing that tick
  ([`run.rs:356`](https://github.com/libid-org/keeper/blob/v0.9.0/src/run.rs#L356)).
- **It waits out disagreement.** A dropped key calls for a rotation only
  once the list's reading is six hours old, and a key the issuer publishes
  again only six hours after the reading that dropped it. While the list's
  previous reading is younger than seven hours, no rotation is sent at all,
  a new key's included. Servers that answer with different sets therefore
  cannot make it pay a fee every tick
  ([`config.rs:73-85`](https://github.com/libid-org/keeper/blob/v0.9.0/src/config.rs#L73-L85),
  [`chain.rs:95-101`](https://github.com/libid-org/keeper/blob/v0.9.0/src/chain.rs#L95-L101),
  [`:266`](https://github.com/libid-org/keeper/blob/v0.9.0/src/chain.rs#L266)).
- **It reads Telegram again when the reply is compressed.** The list refuses
  an encoded reply, so the keeper ends such a session before the notary
  signs and tries again, up to ten times
  ([`proof.rs:28`](https://github.com/libid-org/keeper/blob/v0.9.0/src/proof.rs#L28)).
- **It caps gas.** Each network sets the most a send may pay per gas; a
  rotation above it fails before it is signed
  ([`fee.rs:1-6`](https://github.com/libid-org/keeper/blob/v0.9.0/src/fee.rs#L1-L6)).

On chain, `rotate` takes exactly the Notary Fee, has the Notary Service
authenticate the reading, then checks the issuer's host, the request, the
response and the reading's time before applying it whole
([`JwtRootsBase.sol:341-370`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L341-L370)).

## What it protects

- **Published keys are renewed and listed.** Renewing with seven days left
  keeps a published key from lapsing. A newly published key is listed
  after the next hourly poll whose rotation succeeds outside the cap, and a
  published key the list moved to its previous set waits out the six-hour
  restore hold; a reading from a lagging server, which anyone may submit,
  starts both. Meanwhile anyone may submit a reading that lists the key.
  REQ-PLAT-82 asks that Telegram's keys be listed within an hour
  ([REQ-PLAT-82](/specs/platform-ceremonies/#6a3-signing-keys),
  [§3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle)).
- **A dropped Telegram key stops being trusted within hours.** Once the
  issuer stops publishing a key `TelegramJwtRoots` trusts, the keeper reads
  again after its six-hour hold, and that reading leaves the key trusted
  for at most two hours after the block that admits it, and never past 30
  days after the last reading that listed it
  ([REQ-PLAT-72](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:800-801`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L800-L801)).
  `GoogleJwtRoots` still runs the code of libID-contracts v0.22.0 (v0.24.1
  on Avalanche C-Chain, OP Mainnet, Monad, Arc and Polygon PoS): a key
  Google drops stays trusted for up to 30 days after the last reading that
  listed it, where v0.27.0 trusts it for at most 2 hours after the block
  that admits the reading that replaced it
  ([`GoogleJwtRoots.sol:346-351`](https://github.com/libid-org/libid-contracts/blob/v0.22.0/solidity/contracts/ceremony/GoogleJwtRoots.sol#L346-L351),
  [`:725-728`](https://github.com/libid-org/libid-contracts/blob/v0.22.0/solidity/contracts/ceremony/GoogleJwtRoots.sol#L725-L728)).
- **An old reading cannot roll a list back.** Anyone may submit, so a
  reading must be at most an hour old and strictly newer than that list's
  current reading. Within its hour the same reading can update any list
  that has not applied it, on any chain: that is how one reading serves
  every network
  ([REQ-PLAT-71](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:792`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L792)).

What a key list accepts from any submitter, the keeper included, is in
[How libID protects a binding](/docs/protocol/protections/#the-keeper).

## What it assumes

- **Someone submits.** Rotation permits recovery, not uninterrupted service:
  if no reading lands for 30 days the list trusts no key, and until a
  reading lists a key the issuer just started signing with, proofs under it
  fail
  ([§3.4 Signing-key lifecycle](/specs/platform-ceremonies/#34-signing-key-lifecycle)).
- **The issuer lists a key before it signs with it.** Nothing guarantees the
  lead. Until the reading that lists a new key lands, at the next
  successful poll outside the cap, proofs under that key fail
  ([§3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [REQ-PLAT-82](/specs/platform-ceremonies/#6a3-signing-keys)).
- **The notary is honest.** A notary key that signs a false reading admits
  a key the issuer never published
  ([ASM-NOTARY-01](/specs/ceremony-common/#3-assumptions)).

## Further reading

- [Platform ceremonies §3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle)
  and [§6a.3](/specs/platform-ceremonies/#6a3-signing-keys): the key lists'
  rules for Google and Telegram.
- [How Google and Telegram sign-in is proved](/docs/protocol/google-and-telegram/):
  how a proof uses the key list.
- The keeper's [README](https://github.com/libid-org/keeper/blob/v0.9.0/README.md):
  configuration, the fee cap and its end-to-end test.
