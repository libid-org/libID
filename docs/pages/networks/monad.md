---
title: Monad
description: libID on Monad, a mainnet.
sidebar:
  order: 8
---

<!-- generated: networks facts network=monad -->
| | |
| --- | --- |
| Type | Mainnet; its contracts are at the [mainnet addresses](/docs/reference/addresses/#mainnets) |
| Chain id | `143` |
| Accepts bindings from | GitHub, X, Google, Telegram |
| `IdentityRegistry` | [`0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA`](https://monadvision.com/address/0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA) |
| `HandleEscrow` | [`0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5`](https://monadvision.com/address/0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5) |
| `FROM_BLOCK` | `127031542`, the block `IdentityRegistry` was deployed in |
| Explorer | [monadvision.com](https://monadvision.com) |

To run a guide here, set:

```sh
export RPC_URL=https://rpc2.monad.xyz
export IDENTITY_REGISTRY=0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA
export HANDLE_ESCROW=0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5
export FROM_BLOCK=127031542
```
<!-- /generated -->

`GoogleJwtRoots` here runs the code of libID-contracts v0.24.1, where a Google
key that a new reading replaces stays trusted up to 30 days; see [the deployed versions](/docs/reference/addresses/#deployed-versions).
