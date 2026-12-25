---
title: Ethereum
description: libID on Ethereum, a mainnet.
sidebar:
  order: 1
---

Ethereum mainnet is one of libID's mainnets. It runs libID-contracts
v0.27.0, at the mainnet [addresses](/docs/reference/addresses/), which
also lists the other mainnets. `GoogleJwtRoots` runs earlier code; see
[the deployed versions](/docs/reference/addresses/#deployed-versions). GitHub, X, Google and Telegram accept
bindings there.

<!-- generated: networks facts network=ethereum -->
| | |
| --- | --- |
| Type | Mainnet; its contracts are at the [mainnet addresses](/docs/reference/addresses/#mainnets) |
| Chain id | `1` |
| Accepts bindings from | GitHub, X, Google, Telegram |
| `IdentityRegistry` | [`0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA`](https://etherscan.io/address/0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA) |
| `HandleEscrow` | [`0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5`](https://etherscan.io/address/0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5) |
| `FROM_BLOCK` | `26287671`, the block `IdentityRegistry` was deployed in |
| Explorer | [etherscan.io](https://etherscan.io) |
| `HandleResolver` | [`0xc09bF842BAD6350a1600277a11D954c6891974CE`](https://etherscan.io/address/0xc09bF842BAD6350a1600277a11D954c6891974CE) |

To run a guide here, set:

```sh
export RPC_URL=https://mainnet.gateway.tenderly.co
export IDENTITY_REGISTRY=0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA
export HANDLE_ESCROW=0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5
export FROM_BLOCK=26287671
```
<!-- /generated -->

Names under `handles.link` resolve through ENS on Ethereum; see
[ENS names](/docs/use-handles/ens/names/).
