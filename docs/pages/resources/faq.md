---
title: FAQ
description: Common questions.
sidebar:
  order: 2
---

## Where can I test today?

On [Sepolia](/docs/networks/sepolia/),
[Arbitrum Sepolia](/docs/networks/arbitrum-sepolia/) or the
[Eden testnet](/docs/networks/eden-testnet/). The
guides use Sepolia. To send transactions without spending anything, fork
Sepolia with anvil; see [Test on a local chain](/docs/guides/local-chain/).

## How does a user create a binding?

People link an account at [handles.link](https://handles.link), a separate
app built on libID.

libID does not run an OAuth Bridge that other apps can use today. To create
bindings in your own app, you run your own
[OAuth Bridge](https://github.com/libid-org/libID-bridge-rs), with your own
OAuth app registered at each platform. The Bridge points the browser at a
CCDP Distribution, the code that runs the sign-in and builds the proof: the
one libID publishes at `https://ccdp.lib.id`, or your own. The libID repository's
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
4. Reads the fee with `quoteBindFor`, and sends `bind` to `IdentityRegistry`
   from the holder's wallet.

See [How binding works](/docs/advanced/how-binding-works/).

## What does it cost?

Reading is free. A binding costs gas plus `quoteBind`, which is zero for
Google and Telegram and two notary fees for GitHub and X. An app may add its own fee. The
escrow costs gas only.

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
