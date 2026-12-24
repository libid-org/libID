---
title: Sepolia
description: libID on Sepolia, a testnet.
sidebar:
  order: 11
---

Sepolia is a testnet. It runs libID-contracts v0.27.0, at the testnet
[addresses](/docs/reference/addresses/), the same as the Eden testnet's.
`GoogleJwtRoots` runs earlier code; see [the deployed versions](/docs/reference/addresses/#deployed-versions).
GitHub, X, Google and Telegram accept bindings there. The guides run
against Sepolia.

<!-- generated: networks facts network=sepolia -->
| | |
| --- | --- |
| Type | Testnet; its contracts are at the [testnet addresses](/docs/reference/addresses/#testnets) |
| Chain id | `11155111` |
| Accepts bindings from | GitHub, X, Google, Telegram |
| `IdentityRegistry` | [`0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D`](https://sepolia.etherscan.io/address/0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D) |
| `HandleEscrow` | [`0xE7eb0c675B757C12B1312dF652242b863624Bfab`](https://sepolia.etherscan.io/address/0xE7eb0c675B757C12B1312dF652242b863624Bfab) |
| `FROM_BLOCK` | `11963763`, the block `IdentityRegistry` was deployed in |
| Explorer | [sepolia.etherscan.io](https://sepolia.etherscan.io) |
| `HandleResolver` | [`0x20E9fED3075Fd19c446FaAC8Dd55e6E633629c16`](https://sepolia.etherscan.io/address/0x20E9fED3075Fd19c446FaAC8Dd55e6E633629c16) |

To run a guide here, set:

```sh
export RPC_URL=https://sepolia.gateway.tenderly.co
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
export HANDLE_ESCROW=0xE7eb0c675B757C12B1312dF652242b863624Bfab
export FROM_BLOCK=11963763
```
<!-- /generated -->

The guides use the GitHub handle `testyakly`, bound there to
`0xB2C7C8eA84932a0dADf8F6f0550cFc89A345540c`. That address also holds
identities on other platforms whose handles were never disclosed;
[Look up a wallet](/docs/use-handles/lookup-wallet/#list-every-identity) lists
them.

Some free RPCs drop logs as old as `FROM_BLOCK`. The RPC above keeps them,
and answers up to 1400 blocks of logs per request.

Sending a transaction on Sepolia needs Sepolia ETH, which Sepolia faucets
give for free. To test without it, fork Sepolia with anvil, whose accounts
start funded; see [Test on a local chain](/docs/reference/local-chain/).

Names resolve as `<handle>.<platform>.testnet.handles.link` through ENS on
Sepolia; see [ENS names](/docs/use-handles/ens/names/#testnets).
