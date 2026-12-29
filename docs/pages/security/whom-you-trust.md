---
title: Whom you trust
description: Every party that takes part in a libID binding, what it sees, what it cannot do, and which of them your users rely on.
---

Several parties take part in making a binding. Most of them cannot change
what the chain accepts. This page names each one, then the few you rely on.

## Who does what

| Who | Does | Sees | Cannot |
| --- | --- | --- | --- |
| You | choose the account, sign in and send the proof from your wallet | everything about your own account | — |
| The app | starts the sign-in for the wallet it chooses, builds the transaction and sets its service fee | your account's id and handle | change the account or the wallet once the proof is made |
| The platform (Google, X, GitHub, Telegram) | confirms you own the account | that you signed in to this app | vouch for another platform's accounts |
| The notary | signs what X and GitHub answer once you are signed in; signs readings of Google's and Telegram's published keys | the browser's two requests with the access token left out, and of the answers some text around the token, your id and your handle, and commitments to those three; it does not receive the token in clear, and never your password | sign anything that counts once its key is removed |
| The OAuth Bridge, the server holding the app's sign-in registrations | gives the app its sign-in settings, names the CCDP Distribution, relays Telegram sign-ins; anyone can run one | Telegram accounts it relays; Google's answer reaches only the callback page it serves, in your browser, not its server | decide what the chain accepts |
| The CCDP Distribution, the server the Bridge names | serves the ceremony code your popup runs | requests for its public files; the code it serves runs in your browser and handles your sign-in there, so false code could use it to link your account to another wallet | make a proof without your sign-in on the platform |
| The keeper, a program anyone can run from its open code and public image | brings Google's and Telegram's current keys on chain | public key lists | submit a key list a notary did not read |
| The verifiers, contracts on chain | check each proof | the proof and its public inputs | widen a proof's time limits for a caller |
| The contract owners, one owner key | choose the verifiers, notary keys and key lists, and upgrade the contracts; through those choices they can change any binding | what is on chain | change anything without a public transaction |
| The chain | records who sent each transaction and when | what is on chain | — |

[How libID protects a binding](/docs/protocol/protections/#the-trust-boundaries)
lists what each party could do if it misbehaved, and what limits it, with the
contract lines.

## What you rely on

- **The notary, the one libID service whose word the chain accepts.** It
  vouches for X and GitHub sign-ins, which those platforms do not sign: the
  browser records the session with the platform using
  [TLSNotary](https://tlsnotary.org), and the notary signs that record. It
  also signs the readings of Google's and Telegram's signing keys that
  `GoogleJwtRoots.rotate` and `TelegramJwtRoots.rotate` accept from anyone.
  A false record could bind an X or GitHub account until the notary's key is
  removed, and a false reading could bind Google or Telegram accounts for up
  to 30 days.
  The table above says what a notary that follows the protocol sees. With the
  TLSNotary release in use, one that breaks it could also learn up to 128 bits
  from each check of the browser's proof. These bits mix the values hidden from
  it, the token, your id and your handle among them, and no way to recover a value
  from them has been shown
  ([advisory](https://github.com/tlsnotary/mpz2/security/advisories/GHSA-5cgf-xx3p-7h67)).
- **The owner key.** Through the verifiers, notary keys and key lists it
  chooses, and by an upgrade, it could bind any account to any address. See
  [The owner key](#the-owner-key).
- **Each platform, for its own accounts,** as with any sign-in on the web.
  GitHub, X, Google and Telegram decide who can sign in to an account and
  what their servers say about it.
- **The verifier contracts and the proving circuits behind them.** A faulty
  verifier can write or move any binding.
- **The ceremony code your app loads** from a CCDP Distribution, as with any
  web page's code. The table above says what false code could do.
- **The chain** your app reads from.
- **For names, the ENS gateway** and the owner of `handles.link`, if you
  resolve through ENS. See
  [What you trust](/docs/use-handles/ens/how-it-works/#what-you-trust).

`HandleEscrow` pays whoever `IdentityRegistry` says holds a handle. So every
party above can also redirect funds waiting in the escrow. Its owner can also
upgrade it to new code, which can move the funds it holds or read another
registry.

## The notary's key

It is an AWS KMS key that only the notary service can use. The plan spreads
the trust in it: the notary will run inside a TEE (a trusted execution
environment), then across independent operators.

## The owner key

The contracts are upgradeable proxies. On every network, one key owns all of
them. It is a single ordinary account, not a multisig or a contract, and a
change it makes takes effect at once, with no waiting period. Every change is
a public transaction; [Watching the owners](/docs/security/audits/#watching-the-owners)
lists the events.

It is an AWS KMS key: its private key never leaves KMS, and AWS access
policies decide who can have it sign. Upgrades are planned to move under
governance, or, once the protocol matures, to end: the registry becomes
append-only, so new verifiers can still be added, but the contracts no longer
change.

<!-- generated: networks owners -->
| Network | Owner of every libID contract |
| --- | --- |
| Every [mainnet](/docs/reference/addresses/#mainnets) | `0x7e00d33b5c571ca2b2879309C4846Ddd80f4128e` |
| Sepolia, Arbitrum Sepolia, Eden testnet | `0xDAEb247f5A90C53F2D7A80A81f6cb6acB0D8b907` |
<!-- /generated -->

On every mainnet that key owns `IdentityRegistry`, `HandleEscrow`,
`CeremonyProofVerifier`, `NotaryService`, the four platform verifiers,
`GoogleJwtRoots`, `TelegramJwtRoots`, `ReferralSplitterV2` and `LibidFactory`,
and the testnet key owns the same contracts on the testnets. On Ethereum it also owns the
`handles.link` name in ENS, and so chooses its resolver, and `HandleResolver`,
the resolver that answers for those names; the testnet key owns Sepolia's.
Check it yourself:

```sh
cast call $IDENTITY_REGISTRY 'owner()(address)' --rpc-url $RPC_URL
```

Each [network's page](/docs/networks/) gives `IDENTITY_REGISTRY` and
`RPC_URL`. On Sepolia it prints the testnet owner in the table above.
`cast codesize` on either owner prints `0`: no contract code, so a single
key. See [Addresses](/docs/reference/addresses/) for the other contracts, and
for [the versions they run](/docs/reference/addresses/#deployed-versions).
