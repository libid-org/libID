---
title: How libID protects a binding
description: Each party libID relies on, what it is trusted for, and the mechanism that bounds it, with the specification section and the contract line that enforce each protection.
---

A binding ties an account on Google, Telegram, X or GitHub to one address,
in one chain's registry. Several parties take part in making it. This page
lists each one, what the protocol trusts it for, what it could do if it
misbehaved, and the mechanism that bounds it. Every protection links to the
[specification](/specs/) section that requires it and the contract line that
enforces it. Contract links show the
[`libid-contracts` v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0)
release.

## The trust boundaries

```mermaid
flowchart LR
  subgraph Browser
    User --> App
    App --> Runtime[Ceremony runtime<br/>from the Distribution]
    Bridge[OAuth Bridge<br/>public configuration] --> Runtime
  end
  subgraph Platforms
    OIDC[Google, Telegram<br/>signed ID tokens]
    TLS[X, GitHub<br/>sessions]
  end
  Notary[Notary]
  Keeper[Keeper]
  subgraph Chain
    Registry[IdentityRegistry] --> ProofVerifier[Proof Verifier]
    ProofVerifier --> PlatformVerifier[Platform Verifier]
    PlatformVerifier --> NotaryService[Notary Service]
    PlatformVerifier --> KeyList[Google and Telegram<br/>key lists]
  end
  Owners[Contract owners] -. select verifiers, keys and lists .-> Chain
  Runtime --> OIDC
  Runtime --> TLS
  TLS -. observed by .-> Notary
  Keeper -->|notarized key readings| KeyList
  Notary -. signs readings for .-> Keeper
  App -->|proof, sent by the holder| Registry
```

Everything in the browser box prepares a proof but decides nothing on chain.
The chain box decides: the registry accepts a binding only after the Platform
Verifier has checked the proof, its evidence and its time.

## At a glance

| Party | Trusted for | If it misbehaves | Bounded by |
| --- | --- | --- | --- |
| The user | choosing the account and approving the binding | nothing beyond their own account | the proof names their address, and only that address can send it |
| The app | running the ceremony and building the bind call | can refuse to work, or disclose a handle the user wanted kept private | the platform's evidence fixes the account, the digest fixes the address and the operation, the contract fixes the time limits |
| The platform | saying who owns an account | can bind any account on that platform | the Platform Verifier registered for that platform alone |
| The notary | signing only sessions it observed, with a true time | can bind any X or GitHub account, and, through a false key reading, any Google or Telegram account | the keys the Notary Service trusts, and the one-hour proof lifetime |
| Google's and Telegram's keys | signing true ID tokens | a stolen key can bind any account of that issuer | key lists filled only by notarized readings, each lapsing at most 30 days after one |
| The verifiers | checking proofs correctly | the Proof Verifier can accept false bindings for every platform, a Platform Verifier for its own | one verifier per platform and version, with fixed parameters and a pinned circuit |
| The contract owners | selecting verifiers, notary keys and key lists, and upgrading the contracts | can change every rule and, by an upgrade, any binding already stored | no direct write to a binding; every change is a public transaction |
| The OAuth Bridge | serving public configuration and the callback | can stop the ceremony; for Telegram, can see the identity it relays | no part in what the chain accepts |
| The keeper | submitting fresh key readings | can stop submitting; anyone else can submit instead | every reading checked against the notary's signature and the issuer's host |
| The chain | naming the transaction's sender and the time | the usual risks of the chain | its own consensus |

## The user

The user picks the account and approves the binding. The proof they produce
can bind one address only, and only when that address sends it.

