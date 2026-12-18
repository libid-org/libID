---
title: All networks
description: Every network libID is deployed on, with its chain id.
sidebar:
  order: 0
---

libID runs on ten mainnets and three testnets. On every one of them,
GitHub, X, Google and Telegram accept bindings.

All mainnets share one set of contract addresses, and all testnets share
another. Both are on the [Addresses](/docs/reference/addresses/) page.

## Mainnets

| Network | Chain id | RPC endpoint |
| --- | --- | --- |
| [Ethereum](/docs/networks/ethereum/) | `1` | `https://ethereum-rpc.publicnode.com` |
| Arbitrum One | `42161` | `https://arb1.arbitrum.io/rpc` |
| Base | `8453` | `https://base-rpc.publicnode.com` |
| BNB Smart Chain | `56` | `https://bsc-rpc.publicnode.com` |
| Eden | `714` | `https://rpc.eden.gateway.fm/` |
| Avalanche C-Chain | `43114` | `https://avalanche-c-chain-rpc.publicnode.com` |
| OP Mainnet | `10` | `https://mainnet.optimism.io` |
| Monad | `143` | `https://rpc2.monad.xyz` |
| Arc | `5042` | `https://arc-rpc.publicnode.com` |
| Polygon PoS | `137` | `https://polygon-bor-rpc.publicnode.com` |

## Testnets

| Network | Chain id | RPC endpoint |
| --- | --- | --- |
| [Sepolia](/docs/networks/sepolia/) | `11155111` | `https://ethereum-sepolia-rpc.publicnode.com` |
| [Arbitrum Sepolia](/docs/networks/arbitrum-sepolia/) | `421614` | `https://sepolia-rollup.arbitrum.io/rpc` |
| [Eden testnet](/docs/networks/eden/) | `3735928814` | `https://rpc.testnet.eden.gateway.fm/` |

The RPC endpoints are the public ones chain-configurations uses. Any
endpoint for the same chain works.

## Running a guide on another network

Set `RPC_URL` to an endpoint for the network, and `IDENTITY_REGISTRY` and
`HANDLE_ESCROW` to the mainnet or testnet addresses. For example, on Base:

```sh
export RPC_URL=https://base-rpc.publicnode.com
export IDENTITY_REGISTRY=0xF39343fEbdA25cAa8C3861954E33F8a0189D4FDA
export HANDLE_ESCROW=0xf2731aB2c9451A9191e0Ef64D7fd5352068eB1b5
```

The guides' examples, such as `testyakly`, are bound on Sepolia. The
[events guide](/docs/guides/events/) also reads `FROM_BLOCK`, the block
`IdentityRegistry` was deployed in. The network pages give it for Ethereum,
Sepolia, Arbitrum Sepolia and the Eden testnet. For the others, find the
deployment block in a block explorer.

## Versions

Each network is upgraded on its own, so networks can run different builds
of the contracts. These docs describe the functions, events and errors of
libID-contracts v0.25.0. Every network above answers the read calls these
pages use.

The list comes from the network files of
[chain-configurations](https://github.com/libid-org/chain-configurations/tree/main/networks),
which every deployment is applied from. If this page and that repository
disagree, trust the repository.
