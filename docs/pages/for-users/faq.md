---
title: FAQ
description: Short answers about linking an account to a wallet with libID, its cost, its safety and what becomes public.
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

The chain checks every proof, and the notary is the one libID service
whose word it accepts. Today an owner key also chooses the verifiers, notary
keys and key lists and can upgrade the contracts; through these it can
change a binding (below). Upgrades are planned to end.
[What protects you](/docs/security/what-protects-you/) has each part.

## Can linking take money from my wallet?

Only the amount you approve. The transaction pays the fees your wallet shows
and records the link. It gives no one a right to spend from your wallet
later.

## What does it cost?

Reading a binding is free. Linking pays the network's transaction fee,
plus a small fee for GitHub and X, set per chain; Google and Telegram have
none. An app may add its own fee. Paying a handle through the escrow costs
the transaction fee only. [Fees](/docs/link-accounts/fees/) gives the amounts
and how to read them.

## Can I unlink my account?

Not delete it: a binding stays on chain. You can move it by proving the
account again from another address. A handle you showed as your name can be
hidden again with `unpublish`, but it stays in the chain's history. See
[What becomes public](/docs/security/#what-becomes-public).

## Can the owners change my binding?

Yes. The contract owners can select a verifier that accepts any proof, or
upgrade the registry, and either way move a binding. Each such change is a
public transaction and takes effect at once. See
[The owner key](/docs/security/whom-you-trust/#the-owner-key).

## Can money sent to my handle be gone before I claim it?

Yes. If you have not linked the handle yet, the sender can take the money
back 30 days after their last payment to it. Link the handle and claim before
then; see [If someone paid you before you linked](/docs/for-users/#if-someone-paid-you-before-you-linked).

## What happens if someone's account is hacked?

The attacker can bind the account to their own address, and payments to the
handle go to them until the real owner proves the account again. See
[When things go wrong](/docs/security/what-protects-you/#when-things-go-wrong).

## What if a handle is given to someone else?

Once the new holder proves it, it points to their address. Apps that saved
the old identity's id node can notice with `resolveHandleAndId`. See
[Resolve a handle](/docs/use-handles/resolve-handle/#notice-a-new-holder).

## Does libID stop one person from having many accounts?

No. A binding proves that an address holds an account, not that a person has
only one.

## Is my email public if I bind Google?

Not unless it is disclosed. The handle of a Google account is its email
address. A binding puts only its fingerprint (a node) on chain. The address
is on chain if you disclose it, with `bind`, `publish` or `reveal`, or if
someone pays it by its text, with `HandleEscrow.depositToHandle`. Once on
chain, it stays in the chain's history for good, even after `unpublish`.

A fingerprint does not keep the address secret. Anyone who guesses the
address can compute it and find your binding. See
[What becomes public](/docs/security/#what-becomes-public).
