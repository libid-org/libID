---
title: How ENS names work
description: The resolver, the gateway, and what you trust when you resolve a handles.link name.
---

`handles.link` is a DNS name imported into ENS on Ethereum mainnet. Its
resolver is `HandleResolver`, one contract that answers for every name under
it. No name is stored anywhere. Testnet names work the same way, through
`testnet.handles.link` in ENS on Sepolia and the testnet gateway.

The exact rules for the resolver, the gateway and its answers are in the
[ENS integration spec](/specs/ens-integration/).

## Resolving a name

![1: your wallet asks ENS, on chain, who answers for this name; ENS names the resolver set on handles.link. 2: your wallet asks that resolver, HandleResolver, for the name's address on Ethereum; it says: ask the gateway. 3: your wallet asks the gateway, trusted, the same question; it looks in its copy of the registry and signs the answer. 4: your wallet asks HandleResolver whether the signed answer is good; it checks the signature and gives the address, or none. All of it only reads, so it costs no gas. A signed answer is good for 5 minutes.](../../diagrams/ens-resolving.svg)
![1: your wallet asks ENS, on chain, who answers for this name; ENS names the resolver set on handles.link. 2: your wallet asks that resolver, HandleResolver, for the name's address on Ethereum; it says: ask the gateway. 3: your wallet asks the gateway, trusted, the same question; it looks in its copy of the registry and signs the answer. 4: your wallet asks HandleResolver whether the signed answer is good; it checks the signature and gives the address, or none. All of it only reads, so it costs no gas. A signed answer is good for 5 minutes.](../../diagrams/ens-resolving.dark.svg)

The wallet names the chain it will send on, here Ethereum mainnet, and gets
the holder on that chain only. `Resolver` is `HandleResolver`,
set on `handles.link` in ENS on Ethereum. The signed answer is valid for 5
minutes.

1. The client asks ENS for the resolver of `octocat.github.handles.link`.
   There is none for the full name, so ENS returns the one set on
   `handles.link`.
2. The client calls `resolve` on `HandleResolver`. It replies with an
   `OffchainLookup` error that lists the gateway URLs.
3. The client asks the gateway. The gateway looks the handle up in its own
   copy of `IdentityRegistry` on the chain the client asked about, and signs
   the answer.
4. The client passes the signed answer back to `HandleResolver`, which checks
   the signature and returns the address.

Steps 2 and 4 are read-only calls. Nothing is sent and no gas is spent.

## The gateway

The gateway is part of the libID [indexer](https://github.com/libid-org/usernames-indexer).
The indexer follows `IdentityBound` and the other registry events and keeps
a copy of every binding on every chain the gateway serves. The gateway
answers from that copy, not from the chain. Its URL is
`https://names.handles.link/ens/{sender}/{data}.json`, and the testnet
gateway's is `https://testnet.names.handles.link/ens/{sender}/{data}.json`.

The chains it serves are listed by its status endpoint; see
[Which chains are served](/docs/use-handles/ens/names/#which-chains-are-served).

The copy runs a few blocks behind the chain. If it falls too far behind, the
gateway does not answer for that chain, and the client gets no address.

A signed answer is good for 5 minutes, and `HandleResolver` refuses any
answer that claims to be good for more than an hour. An answer stays valid
until it expires, even if the handle changed holder in between. So for a few
minutes after a handle moves, a name can still give the old holder.

## What you trust

When you resolve through ENS, you trust:

- the indexer, to copy the registry correctly and keep up with it,
- the gateway's signing key,
- the owner of `HandleResolver`, who chooses which keys and URLs it accepts,
- the owner of `handles.link` in ENS, who can point the name at another
  resolver with `setResolver`, and
- whoever controls the DNS zone of `handles.link`. It is a DNS name imported
  into ENS, so control of the zone can claim the ENS name again.

On Ethereum mainnet the key that owns the libID contracts also owns
`handles.link` and `HandleResolver`; see
[The owner key](/docs/security/whom-you-trust/#the-owner-key).

When you call `IdentityRegistry` yourself, you skip all of these: your code
reads the chain directly. You still trust the registry's owners and the
parties every binding rests on; see
[What you rely on](/docs/security/whom-you-trust/#what-you-rely-on). Use
`IdentityRegistry` when the amount at stake is large.
