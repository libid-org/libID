---
title: Eden testnet
description: libID on Eden testnet, a testnet.
sidebar:
  order: 13
---

The Eden testnet runs libID-contracts v0.27.0, at the testnet
[addresses](/docs/reference/addresses/), the same as Sepolia's.
`GoogleJwtRoots` runs earlier code; see [the deployed versions](/docs/reference/addresses/#deployed-versions).
GitHub, X, Google and Telegram accept bindings there. [Eden](/docs/networks/eden/)
mainnet, chain id `714`, is one of the mainnets.

<!-- generated: networks facts network=eden-testnet -->
| | |
| --- | --- |
| Type | Testnet; its contracts are at the [testnet addresses](/docs/reference/addresses/#testnets) |
| Chain id | `3735928814` |
| Accepts bindings from | GitHub, X, Google, Telegram |
| `IdentityRegistry` | `0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D` |
| `HandleEscrow` | `0xE7eb0c675B757C12B1312dF652242b863624Bfab` |
| `FROM_BLOCK` | `291663483`, the block `IdentityRegistry` was deployed in |
| Explorer | none listed in ethereum-lists |

To run a guide here, set:

```sh
export RPC_URL=https://rpc.testnet.eden.gateway.fm/
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
export HANDLE_ESCROW=0xE7eb0c675B757C12B1312dF652242b863624Bfab
export FROM_BLOCK=291663483
```
<!-- /generated -->

The Eden testnet's chain id is larger than `2^31`, so ENS libraries such as
viem cannot compute its coin type. Pass it by hand to resolve a
`testnet.handles.link` name for the Eden testnet; see
[ENS names](/docs/use-handles/ens/names/#testnets).
