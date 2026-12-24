---
title: Why it is safe
description: What a libID binding proves, what it does not prove, and what it puts on chain for everyone to read.
---

libID is built so that the chain, not a company, decides what counts. The
chain checks every proof, anyone can read a binding, and anyone can run the
open services around it. The notary is the one libID service whose word the
chain accepts; the plan is to spread it across independent operators.
Today an owner key chooses the verifiers, the notary keys and the key lists,
and can upgrade the contracts; upgrades are planned to end as the protocol
matures.

| You want to know | Read |
| --- | --- |
| Who takes part, and what each can do | [Whom you trust](/docs/security/whom-you-trust/) |
| What the chain checks, and what happens when something goes wrong | [What protects you](/docs/security/what-protects-you/) |
| Whether it was audited, and where to report a problem | [Audits and reports](/docs/security/audits/) |
| The rule and the contract line behind each check | [How libID protects a binding](/docs/protocol/protections/) |

## What a binding proves

When `IdentityRegistry` says an address is the holder of an identity, it means
this:

> At time `observedAt`, someone signed in to this platform account and
> approved binding it to this address. The platform's own response named the
> id and the handle.

The holder had to send the transaction itself. A proof made for one holder
cannot bind another.

## What it does not prove

- That the same person still controls the account today. See
  [Freshness](/docs/link-accounts/freshness/).
- That the handle still belongs to the account on the platform today.
- Who the person is. A binding links an address to an account, not to a legal
  identity.
- That one person has one account. Anyone can create many accounts on these
  platforms and bind each of them.

## What becomes public

Binding an identity puts on chain, forever, the holder, the platform,
`observedAt`, and two nodes: hashes of the id and of the handle. The id is
never on chain. The handle is on chain only if a transaction discloses it:
a `bind` with the handle, a `publish` or a `reveal`, or a payment to the
handle by its text with `HandleEscrow.depositToHandle`. For Google, the handle is the
email address. See
[Platforms and nodes](/docs/link-accounts/platforms/#ids-and-handles).

A handle or id that was never disclosed is still not secret:

- A node is a SHA-256 of a public tag and the value, with no salt. Anyone
  who guesses a handle, an email address or an id can hash it and look it up.
- GitHub ids are sequential, so every GitHub id node is in effect public.
  X and Telegram ids and Google `sub` values are longer, but not secret:
  every app a user signs in to with Google knows that user's `sub`.
- A GitHub or X binding shows the byte lengths of the id and the handle.
- Every use of a node links to every other use of it.
- The app that runs the sign-in sees the id and the handle, and builds the
  `bind` call. So the app, not the contract, carries out your choice of
  whether the handle is disclosed. For Telegram, the OAuth Bridge that swaps
  the sign-in code sees them too.
- A disclosure cannot be taken back. `unpublish` clears only the primary
  handle. The `HandleRevealed` log and the transaction that carried the
  handle stay in the chain's history.
- A binding cannot be deleted. A newer proof of the same account moves it
  to another address, and the old one stays in the chain's history.
