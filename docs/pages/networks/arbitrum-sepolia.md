---
title: Arbitrum Sepolia
description: libID on Arbitrum Sepolia, a testnet.
sidebar:
  order: 12
---

Arbitrum Sepolia is a testnet. It runs libID-contracts v0.27.0, at the
testnet [addresses](/docs/reference/addresses/), the same as Sepolia's.
`GoogleJwtRoots` runs earlier code; see [the deployed versions](/docs/reference/addresses/#deployed-versions).
GitHub, X, Google and Telegram accept bindings there.

<!-- generated: networks facts network=arbitrum-sepolia -->
| | |
| --- | --- |
| Type | Testnet; its contracts are at the [testnet addresses](/docs/reference/addresses/#testnets) |
| Chain id | `421614` |
| Accepts bindings from | GitHub, X, Google, Telegram |
| `IdentityRegistry` | [`0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D`](https://sepolia.arbiscan.io/address/0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D) |
| `HandleEscrow` | [`0xE7eb0c675B757C12B1312dF652242b863624Bfab`](https://sepolia.arbiscan.io/address/0xE7eb0c675B757C12B1312dF652242b863624Bfab) |
| `FROM_BLOCK` | `323452844`, the block `IdentityRegistry` was deployed in |
| Explorer | [sepolia.arbiscan.io](https://sepolia.arbiscan.io) |

To run a guide here, set:

```sh
export RPC_URL=https://sepolia-rollup.arbitrum.io/rpc
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
export HANDLE_ESCROW=0xE7eb0c675B757C12B1312dF652242b863624Bfab
export FROM_BLOCK=323452844
```
<!-- /generated -->
