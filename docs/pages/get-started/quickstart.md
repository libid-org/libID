---
title: Quickstart
description: Read a libID name from the chain in a few minutes.
---

In this guide you find the address that holds a GitHub handle, and then
the handle that address shows as its name. You only read from the chain, so
you need no wallet and no tokens.

Every binding is public and was checked when it was made, so any script can
read it with no API key, account or libID server.

## Set up

You need [Node.js](https://nodejs.org) 22.12 or later, and a network that runs
libID. Set `RPC_URL` and `IDENTITY_REGISTRY` for it. For Sepolia:

<!-- generated: networks exports network=sepolia vars=RPC_URL,IDENTITY_REGISTRY -->
```sh
export RPC_URL=https://sepolia.gateway.tenderly.co
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
```
<!-- /generated -->

The other networks are listed under [All networks](/docs/networks/).
The guides use the GitHub handle `testyakly`, which is bound on Sepolia.

Create a project and install [viem](https://viem.sh) and the libID contracts
package:

```sh
mkdir libid-quickstart && cd libid-quickstart
npm init -y
npm install viem @libid/contracts@0.27.0
```

## The program

Create `index.mjs`:

```js
import { createPublicClient, http } from 'viem';
import { platformId, primaryHandleOf, resolveHandle } from '@libid/contracts';

const registry = {
  client: createPublicClient({ transport: http(process.env.RPC_URL) }),
  address: process.env.IDENTITY_REGISTRY,
};

const github = platformId('github');

const holder = await resolveHandle(registry, github, 'testyakly');
console.log(holder);

if (holder) {
  const primary = await primaryHandleOf(registry, holder);
  console.log(primary?.handle);
}
```

Run it:

```sh
node index.mjs
```

On Sepolia you will see:

```
0xB2C7C8eA84932a0dADf8F6f0550cFc89A345540c
testyakly
```

The first line is the address that holds the GitHub handle `testyakly`. The
second is the handle that address shows as its name.

On another network, nobody may hold `testyakly`, and it prints `null`. Try a
handle that someone has bound there.

## What it does

`registry` is `IdentityRegistry`, the contract that stores which address holds
which identity: a platform account it has proved.

`platformId('github')` is the platform's id. The others are
`platformId('x')`, `platformId('google')` and `platformId('telegram')`. See
[Platforms and nodes](/docs/link-accounts/platforms/).

`resolveHandle` returns the address that proved it holds the handle, or `null`
if nobody has. Only A to Z are folded to lowercase, so `TestYakly` finds
`testyakly`. `@testyakly` is different text, and nobody holds it.

`primaryHandleOf` returns the one handle the holder chose as its name, and
its `platformId`. A holder has at most one, on any platform. It returns
`null` if the holder has not chosen one, or if the handle now belongs to
someone else.

## From the command line

With [Foundry](https://getfoundry.sh) installed, `cast` makes the same call:

```sh
cast call $IDENTITY_REGISTRY 'resolveHandle(bytes32,string)(address)' \
  $(cast keccak github) testyakly --rpc-url $RPC_URL
```

See [Addresses](/docs/reference/addresses/) for every contract on every
network.

## Next steps

- [Link an account from your app](/docs/link-accounts/link-an-account/) binds
  a handle of your own, so you have one to look up.
- [Resolve a handle](/docs/use-handles/resolve-handle/) covers what else you can
  learn about a handle, such as when it was last proved.
- [Look up a wallet](/docs/use-handles/lookup-wallet/) lists every identity an
  address holds.
- [Gate a contract](/docs/use-handles/gate-contract/) does the same checks from
  Solidity.
