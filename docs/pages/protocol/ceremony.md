---
title: The ceremony
description: How a libID ceremony turns a sign-in into a proof bound to one transaction, how the popup carries it, what it protects and what it assumes.
---

A ceremony is the steps that turn a sign-in with Google, X, GitHub or
Telegram into a proof the chain accepts for one transaction only. It runs in
the user's browser, in a popup the app opens. Contract links show the
`libid-contracts` v0.27.0 release.

![1: in your browser, your app fixes the transaction first: one hash of it, the digest. 2: you sign in at Google, Telegram, X or GitHub, trusted, and the digest goes with you. 3: in the popup, the evidence comes back with the digest in it: a signed token from Google or Telegram; for X and GitHub, records a notary signed. 4: the popup proves, in your browser, whose account it is; your id and handle leave it only as hashes. 5: your wallet sends the proof with bind. 6: the chain, public, computes the digest again from the call. With the same digest in the evidence, never used before and still in time, the binding is written. Sent from another wallet, or with another address in it, it is refused.](../diagrams/ceremony.svg)
![1: in your browser, your app fixes the transaction first: one hash of it, the digest. 2: you sign in at Google, Telegram, X or GitHub, trusted, and the digest goes with you. 3: in the popup, the evidence comes back with the digest in it: a signed token from Google or Telegram; for X and GitHub, records a notary signed. 4: the popup proves, in your browser, whose account it is; your id and handle leave it only as hashes. 5: your wallet sends the proof with bind. 6: the chain, public, computes the digest again from the call. With the same digest in the evidence, never used before and still in time, the binding is written. Sent from another wallet, or with another address in it, it is refused.](../diagrams/ceremony.dark.svg)

## What it does

