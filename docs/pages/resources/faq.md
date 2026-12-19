---
title: FAQ
description: Common questions.
sidebar:
  order: 2
---

## What is libID?

An open protocol that links a social account, on GitHub, X, Google or
Telegram, to a wallet address. The link is kept in a public registry on the
chain, so anyone can read it. See the [Introduction](/docs/).

## Who is it for?

Developers whose apps or contracts show names, pay handles or admit verified
accounts, and the people who link their accounts in those apps.

## Is it live?

Yes. It runs on ten mainnets, Ethereum among them, and on three testnets.
See [Addresses](/docs/reference/addresses/).

## Is it safe?

The chain checks every proof, and anyone can read a binding. The notary,
which vouches for X and GitHub sign-ins, is the one service you trust; the
plan is to spread it across independent operators. The one exception is
contract upgrades: today an owner key, held under AWS KMS policy, can
upgrade the contracts, and through them change a binding (below); upgrades
are planned to end as the protocol matures. See
[What protects you](/docs/overview/why-safe/).

## Where do I link my account?

In an app built on libID that offers it. One such app is
[handles.link](https://handles.link); any app that uses libID works the same
way. See [For users](/docs/overview/for-users/#how-you-link-it). libID has no
sign-up of its own: you sign in to the platform in a popup, then approve the
transaction your wallet sends.

## What do I need to link an account?

A wallet app, which holds your address and approves transactions; enough of
the network's coin to pay the fees; and the account you want to link.

## Can linking take money from my wallet?

Only the amount you approve. The transaction pays the fees your wallet shows
and records the link. It gives no one a right to spend from your wallet
later.

## Where can I test today?

On [Sepolia](/docs/networks/sepolia/),
[Arbitrum Sepolia](/docs/networks/arbitrum-sepolia/) or the
[Eden testnet](/docs/networks/eden-testnet/). The
guides use Sepolia. To send transactions without spending anything, fork
Sepolia with anvil; see [Test on a local chain](/docs/guides/local-chain/).

## How do I let users link accounts in my app?

libID does not run an OAuth Bridge that other apps can use today. To create
bindings in your own app, you run your own
[OAuth Bridge](https://github.com/libid-org/libID-bridge-rs), with your own
OAuth app registered at each platform. The Bridge points the browser at a
CCDP Distribution: CCDP, the
[Ceremony Cross-Document Protocol](/specs/ccdp/), is how the sign-in pages
talk to each other, and a Distribution serves the code that runs the sign-in
and builds the proof. Use the one libID publishes at `https://ccdp.lib.id`,
or your own. The libID repository's
dev app starts a Bridge, a CCDP Distribution and a notary on your machine:

```sh
pnpm -C ts dev
```

See its [README](https://github.com/libid-org/libID/tree/main/ts/apps/dev).
Your app then:

1. Builds the operation with `bindOperation(holder)` from
   `@libid/contracts`. Its domain is `BIND_DOMAIN` and its data is the
   holder's address.
2. Runs the [libID ceremony](/docs/reference/packages/#typescript-libidceremony)
   against your Bridge with that domain and data.
3. Encodes the proof with `encodeTlsNotaryProof` for GitHub and X, or
   `encodeOidcProof` for Google and Telegram.
4. Reads the fee with `quoteBindFor` (see [Fees](/docs/reference/fees/)),
   and sends `bind` to `IdentityRegistry` from the holder's wallet.

[Link an account from your app](/docs/get-started/link-an-account/) does
all four in one web page. See [How binding works](/docs/how-binding-works/).

## What does it cost?

Reading a binding is free. Linking pays the network's transaction fee,
plus a small fee for GitHub and X, set per chain; Google and Telegram have
none. An app may add its own fee. Paying a handle through the escrow costs
the transaction fee only. [Fees](/docs/reference/fees/) gives the amounts
and how to read them.

## Can I unlink my account?

Not delete it: a binding stays on chain. You can move it by proving the
account again from another address. A handle you showed as your name can be
hidden again with `unpublish`, but it stays in the chain's history. See
[What becomes public](/docs/concepts/trust/#what-becomes-public).

## Can the owners change my binding?

Yes. The contract owners can select a verifier that accepts any proof, or
upgrade the registry, and either way move a binding. Each such change is a
public transaction and takes effect at once. See
[Current status](/docs/concepts/trust/#current-status).

## What happens if someone's account is hacked?

The attacker can bind the account to their own address, and payments to the
handle go to them until the real owner proves the account again. See
[What a binding proves](/docs/concepts/trust/#when-things-go-wrong).

## What if a handle is given to someone else?

Once the new holder proves it, it points to their address. Apps that saved
the old identity's id node can notice with `resolveHandleAndId`. See
[Resolve a handle](/docs/guides/resolve-handle/#notice-a-new-holder).

## Does libID stop one person from having many accounts?

No. A binding proves that an address holds an account, not that a person has
only one.

## Is my email public if I bind Google?

Not unless it is disclosed. The handle of a Google account is its email
address. A binding puts only its node, a SHA-256 hash, on chain. The address
is on chain if you disclose it, with `bind`, `publish` or `reveal`, or if
someone pays it by its text, with `HandleEscrow.depositToHandle`. Once on
chain, it stays in the chain's history for good, even after `unpublish`.

A node does not keep the address secret. Anyone who guesses it can hash it
and find your binding. See
[What becomes public](/docs/concepts/trust/#what-becomes-public).
