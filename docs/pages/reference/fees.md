---
title: Fees
description: What a bind transaction pays, the amounts on Ethereum and Sepolia, and the calls that read them.
sidebar:
  order: 5
---

A bind transaction pays up to three amounts, in the network's own coin.
Reading a binding is free.

## Verification fee

It pays the notary for the X and GitHub sign-ins it records: two notary
fees per binding, one per recorded session. Google and Telegram pay none.

- [`quoteBind(platformId, verifierVersion)`](/docs/reference/identity-registry/#quotebind)
  on `IdentityRegistry` returns it before a proof exists, to show a price.
- [`quoteBindFor(platformId, verifierVersion, payload)`](/docs/reference/identity-registry/#quotebindfor)
  returns what to send with a given proof: the same amount, or zero when the
  transaction has already paid for this proof.

## Service fee

An app may add its own fee, as `feeAmount` and `feeReceiver` in
[`bind`](/docs/reference/identity-registry/#bind). The proof does not cover
it; the user agrees to it by sending the transaction.

`ReferralSplitterV2` is one receiver, called through
[`bindWithFeeCall`](/docs/reference/identity-registry/#bindwithfeecall). It
takes exactly its `fee()`, or `WAIVED()`, one wei, for a waived fee. When
the bind names a referring handle, `shareBps()` of the fee goes to that
handle through `HandleEscrow`, and the rest to the treasury.

## Gas

Most of the gas pays for checking the zero-knowledge proof.
[What it costs](/docs/how-binding-works/#what-it-costs) gives the gas a bind
has used.

## Amounts

Read on 18 December 2026, with verifier version 1:

| Network | GitHub or X | Google or Telegram | `ReferralSplitterV2` `fee()` | `shareBps()` |
| --- | --- | --- | --- | --- |
| Ethereum, block 26,660,523 | 0.000562 ETH | 0 | 0.005806 ETH | 3000 (30%) |
| Sepolia, block 12,365,876 | 0.00036 ETH | 0 | 0.0055 ETH | 3000 (30%) |

Each network sets its own amounts, in its own coin, and the owners can
change them: read them before you show a price.
[Read it from anywhere](/docs/get-started/link-an-account/#read-it-from-anywhere)
has the code. [Addresses](/docs/reference/addresses/) lists each network's
contracts.