1. **Fix the transaction first.** Before the sign-in starts, the ceremony
   code hashes the operation, the ceremony version, a fresh random nonce
   and the transaction's data into one keccak256 hash, the Authorization
   Digest; [§5](/specs/ceremony-common/#5-authorization-digest) gives its
   exact byte layout.

2. **Carry the digest into the sign-in.** Google and Telegram sign it into
   the token as the OIDC `nonce`. X and GitHub carry it as the PKCE
   verifier, `code_verifier = BASE64URL(SHA256(authorizationDigest ||
   authorizationNonce))`, which the platform checks against the challenge
   it saw at sign-in
   ([§5 binding methods](/specs/ceremony-common/#5-authorization-digest),
   [§7](/specs/ceremony-common/#7-pkce-construction)).
3. **Run the sign-in in a popup.** The app and the popup talk over one
   logical connection that survives the popup's navigation to the platform
   and back. Each end accepts only origins on its allowlist, and only the
   app can navigate or close the popup through the connection
   ([the popup transport](/docs/protocol/popup-transport/),
   [popup transport §4](/specs/popup-transport/#4-security-properties)).
4. **Collect the evidence.** Google and Telegram return a signed ID token
   (Telegram's through the OAuth Bridge).
   For X and GitHub, the ceremony code makes the token and identity
   requests itself, through a [notary](/docs/protocol/notary/) that signs
   what it saw ([platform ceremonies §4](/specs/platform-ceremonies/#4-browser-tlsnotary-launch-transport)).
5. **Prove in the browser.** The ceremony code proves the account's id and
   handle from that evidence and outputs only their hashes, the nodes the
   registry binds ([Google's proof statement](/specs/platform-ceremonies/#33-proof-statement),
   [X](/specs/platform-ceremonies/#5-x-ceremony),
   [GitHub](/specs/platform-ceremonies/#6-github-ceremony),
   [Telegram](/specs/platform-ceremonies/#6a-telegram-ceremony)).
6. **Verify on chain.** The registry hands the proof to the Proof Verifier,
   which selects the Platform Verifier for its platform and version. That
   verifier recomputes the digest from the bind call's own arguments and
   checks the evidence carries it
   ([§5.1](/specs/ceremony-common/#51-verification-path); for Google and
   Telegram [`OidcPlatformVerifierBase.sol:171-187`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L171-L187),
   for X and GitHub [`TlsNotaryVerifierBase.sol:189`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L189)).

## What it protects

- **One proof, one transaction.** The evidence discharges only for the
  transaction data its digest commits; changing the address or the
  operation yields a digest no evidence carries
  ([SP-BIND-01](/specs/ceremony-common/#4-security-properties)).
- **One use at each registry.** The registry records each digest it accepts
  and refuses it the second time
  ([SP-REPLAY-01](/specs/ceremony-common/#4-security-properties)).
- **Old evidence expires.** Each profile's time limits are constants of
  its Platform Verifier, and a caller cannot supply its own
  ([SP-FRESH-01](/specs/ceremony-common/#4-security-properties),
  [§10](/specs/ceremony-common/#10-evidence-time)).
- **The code went to this ceremony.** An attested token exchange redeems
  the authorization code this ceremony produced and no other
  ([SP-EXCHANGE-01](/specs/ceremony-common/#4-security-properties)).
- **The response goes only to the client's redirect origin.** The platform
  delivers the sign-in response only to the client's registered redirect
  origin. This does not show the app owns the client: a shared or wildcard
  deployment admits other apps
  ([SP-DELIVERY-01](/specs/ceremony-common/#4-security-properties)).
- **Only hashes of the account on chain.** The chain gets the id and handle
  only as hashes; the
  handle is written out only from a call that discloses it. A hash is not a
  secret: anyone can hash a guessed handle or id and compare
  ([SP-PRIV-01](/specs/ceremony-common/#4-security-properties)). The app
  receives the id and handle in the ceremony result and can keep or pass
  them on.
- **A page outside the allowlist cannot join.** Knowing the connection id
  grants such a page no access to the popup's messages or controls
  ([SP-POPUP-01 to SP-POPUP-06](/specs/popup-transport/#4-security-properties)).

Except where noted, these hold against a malicious app, as long as the
ceremony code runs unmodified. The app chooses the OAuth Bridge, and the
Bridge chooses the CCDP Distribution that serves that code, so they also
rest on that Distribution serving the canonical code
([ASM-CCDP-01](/specs/ccdp/#conventions-and-boundary)). The
popup's protections hold against pages outside the allowlist; the app is on
it.

## What it assumes

- **The platforms behave as OAuth says.** A response goes only to a
  registered redirect, a code is bound to its account and used once, and a
  token request with the wrong PKCE verifier is refused (ASM-PROV-01 to
  ASM-PROV-03, [§3](/specs/ceremony-common/#3-assumptions)).
- **Google and Telegram sign honestly.** Each signs its ID token with a key
  it publishes and copies the requested `nonce` verbatim (ASM-PROV-05), and the chain's key list holds that platform's own keys,
  learned from notarized readings
  ([platform ceremonies §3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle)).
- **The notary signs only what it saw**, with a true time (ASM-NOTARY-01).
- **The ceremony code runs unmodified**, and the browser keeps
  same-origin rules (ASM-BROWSER-01). The code comes from the
  [CCDP Distribution](/specs/ccdp/#conventions-and-boundary) the Bridge
  names in its configuration.
- **The browser stamps each window message with its sender's origin and
  window**, and page script cannot forge them; the MessagePort messages
  that follow carry no new stamp and rely on the channel those first
  messages set up
  ([ASM-POPUP-01](/specs/popup-transport/#3-assumptions)).
- **The verifier enforces the full proof statement**, and the chain
  authenticates the sender and keeps time (ASM-PROOF-01, ASM-CHAIN-01).

[How libID protects a binding](/docs/protocol/protections/) says what each
party could do if one of these fails.

## Further reading

- [Ceremony common rules](/specs/ceremony-common/): the digest, PKCE, client
  binding, notarized transcripts and evidence time.
- [Popup transport](/specs/popup-transport/): the connection between the app
  and the popup.
- [Platform ceremonies](/specs/platform-ceremonies/): each platform's
  requests, fields and proof statement.
