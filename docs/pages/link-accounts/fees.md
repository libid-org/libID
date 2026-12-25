---
title: Fees
description: What a bind transaction pays, the amounts on Ethereum and Sepolia, and the calls that read them.
---

Linking an account takes one transaction, and it pays up to three amounts,
in the network's own coin: a verification fee for X and GitHub, the app's
own fee if it charges one, and the network's transaction fee. Your wallet
shows the total before you approve. Reading a binding is free.

## Verification fee

It pays the notary for the X and GitHub sign-ins it records: two notary
fees per binding, one per recorded session. Google and Telegram pay none.

- [`quoteBind(platformId, verifierVersion)`](/docs/reference/identity-registry/#quotebind)
  on `IdentityRegistry` returns it before a proof exists, to show a price.
- [`quoteBindFor(platformId, verifierVersion, payload)`](/docs/reference/identity-registry/#quotebindfor)
  returns what to send with a given proof: the same amount, or zero when
  this payload, under this platform's verifier, is the last proof the
  transaction verified.

## Service fee

An app may add its own fee, which the user pays in the same transaction. It
is `feeAmount` and `feeReceiver` in
[`bind`](/docs/reference/identity-registry/#bind). The proof does not cover
it; the user agrees to it by sending the transaction.

`ReferralSplitterV2` is one receiver, called through
[`bindWithFeeCall`](/docs/reference/identity-registry/#bindwithfeecall). It
takes exactly its `fee()`, or `WAIVED()`, one wei, for a waived fee. When
the bind names a referring handle, `shareBps()` of the fee goes to that
handle through `HandleEscrow`, and the rest to the treasury. The treasury
takes the share too when the binder holds the referring handle, or when the
escrow refuses the deposit.

## Gas

Most of the gas pays for checking the zero-knowledge proof. On Sepolia
in November and December 2026, a bind used about 1.2 million gas for
Google, 2.0 million for Telegram and 2.4 million for GitHub. The price of
gas is each network's own.

## Amounts

Read on 18 December 2026, at Ethereum block 26,660,523 and Sepolia block
12,365,876, with verifier version 1:

| Amount | Ethereum | Sepolia |
| --- | --- | --- |
| Verification fee, GitHub or X | 0.000562 ETH | 0.00036 ETH |
| Verification fee, Google or Telegram | 0 | 0 |
| An app's fee through `ReferralSplitterV2` | 0.005806 ETH | 0.0055 ETH |
| The referrer's share of it, `shareBps()` | 30% | 30% |

Each network sets its own amounts, in its own coin, and the owners can
change them: read them before you show a price.
[Read it from anywhere](/docs/link-accounts/link-an-account/#read-it-from-anywhere)
has the code. [Addresses](/docs/reference/addresses/) lists each network's
contracts.
