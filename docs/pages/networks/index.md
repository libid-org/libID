---
title: All networks
description: Every network libID is deployed on, with its chain id, RPC and explorer.
sidebar:
  order: 0
---

libID runs on ten mainnets and three testnets. All mainnets share one set of
contract addresses, and all testnets share another. Both are on the
[Addresses](/docs/reference/addresses/) page. Each network's page has the
variables to run a guide there.

<!-- generated: networks table -->
| Network | Type | Chain id | `FROM_BLOCK` | RPC | Explorer |
| --- | --- | --- | --- | --- | --- |
| [Ethereum](/docs/networks/ethereum/) | Mainnet | `1` | `26287671` | `https://mainnet.gateway.tenderly.co` | [etherscan.io](https://etherscan.io) |
| [Arbitrum One](/docs/networks/arbitrum/) | Mainnet | `42161` | `519105428` | `https://arb1.arbitrum.io/rpc` | [arbiscan.io](https://arbiscan.io) |
| [Base](/docs/networks/base/) | Mainnet | `8453` | `53208873` | `https://base.gateway.tenderly.co` | [basescan.org](https://basescan.org) |
| [BNB Smart Chain](/docs/networks/bsc/) | Mainnet | `56` | `130318150` | `https://56.rpc.thirdweb.com` | [bscscan.com](https://bscscan.com) |
| [Eden](/docs/networks/eden/) | Mainnet | `714` | `235206947` | `https://rpc.eden.gateway.fm/` | [eden.blockscout.com](https://eden.blockscout.com) |
| [Avalanche C-Chain](/docs/networks/avalanche/) | Mainnet | `43114` | `101907100` | `https://avalanche-c-chain-rpc.publicnode.com` | [snowscan.xyz](https://snowscan.xyz) |
| [OP Mainnet](/docs/networks/optimism/) | Mainnet | `10` | `160268703` | `https://mainnet.optimism.io` | [optimistic.etherscan.io](https://optimistic.etherscan.io) |
| [Monad](/docs/networks/monad/) | Mainnet | `143` | `127031542` | `https://rpc2.monad.xyz` | [monadvision.com](https://monadvision.com) |
| [Arc](/docs/networks/arc/) | Mainnet | `5042` | `34109653` | `https://arc.gateway.tenderly.co` | [explorer.arc.io](https://explorer.arc.io) |
| [Polygon PoS](/docs/networks/polygon/) | Mainnet | `137` | `98286843` | `https://polygon-bor-rpc.publicnode.com` | [polygonscan.com](https://polygonscan.com) |
| [Sepolia](/docs/networks/sepolia/) | Testnet | `11155111` | `11963763` | `https://sepolia.gateway.tenderly.co` | [sepolia.etherscan.io](https://sepolia.etherscan.io) |
| [Arbitrum Sepolia](/docs/networks/arbitrum-sepolia/) | Testnet | `421614` | `323452844` | `https://sepolia-rollup.arbitrum.io/rpc` | [sepolia.arbiscan.io](https://sepolia.arbiscan.io) |
| [Eden testnet](/docs/networks/eden-testnet/) | Testnet | `3735928814` | `291663483` | `https://rpc.testnet.eden.gateway.fm/` | none listed |

On every network, GitHub, X, Google and Telegram accept bindings.
<!-- /generated -->

The guides' examples, such as `testyakly`, are bound on
[Sepolia](/docs/networks/sepolia/).

`FROM_BLOCK` is the block `IdentityRegistry` was deployed in. The
[events guide](/docs/guides/events/) reads from there. Any RPC for the same
chain works, as long as it keeps logs that old.

An X or GitHub binding pays the notary fee twice, once for each
attestation; a Google or Telegram binding pays none. Each network sets its
own fee, so read it with `quoteBind` instead of hard-coding it.

Where the data comes from:

- Networks, chain ids and addresses: the network files of
  [chain-configurations](https://github.com/libid-org/chain-configurations/tree/main/networks),
  which every deployment is applied from. If this page and that repository
  disagree, trust the repository.
- RPCs: the network file's public RPC. Ethereum, Sepolia, Base, Arc and BNB
  Smart Chain list another, because their file's RPC did not serve logs from
  `FROM_BLOCK`.
- Explorers: [ethereum-lists/chains](https://github.com/ethereum-lists/chains).
  It lists none for the Eden testnet.
- `FROM_BLOCK` and the platforms: read from each chain.

## Versions

These docs describe libID-contracts v0.27.0.
[What is live](/docs/reference/addresses/#what-is-live) says what a read of
every network found, and
[Deployed versions](/docs/reference/addresses/#deployed-versions) which
release each contract's deployed code matches.