- **The proof names its holder.** The bind call carries the address the
  proof was made for, and the registry refuses any sender but that address
  ([REQ-COMMON-04](/specs/ceremony-common/#5-authorization-digest),
  [`IdentityRegistry.sol:302`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L302)).
  A copied proof binds nothing to another address.
- **A proof is spent once on each chain.** The registry records the
  proof's Authorization Digest before writing the binding, and refuses a
  digest it has seen. The digest names no chain, so on another chain the
  same proof binds the same holder only
  ([REQ-COMMON-03, REQ-COMMON-03A](/specs/ceremony-common/#5-authorization-digest),
  [`IdentityRegistry.sol:291-294`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L291-L294)).
- **An older proof never replaces a newer one.** Each binding keeps the
  time the platform stated it, and a write must be later than the binding it
  replaces
  ([`IdentityRegistry.sol:382-383`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L382-L383)).

## The app

The app runs the [ceremony](/specs/ccdp/), receives the handle, and builds
the bind call. It decides when work starts and what the user sees.

- **The account comes from the platform.** The account fields are the ones
  in the platform's signed token or notarized session; the app supplies none
  of them ([Enforceable guarantees](/specs/#enforceable-guarantees-and-accepted-boundaries)).
- **The address and the operation are fixed by the digest.** The
  Authorization Digest commits to the operation and the address before the
  user signs in, and the Platform Verifier rebuilds it from the bind call.
  On Google and Telegram the proof must carry that digest as the signed
  `nonce`
  ([REQ-COMMON-02A](/specs/ceremony-common/#5-authorization-digest),
  [`OidcPlatformVerifierBase.sol:171-187`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L171-L187));
  on X and GitHub the revealed PKCE `code_verifier` must match it
  ([REQ-COMMON-15A](/specs/ceremony-common/#7-pkce-construction),
  [`TlsNotaryVerifierBase.sol:189`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L189)).
- **The time limits belong to the contract.** Each profile's proof lifetime
  and allowances are constants of its Platform Verifier, with no setter
  ([REQ-PARAM-01](/specs/#protocol-parameters),
  [`PlatformVerifierBase.sol:132-148`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L132-L148)).
- **The handle is disclosed only as proved.** The app passes the handle to
  the bind call only when the user asks
  ([REQ-PLAT-03A](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names)),
  and the registry accepts a disclosed handle only when it hashes to the
  node the proof bound
  ([`IdentityRegistry.sol:320`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L320)).

The ceremony code the app loads comes from a CCDP Distribution. It is trusted
to serve correct code and proving assets, and holds no authority over what
the chain accepts ([ASM-CCDP-01](/specs/ccdp/#conventions-and-boundary)).

## The platform

Google, Telegram, X and GitHub say who owns an account. Each one's word
reaches only bindings on its own platform.

- **One verifier per platform.** The Proof Verifier dispatches a proof to
  the verifier registered for its platform and version, and refuses a
  verifier registered under another platform
  ([§5.1 Verification path](/specs/ceremony-common/#51-verification-path),
  [`CeremonyProofVerifier.sol:153`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L153),
  [`:169`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L169)).
- **Google and Telegram tokens are checked against signed time.** A Google
  token is refused at its signed `exp`
  ([REQ-PLAT-22](/specs/platform-ceremonies/#33-proof-statement),
  [`GooglePlatformVerifier.sol:58`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/GooglePlatformVerifier.sol#L58)),
  and a Telegram token one hour after its signed `iat`
  ([Protocol parameters](/specs/#protocol-parameters),
  [`PlatformVerifierBase.sol:202-211`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L202-L211)).

## The notary

For X and GitHub, a notary observes the user's sessions with the platform
and signs what it saw. For Google and Telegram, it signs readings of the
platform's published signing keys. It is trusted to sign only what it
observed, with a true time
([ASM-NOTARY-01](/specs/ceremony-common/#3-assumptions)).

- **Only trusted notary keys count.** The Notary Service accepts an
  attestation only under a key it holds as trusted
  ([`NotaryService.sol:128`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L128)),
  and the Platform Verifier checks the attestation names the platform's
  own host
  ([`PlatformVerifierBase.sol:195`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L195)).
- **Attestations expire.** An X or GitHub attestation is accepted for one
  hour after the notary's time and no more than five minutes ahead of the
  block
  ([Protocol parameters](/specs/#protocol-parameters),
  [`PlatformVerifierBase.sol:208-211`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L208-L211)).
- **A retired key stops new attestations.** Removing a notary key ends
  every later acceptance of an attestation it signed
  ([`NotaryService.sol:180`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L180)). Google
  and Telegram keys its readings already admitted lapse on their own clock,
  at most 30 days, unless the key list is replaced
  ([Security Considerations](/specs/#security-considerations)).

## Google's and Telegram's signing keys

An ID token verifies only under a key the chain lists as the issuer's own.

- **Keys enter only by notarized reading.** Each issuer has a key list
  (`GoogleJwtRoots`, `TelegramJwtRoots`) that learns keys only from a
  notarized reading of the issuer's published key set; short of an upgrade,
  no owner operation adds, removes or re-dates a key
  ([REQ-PLAT-73](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:341-353`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L341-L353)).
- **Trust lapses by time alone.** A key stays trusted at most 30 days after
  the latest reading that lists it, and less once newer readings replace it;
  a proof under a key the list does not trust at that block is refused
  ([REQ-PLAT-23](/specs/platform-ceremonies/#33-proof-statement),
  [`JwtRootsBase.sol:154`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L154),
  [`OidcPlatformVerifierBase.sol:156`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L156)).

## The verifiers

The Proof Verifier routes each proof to a Platform Verifier, which checks
the zero-knowledge proof, the evidence and the time.

- **The circuit is pinned.** A Platform Verifier checks proofs only with
  the circuit verifier whose code hash it was built for
  ([REQ-COMMON-45](/specs/ceremony-common/#51-verification-path),
  [`PlatformVerifierBase.sol:244-245`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L244-L245)).
- **Parameters cannot be widened by a caller.** The proof lifetime and
  allowances are the profile's constants, with no setter; a different value
  takes a new ceremony version and a new verifier
  ([REQ-PARAM-01](/specs/#protocol-parameters),
  [`PlatformVerifierBase.sol:132-148`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L132-L148)).
- **The Consumer keeps replay protection.** The registry, not the verifier,
  records each digest, so a verifier call made by anyone else cannot use up
  the user's proof
  ([REQ-COMMON-03A](/specs/ceremony-common/#5-authorization-digest),
  [`IdentityRegistry.sol:291-294`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L291-L294)).

## The contract owners

The owners select the Proof Verifier and each Platform Verifier, the notary
keys, the Notary Service each key list trusts, and can upgrade the contracts.
They are trusted for that authority's lifecycle, and the specification names
them a trust root: they can change every accepted root and verifier
([System model](/specs/#system-model-and-specification-ownership)).

- **What they select.** The registry's Proof Verifier
  ([`IdentityRegistry.sol:370`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L370)),
  the Platform Verifier for each platform and version
  ([`CeremonyProofVerifier.sol:148`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L148)),
  each verifier's Notary Service and circuit verifier
  ([`PlatformVerifierBase.sol:105`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L105)),
  the trusted notary keys
  ([`NotaryService.sol:180`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L180)), and
  the Notary Service a key list reads
  ([`JwtRootsBase.sol:317`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L317)). Each
  contract is upgradeable by its owner
  ([`IdentityRegistry.sol:594`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L594)).
- **No direct write to a binding.** The registry has no owner operation
  that writes or moves a binding; a binding comes only from a verified
  proof, sent by its holder
  ([`IdentityRegistry.sol:385-386`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L385-L386)).
- **Replacements act on later proofs.** Replacing a verifier, a notary key
  or a key list stops later acceptance under the old one and does not undo
  bindings already written
  ([System model](/specs/#system-model-and-specification-ownership)). An
  upgrade is different: it changes the contract's code, and so can reach the
  bindings it stores. Every replacement and upgrade is a public transaction.
- **Ownership cannot be dropped.** Each contract refuses to renounce its
  owner, so a key can always be rotated
  ([`IdentityRegistry.sol:596`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L596)).

## The OAuth Bridge

The Bridge holds the OAuth app registrations, serves the public ceremony
configuration, and delivers the callback page.

- **No say in what the chain accepts.** The Bridge is trusted for correct
  configuration and delivery only; it receives no notary address and opens
  no notary connection
  ([Security Considerations](/specs/oauth-bridge/#security-considerations)).
- **Telegram keys are checked on chain.** For Telegram the Bridge relays
  the token exchange and the issuer's keys; a token under any key
  `TelegramJwtRoots` does not trust fails at the Platform Verifier
  ([Security Considerations](/specs/oauth-bridge/#security-considerations),
  [`OidcPlatformVerifierBase.sol:156`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L156)).

## The keeper

The [keeper](https://github.com/libid-org/keeper) obtains notarized readings
of Google's and Telegram's key sets and submits them to the key lists. Anyone
can run one: `rotate` is open to every caller.

- **A reading must be the issuer's.** The key list accepts a reading only
  when the notary authenticated the issuer's own host
  ([§3.4 Signing-key lifecycle](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:357`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L357)).
- **A reading must be fresh.** A stale reading is refused
  ([`JwtRootsBase.sol:361`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L361)).

## The chain

The chain names the sender of each transaction and supplies the time every
expiry is measured against. The registry takes the sender as the holder
([`IdentityRegistry.sol:302`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L302)),
and the verifiers compare every proof's time with the block's
([`PlatformVerifierBase.sol:202-211`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L202-L211)).

## Further reading

The specification states the assumptions each party is trusted under and the
boundaries the protocol accepts, in
[Enforceable guarantees](/specs/#enforceable-guarantees-and-accepted-boundaries).
