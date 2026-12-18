---
title: FAQ
description: Common questions.
sidebar:
  order: 2
---

## What is libID?

A way to link a social account, on GitHub, X, Google or Telegram, to a
wallet address, so that anyone can read the link from the chain. See the
[Introduction](/docs/).

## Who is it for?

Developers whose apps or contracts show names, pay handles or admit verified
accounts, and the people who link their accounts in those apps.

## Is it live?

Yes. It runs on ten mainnets, Ethereum among them, and on three testnets.
See [Addresses](/docs/reference/addresses/).

## Where do I link my account?

In an app built on libID that offers it. libID has no sign-up of its own;
the link is a transaction your wallet sends.

## Where can I test today?

On [Sepolia](/docs/networks/sepolia/),
[Arbitrum Sepolia](/docs/networks/arbitrum-sepolia/) or the
[Eden testnet](/docs/networks/eden/), which run the current contracts. The
guides use Sepolia. To send transactions without spending anything, fork
Sepolia with anvil; see [Test on a local chain](/docs/guides/local-chain/).

## How does a user create a binding?

Your app runs the [libID ceremony](/docs/reference/packages/#typescript-libidceremony):
the sign-in in a popup that turns the platform's answer into a proof. Your
app then sends `bind` from the user's wallet. See
[Link an account from your app](/docs/get-started/link-an-account/) and
[How binding works](/docs/advanced/how-binding-works/).

## What does it cost?

Reading is free. A binding costs gas plus `quoteBind`, which is zero for
Google and Telegram and two notary fees for GitHub and X: 0.000562 ETH on
Ethereum and 0.00036 ETH on Sepolia when this page was written. The owners
can change it, so read `quoteBind` before you show a price; see
[Link an account from your app](/docs/get-started/link-an-account/#read-it-from-anywhere).
An app may add its own fee. The escrow costs gas only.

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
