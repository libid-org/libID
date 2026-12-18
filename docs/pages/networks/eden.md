---
title: Eden testnet
description: The Eden testnet deployment.
sidebar:
  order: 2
---

| | |
| --- | --- |
| Chain id | `3735928814` |

The Eden testnet runs libID-contracts v0.27.0, at the testnet
[addresses](/docs/reference/addresses/), the same as Sepolia's.
`GoogleJwtRoots` runs earlier code; see [the deployed versions](/docs/reference/addresses/#deployed-versions). GitHub, X,
Google and Telegram accept bindings there. Eden mainnet, chain id `714`, is
one of the [mainnets](/docs/reference/addresses/).

To run a guide against the Eden testnet, set `RPC_URL` to an Eden RPC endpoint, and:

```sh
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
export HANDLE_ESCROW=0xE7eb0c675B757C12B1312dF652242b863624Bfab
export FROM_BLOCK=291663483
```

`FROM_BLOCK` is the block `IdentityRegistry` was deployed in. The
[events guide](/docs/guides/events/) reads from there.

The Eden testnet's chain id is larger than `2^31`, so ENS libraries such as
viem cannot compute its coin type. Pass it by hand to resolve a
`testnet.handles.link` name for the Eden testnet; see
[ENS names](/docs/ens/names/#testnets).
