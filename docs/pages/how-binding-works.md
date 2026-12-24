---
title: How binding works
description: The steps from signing in to a platform to a binding on chain.
sidebar:
  order: 1
---

Binding is how a social account gets linked to a wallet address. The user
signs in, the browser makes a proof, and the wallet sends it to the chain.

Your app does not build the proof. The
[libID ceremony](/docs/reference/packages/#typescript-libidceremony) runs
steps 1 to 3 below in the user's browser and hands your app the result.
Your app encodes it and asks the user's wallet to send `bind`, step 4.
[Link an account from your app](/docs/get-started/link-an-account/) shows
both halves. This page explains what happens, so you know what a binding
rests on. The full rules are in the [specification](/specs/).

![1: your app asks for a binding for your wallet, in your browser. 2: you sign in. Google answers your browser directly; Telegram answers through the app's OAuth Bridge, which sees who you are; GitHub and X answer through the notary. The platforms, trusted, know your handle, not your wallet. 3: the notary, trusted, hands your browser stamped, sealed records; today, in Proxy mode, it sees your session, the handle and account id, and an MPC mode, already built, hides it. Your browser makes a zero-knowledge proof that the platform signed in this account for your wallet; the proof holds two nodes, hashes of your id and your handle. 4: your wallet sends bind. 5: on chain, in public, the verifiers check the proof and who signed: Google or Telegram itself, and for GitHub and X the notary. The verifiers are trusted, and so are their owners, who can change what they check. 6: the registry records your wallet with the two nodes; your handle shows only if you reveal it.](./diagrams/how-binding-works.svg)
![1: your app asks for a binding for your wallet, in your browser. 2: you sign in. Google answers your browser directly; Telegram answers through the app's OAuth Bridge, which sees who you are; GitHub and X answer through the notary. The platforms, trusted, know your handle, not your wallet. 3: the notary, trusted, hands your browser stamped, sealed records; today, in Proxy mode, it sees your session, the handle and account id, and an MPC mode, already built, hides it. Your browser makes a zero-knowledge proof that the platform signed in this account for your wallet; the proof holds two nodes, hashes of your id and your handle. 4: your wallet sends bind. 5: on chain, in public, the verifiers check the proof and who signed: Google or Telegram itself, and for GitHub and X the notary. The verifiers are trusted, and so are their owners, who can change what they check. 6: the registry records your wallet with the two nodes; your handle shows only if you reveal it.](./diagrams/how-binding-works.dark.svg)

The parties marked trusted must behave: the platform says who owns the
account, the notary signs only true records, and the verifiers and their
owners check proofs correctly. What the last box stores is public on chain:
the holder and two nodes, the hashes of the id and the handle. The handle
text is stored only if the holder discloses it; see
[Primary handle](/docs/concepts/primary-handle/).

The Google and Telegram paths have no notary in the sign-in itself, because
those platforms sign their tokens. The notary still matters for them: the
contracts learn each platform's signing keys from `GoogleJwtRoots` or
`TelegramJwtRoots`, and anyone can update a list with `rotate` and a
notary-signed reading of that platform's key list. The
[keeper](https://github.com/libid-org/keeper), a program anyone can run,
submits those readings. A false notary signature
there lets a fake key bind any account on that platform. See
[What a binding proves](/docs/concepts/trust/#whom-you-trust).

![1: the notary, trusted, reads and stamps Google's and Telegram's key lists as read today. 2: the keeper, a program anyone can run, carries them on chain. 3: the chain, public, keeps them in GoogleJwtRoots and TelegramJwtRoots, and the verifiers check every platform signature against them.](./diagrams/platform-keys.svg)
![1: the notary, trusted, reads and stamps Google's and Telegram's key lists as read today. 2: the keeper, a program anyone can run, carries them on chain. 3: the chain, public, keeps them in GoogleJwtRoots and TelegramJwtRoots, and the verifiers check every platform signature against them.](./diagrams/platform-keys.dark.svg)

## What it costs

- `quoteBind(platformId, version)` returns the verification fee. It is zero
  for Google and Telegram. For GitHub and X it is two notary fees, one per
  recorded session. `quoteBindFor(platformId, version, payload)` is what to
  send: the same amount, or zero when the proof is the last one the
  transaction verified, for another contract.
- The app may add a service fee: `feeAmount` and `feeReceiver` in the `bind`
  call. The proof does not cover it. The user agrees to it by sending the
  transaction.
- Gas. Most of it goes to verifying the zero-knowledge proof. On Sepolia
  in November and December 2026, a bind used about 1.2 million gas for
  Google, 2.0 million for Telegram and 2.4 million for GitHub. The price of
  gas is each network's own.

## The steps

1. The app asks for a binding. It names the holder's address, which is
   hashed with a random nonce into an authorization digest. The proof will
   be tied to that digest. The digest names no chain, so the proof can bind
   once on every chain that runs libID, sent from the same address. For a
   plain key that is the same person everywhere.

   :::caution[Contract wallets]
   A contract wallet's address can belong to someone else, or to nobody yet,
   on another chain. Once the proof is public, and until its time limit,
   whoever controls that address there can bind the identity to it. Bind
   from a contract wallet only if you control its address on every chain
   that runs libID.
   :::
2. The user signs in to the platform in a popup, with the normal OAuth
   sign-in. The digest goes into the sign-in request, so the platform's answer
   is tied to this one binding.
3. The browser collects evidence.
   - For Google and Telegram, the evidence is the signed sign-in token. A
     zero-knowledge proof shows that the platform signed it, with a key
     `GoogleJwtRoots` or `TelegramJwtRoots` lists, without putting the token
     on chain. Getting Telegram's token needs the app's client secret, so the
     OAuth Bridge swaps the sign-in code for it, and sees who the user is.
     Google's answer comes back to a page the Bridge serves, but stays in the
     browser and never reaches the Bridge's server.
   - For GitHub and X, the browser records two sessions with the platform
     using TLSNotary: getting the access token, and asking who the user is. A
     notary signs both records. A zero-knowledge proof shows the two sessions
     used the same token.

   On every platform the proof also checks that the id and the handle are
   exactly what the platform sent, and outputs their nodes. The proof sent to
   the chain contains the nodes, not the id or the handle.
4. Your app encodes the result as the payload, with `encodeOidcProof` for
   Google and Telegram or `encodeTlsNotaryProof` for GitHub and X. The
   user's wallet sends `bind` to `IdentityRegistry` with it, paying
   `quoteBindFor(platformId, version, payload)`, plus any service fee. If the user chose to disclose the
   handle, the app passes it to `bind`, and sets `primary` if the user chose
   it as the wallet's name. Otherwise it calls `bindPrivately`, or `bind`
   with an empty handle.
5. The contracts check it. `IdentityRegistry` hands the proof to the proof
   verifier, which picks the verifier for that platform and version. The
   verifier checks the proof, the notary signatures or the platform's
   signing key, and the time limits, and
   returns the id node, the handle node and `observedAt`.
6. `IdentityRegistry` writes the binding if the proof is for the calling
   address, has not been used on this chain, and is newer than what is stored. It emits
   `IdentityBound` with the two nodes. If `bind` was given a handle, it must
   hash to the proved handle node; the registry emits `HandleRevealed` with
   it. With `primary`, it also stores it as the wallet's primary handle and
   emits `HandlePublished`.

## Where to read more

- [Common ceremony rules](/specs/ceremony-common/): the digest, PKCE, and time
  limits.
- [Identity-platform ceremonies](/specs/platform-ceremonies/): exactly what is
  read from each platform.
