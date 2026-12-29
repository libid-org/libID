---
title: How libID protects a binding
description: Each party libID relies on, what it is trusted for, and the mechanism that bounds it, with the specification section and the contract line that enforce each protection.
---

A binding ties an account on Google, Telegram, X or GitHub to one address,
in one chain's registry. Several parties take part in making it. This page
lists each one, what the protocol trusts it for, what it could do if it
misbehaved, and the mechanism that bounds it. Every protection links to the
[specification](/specs/) section that requires it and the contract line that
enforces it. Contract links show the [`libid-contracts`
v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0) release.
Some networks run earlier builds of a few contracts;
[Deployed versions](/docs/reference/addresses/#deployed-versions) says which,
and what differs.

## In short

- **Checked on chain for every binding:** the proof names the sending
  wallet, is spent once at each registry, is newer than the binding it replaces,
  and carries evidence from the platform or a trusted notary within its
  time limit.
- **Trusted, not checked:** each platform for its own accounts; the notary
  for X and GitHub sign-ins and for Google's and Telegram's keys; and the
  contract owners.
- **One owner key reaches every binding.** The owners choose the verifiers,
  and the registry writes whatever a verifier accepts, as long as its time
  is later than the stored one, with no cap at the block time. A misbehaving
  verifier can therefore move any binding, and a far-future time leaves it
  impossible to replace. An upgrade can change stored bindings directly. The
  only limit is that every such change is a public transaction; the
  contracts add no waiting period. See
  [The owner key](/docs/security/whom-you-trust/#the-owner-key).

## The trust boundaries

![Your browser prepares the proof and decides nothing. 1: your app starts the ceremony, with settings and a page from the OAuth Bridge and the Distribution, trusted. 2: you sign in, and the ceremony makes the proof with the platforms and the notary, all trusted. 3: your wallet sends the proof. The chain, public, decides. 4: the verifiers, trusted, check proof, evidence and time by the keys. 5: the registry writes the binding. The keys are the notary's and the platforms' key lists; the keeper, or anyone, brings fresh key readings. The owners, trusted, choose verifiers, keys and lists, and can upgrade it all.](../diagrams/who-decides.svg)
![Your browser prepares the proof and decides nothing. 1: your app starts the ceremony, with settings and a page from the OAuth Bridge and the Distribution, trusted. 2: you sign in, and the ceremony makes the proof with the platforms and the notary, all trusted. 3: your wallet sends the proof. The chain, public, decides. 4: the verifiers, trusted, check proof, evidence and time by the keys. 5: the registry writes the binding. The keys are the notary's and the platforms' key lists; the keeper, or anyone, brings fresh key readings. The owners, trusted, choose verifiers, keys and lists, and can upgrade it all.](../diagrams/who-decides.dark.svg)

Everything in the Browser box prepares a proof but decides nothing on chain.
The Chain box decides: the registry accepts a binding only after the Platform
Verifier has checked the proof, its evidence and its time.

## At a glance

| Party | Trusted for | If it misbehaves | Bounded by |
| --- | --- | --- | --- |
| The user | choosing the account and approving the binding | nothing beyond their own account | the proof names their address, and only that address can send it |
| The app | starting the ceremony for the user's own address and building the bind call | can start it for another address and so link the account there; refuse to work, disclose a handle the user wanted kept private, or set the service fee and its receiver | the platform's evidence fixes the account; once the user signs in, the digest fixes the address and the operation; the contract fixes the time limits; only the user's choice of app checks the address it starts with, and only their review of the call the fee |
| The CCDP Distribution, which the Bridge names | serving the ceremony code the popup runs | false code handles the sign-in in the browser, so it can link the account to another address | no proof without the user's sign-in; no part in what the chain accepts |
| The platform | saying who owns an account | can bind any account on that platform | the pinned circuit, which derives nodes under that platform's tag |
| The notary | signing only sessions it observed, with a true time | can bind any X or GitHub account, and, through a false key reading, any Google or Telegram account | removal of its key from the Notary Service; keys it admitted lapse within 30 days |
| Google's and Telegram's keys | signing true ID tokens | a stolen key can bind any account of that issuer | key lists filled only by notarized readings, each lapsing at most 30 days after one |
| The verifiers | checking proofs correctly | any of them can write or move any binding, and a far-future time leaves it irreplaceable | a pinned circuit and fixed parameters in the code the owners select |
| The contract owners | selecting verifiers, notary keys and key lists, and upgrading the contracts | can change every rule; through a verifier they select or an upgrade, move any stored binding; through a notary key, Notary Service or key list they select, install signing keys | no operation that writes a binding directly; every change is a public transaction |
| The OAuth Bridge | serving public configuration and the callback | can stop the ceremony; name a Distribution that serves false code; leak Telegram's client secret; see Telegram identities and, through the callback page, Google's; offer substitute Telegram keys | no part in what the chain accepts; substituted keys fail on chain |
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
- **A proof is spent once at each registry.** The registry records the
  proof's Authorization Digest before writing the binding, and refuses a
  digest it has seen. The digest names no chain or registry, so at another
  registry the same proof binds the same holder only
  ([REQ-COMMON-03, REQ-COMMON-03A](/specs/ceremony-common/#5-authorization-digest),
  [`IdentityRegistry.sol:291-294`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L291-L294)).
- **An older proof never replaces a newer one.** Each binding keeps its
  evidence time less an allowance: the signed token time for Google and
  Telegram, the notary's token-attestation time for X and GitHub
  ([§2.2](/specs/platform-ceremonies/#22-metadata-ordering-and-validity-ceilings)).
  A write must be later than the binding it replaces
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
  The app names that address, so a dishonest app can start the ceremony for
  its own: the user should sign in only from an app they trust.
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
- **The fee is the user's to check.** The app names the bind call's service
  fee and its receiver. No proof bounds them; the user's review of the call
  is the only check
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)).

The ceremony code the app loads comes from a CCDP Distribution. It is trusted
to serve correct code and proving assets: false code would handle the sign-in,
and could link the account to another address. It cannot make a proof without
the user's sign-in, and holds no authority over what the chain accepts
([ASM-CCDP-01](/specs/ccdp/#conventions-and-boundary)).

## The platform

Google, Telegram, X and GitHub say who owns an account. Through the pinned
circuit, each one's word reaches only bindings on its own platform.

- **Nodes are derived under the platform's tag.** The circuit computes the
  id and handle nodes with its platform's tags, so honest evidence from one
  platform yields only that platform's nodes. Nothing else on chain ties a
  node to a platform: the registry keys a binding by its nodes alone, and
  the Proof Verifier checks only that a verifier names the platform it is
  registered under. A Platform Verifier with replaced code could write
  another platform's node
  ([§5.1 Verification path](/specs/ceremony-common/#51-verification-path),
  [`CeremonyProofVerifier.sol:152-153`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L152-L153),
  [`IdentityRegistry.sol:380-386`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L380-L386)).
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
([ASM-NOTARY-01](/specs/ceremony-common/#3-assumptions)). See
[The notary's key](/docs/security/whom-you-trust/#the-notarys-key).

- **Only trusted notary keys count.** The Notary Service accepts an
  attestation only under a key it holds as trusted
  ([`NotaryService.sol:128`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L128)),
  and the Platform Verifier checks the attestation names the platform's
  own host
  ([`PlatformVerifierBase.sol:194`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L194)).
- **Attestations expire.** An X or GitHub token attestation is accepted
  for one hour after the notary's time and no more than five minutes ahead
  of the block; the identity attestation's own time is not checked
  ([§2.2](/specs/platform-ceremonies/#22-metadata-ordering-and-validity-ceilings),
  [Protocol parameters](/specs/#protocol-parameters),
  [`PlatformVerifierBase.sol:207-211`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L207-L211)).
  This stops replay of an honest attestation, not a compromised notary,
  which signs with the current time.
- **A compromised key works until it is removed.** It mints fresh X and
  GitHub evidence until the Notary Service drops it, and can admit a forged
  Google or Telegram key that stays trusted up to 30 days
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)).
- **A retired key stops new attestations.** Removing a notary key ends
  every later acceptance of an attestation it signed
  ([`NotaryService.sol:180`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L180)). Google
  and Telegram keys its readings already admitted lapse on their own clock,
  at most 30 days, unless the key list is replaced
  ([Security Considerations](/specs/#security-considerations)).
- **The notary does not receive the access token.** In the launch Proxy mode,
  session traffic passes through the notary encrypted, under keys only the
  browser holds. The browser reveals to it the token request, after its code
  is used, and of the token only a commitment. The published proof keeps the
  token, the id and the handle hidden behind commitments too
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)).
  A notary that breaks the protocol
  [could learn more](/docs/security/whom-you-trust/#what-you-rely-on).

## Google's and Telegram's signing keys

An ID token verifies only under a key the chain lists as the issuer's own.

- **Keys enter only by notarized reading.** Each issuer has a key list
  (`GoogleJwtRoots`, `TelegramJwtRoots`) that learns keys only from a
  notarized reading of the issuer's published key set, submitted through
  `rotate`
  ([REQ-PLAT-73](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:341-369`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L341-L369)).
- **The owners choose which readings count.** A notary key they add
  ([`NotaryService.sol:180`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L180)),
  a Notary Service they point the list at
  ([`JwtRootsBase.sol:317`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L317)),
  or a key list they select for a verifier
  ([`OidcPlatformVerifierBase.sol:125`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L125))
  can install any key, with no upgrade.
- **Trust lapses by time alone.** A key stays trusted at most 30 days after
  the latest reading that lists it, and less once newer readings replace it;
  a proof under a key the list does not trust at that block is refused
  ([REQ-PLAT-23](/specs/platform-ceremonies/#33-proof-statement),
  [`JwtRootsBase.sol:380-385`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L380-L385),
  [`:800-801`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L800-L801),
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
keys, each verifier's key list, the Notary Service each key list trusts, and
can upgrade the contracts.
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
  the key list each Google or Telegram verifier reads
  ([`OidcPlatformVerifierBase.sol:125`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L125)),
  and the Notary Service a key list reads
  ([`JwtRootsBase.sol:317`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L317)). Each
  contract is upgradeable by its owner
  ([`IdentityRegistry.sol:594`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L594)).
- **No direct write to a binding.** The registry has no owner operation
  that writes or moves a binding; a binding comes only from a proof the
  selected verifiers accept, sent by its holder
  ([`IdentityRegistry.sol:385-386`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L385-L386)).
- **The verifiers they select decide every write.** A verifier returns the
  nodes, the holder and the time a bind writes, and the registry requires
  only that the time be later than the stored one, with no cap at the block
  time
  ([`IdentityRegistry.sol:382-383`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L382-L383),
  [`:489-490`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L489-L490)). A
  misbehaving replacement can move any stored binding, and a time far in
  the future leaves it impossible to replace. An honest replacement acts only
  on later proofs
  ([System model](/specs/#system-model-and-specification-ownership)). An
  upgrade changes the contract's code and can reach stored bindings
  directly. Every replacement and upgrade is a public transaction.
- **The owner key cannot be dropped.** Each contract refuses to renounce
  its owner, so the owner can always be moved to another key, and some key
  always holds every power listed here
  ([`IdentityRegistry.sol:596`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L596)).

## The OAuth Bridge

The Bridge holds the OAuth app registrations, serves the public ceremony
configuration, and delivers the callback page.

- **No say in what the chain accepts.** The Bridge is trusted for correct
  configuration and delivery only; it receives no notary address and opens
  no notary connection
  ([Security Considerations](/specs/oauth-bridge/#security-considerations)).
- **It sees identities.** For Telegram the Bridge holds a confidential
  client secret and sees the identity in the token response; a compromised
  Bridge can leak either. It also serves the callback page, which Google's
  ID token reaches in the URL fragment
  ([Security Considerations](/specs/oauth-bridge/#security-considerations),
  [platform ceremonies §9](/specs/platform-ceremonies/#9-security-considerations)).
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
- **Without readings, Google and Telegram binds stop.** If no reading lands
  for 30 days, the key list trusts no key, and every Google and Telegram
  bind is refused until one does
  ([Keeper](/docs/protocol/keeper/),
  [`JwtRootsBase.sol:380-385`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L380-L385)).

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
