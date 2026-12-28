---
title: The circuits for Google and Telegram
description: What the oidc-google and oidc-telegram circuits prove about an ID token, the public inputs they expose, what they leave to the chain, and how the chain pins the circuit, with the specification section and the code line behind each.
---

A Google or Telegram binding carries a zero-knowledge proof that the user
holds an ID token the issuer signed, and that the token names the account
and the address of this binding. The proof carries none of the token.
The proof exposes only what the chain needs: the Authorization Digest, a
hash of the client, two account nodes, a time and the signing key.

This page covers the circuits. The token, the key list and the chain's other
checks are on [Google and Telegram sign-in](/docs/protocol/google-and-telegram/).
Circuit links show the
[`libid-circuits` v0.9.0](https://github.com/libid-org/libid-circuits/tree/v0.9.0)
release, contract links the
[`libid-contracts` v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0)
release that pins it.

## Where the proof is made and checked

![1: in your browser, two things go in: your sign-in token, with your id and your handle, and the platform's keys, published for all. 2: it proves that the token is signed with this key. Out come the digest, a hash of the app's client id, two hashes for id and handle, a time and the key; none of them is your id or your handle. 3: your wallet sends the proof with bind. 4: on chain, the platform verifier builds these values again and asks: is the key on the list, and is it still in time? 5: the circuit verifier, made from this very circuit, its code hash checked each time, asks: does the proof fit them? Both verifiers are trusted, and so are their owners.](../diagrams/proof.svg)
![1: in your browser, two things go in: your sign-in token, with your id and your handle, and the platform's keys, published for all. 2: it proves that the token is signed with this key. Out come the digest, a hash of the app's client id, two hashes for id and handle, a time and the key; none of them is your id or your handle. 3: your wallet sends the proof with bind. 4: on chain, the platform verifier builds these values again and asks: is the key on the list, and is it still in time? 5: the circuit verifier, made from this very circuit, its code hash checked each time, asks: does the proof fit them? Both verifiers are trusted, and so are their owners.](../diagrams/proof.dark.svg)

The browser proves; the chain verifies. The prover runs the
[Noir](https://noir-lang.org/) circuit with Barretenberg in a dedicated
worker, using the circuit's released verification key
([proving](https://github.com/libid-org/libID/blob/main/ts/packages/ceremony/docs/proving.md)).
The token, the account id and the email or username are private inputs: none
enters the proof or its public inputs. For Telegram the OAuth Bridge sees the
token as it swaps the code, and the Application receives the id and handle in
the ceremony result
([REQ-BRIDGE-07](/specs/oauth-bridge/#telegram-profile),
[ceremony security properties](/specs/ceremony-common/#4-security-properties)).

## The two circuits

| | `oidc-google` | `oidc-telegram` |
| --- | --- | --- |
| Source | [`main.nr`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr) | [`main.nr`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr) |
| Signature | RS256, RSA-2048 | RS256, RSA-2048 |
| Signing input | ≤ 1280 bytes, payload ≤ 768 | ≤ 2688 bytes |
| Issuer | `https://accounts.google.com` | `https://oauth.telegram.org` |
| Account id | `sub`, ≤ 31 bytes | `id`, ≤ 20 digits |
| Handle | verified `email`, ≤ 62 bytes | `preferred_username`, ≤ 32 bytes |
| Audience | `aud`, ≤ 128 bytes | bot id, ≤ 20 bytes |
| Time | `exp` | `iat` |

Both expose the same public inputs: the Authorization Digest, a hash of the
client, the id and handle nodes, the signed time and the signing key
([REQ-PLAT-16B](/specs/platform-ceremonies/#33-proof-statement),
[`OidcPlatformVerifierBase.sol:52-81`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L52-L81)).

<details>
<summary>The 57 field elements, in order</summary>

| Inputs | Value | Taken from |
| --- | --- | --- |
| 0–31 | Authorization Digest, one byte each | the signed `nonce` |
| 32–33 | SHA-256 of the client identifier | the signed `aud` |
| 34–35 | id node | the signed account id, hashed under the platform's id tag |
| 36–37 | handle node | the signed handle, folded and hashed under the platform's handle tag |
| 38 | time | Google's signed `exp`, Telegram's signed `iat` |
| 39–56 | RSA modulus, 18 limbs | the key that verified the signature |

</details>

Each 32-byte hash is split into two 16-byte halves. No public input carries
the account id, the email or the username
([REQ-PLAT-16C](/specs/platform-ceremonies/#33-proof-statement)).

## What a proof shows

Each statement below holds for every proof the Honk verifier accepts.

- **The exposed RSA key signed these bytes.** The circuit hashes the token's
  signing input with SHA-256 and checks the RSA signature under the modulus it
  exposes. That the key is the issuer's is the chain's check, below
  ([REQ-PLAT-16](/specs/platform-ceremonies/#33-proof-statement);
  Google [`main.nr:109-115`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L109-L115),
  Telegram [`main.nr:157-161`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L157-L161)).
  The profile fixes the algorithm, so the circuit never reads the token's
  `alg` header and no algorithm confusion is possible.
- **Every claim comes from the signed payload.** The circuit reads claims
  from the payload it re-encodes to the signed base64url, not from a separate
  copy
  (Google [`main.nr:117-129`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L117-L129),
  Telegram [`main.nr:60-87`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L60-L87)).
  Telegram's payload is too long to re-encode whole, so its circuit binds a
  window around each claim to the signed characters instead.
  Each claim must match its full `"name":` prefix and end at a `,` or `}`,
  inside the signed length, so a claim-shaped string inside another value
  does not match
  ([REQ-COMMON-19, REQ-COMMON-19B](/specs/ceremony-common/#9-notarized-transcripts-and-attestation-verification),
  Google [`main.nr:55-63`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L55-L63),
  [`:262-283`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L262-L283),
  Telegram [`main.nr:100-106`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L100-L106)).
- **The issuer is Google or Telegram.** The `iss` claim equals the
  issuer's URL exactly
  ([REQ-PLAT-17](/specs/platform-ceremonies/#33-proof-statement),
  [REQ-PLAT-77](/specs/platform-ceremonies/#6a2-token-rules);
  Google [`main.nr:229-242`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L229-L242),
  Telegram [`main.nr:169-170`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L169-L170)).
- **The token was issued for this binding.** The signed `nonce` is exactly
  the base64url encoding of the public Authorization Digest, 43 characters
  with no room for extra bytes
  ([REQ-PLAT-18](/specs/platform-ceremonies/#33-proof-statement);
  Google [`main.nr:150-171`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L150-L171),
  Telegram [`main.nr:209-212`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L209-L212)).
- **The client is the signed audience.** The public client hash is the
  SHA-256 of the signed `aud`
  ([REQ-PLAT-19](/specs/platform-ceremonies/#33-proof-statement);
  Google [`main.nr:244-260`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L244-L260),
  Telegram [`main.nr:172-178`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L172-L178)).
- **The nodes name the signed account.** The id node is the SHA-256 of the
  platform's id tag and the signed account id, which must pass the
  platform's id rule; the handle node is the same over the folded email or
  username
  ([REQ-PLAT-05A, REQ-PLAT-05B](/specs/platform-ceremonies/#21-canonical-platform-user-identifiers),
  [REQ-PLAT-16D](/specs/platform-ceremonies/#33-proof-statement);
  Google [`main.nr:173-193`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L173-L193),
  [`:285-289`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L285-L289),
  Telegram [`main.nr:195-207`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L195-L207)).
  A value too long for the circuit fails to prove rather than being cut.
- **Google's email is verified.** The payload holds `"email_verified":true`
  exactly
  ([REQ-PLAT-20](/specs/platform-ceremonies/#33-proof-statement),
  [`main.nr:195-205`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L195-L205)).
- **The time is the signed time.** The public `exp` or `iat` is the signed
  decimal value, with no leading zero and at most 12 digits
  ([REQ-PLAT-21](/specs/platform-ceremonies/#33-proof-statement),
  [REQ-PLAT-77](/specs/platform-ceremonies/#6a2-token-rules);
  Google [`main.nr:207-227`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-google/src/main.nr#L207-L227),
  Telegram [`main.nr:180-193`](https://github.com/libid-org/libid-circuits/blob/v0.9.0/circuits/oidc-telegram/src/main.nr#L180-L193)).

## What the proof leaves to the chain

The circuit decides nothing that changes over time. The Platform Verifier
checks the rest from the public inputs
([REQ-PLAT-16A](/specs/platform-ceremonies/#33-proof-statement)):

- **whether the issuer published the key.** A valid signature under a
  modulus the issuer never published satisfies the circuit, and is refused
  by the key list
  ([REQ-PLAT-23](/specs/platform-ceremonies/#33-proof-statement),
  [`OidcPlatformVerifierBase.sol:153-157`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L153-L157));
- **whether the time is still valid**, against Block Time
  ([REQ-PLAT-22](/specs/platform-ceremonies/#33-proof-statement),
  [REQ-PLAT-78](/specs/platform-ceremonies/#6a2-token-rules));
- **whether the digest is this binding's**, by rebuilding it from the bind
  call
  ([REQ-COMMON-02](/specs/ceremony-common/#5-authorization-digest)).

## How the chain pins the circuit

Each Platform Verifier verifies through a Honk verifier generated from its
circuit, and accepts only the one whose deployed code hash matches the
constant it was built with: `oidc-google` for Google, `oidc-telegram` for
Telegram
([REQ-COMMON-45](/specs/ceremony-common/#51-verification-path),
[`CircuitCodehashes.sol:12-15`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/circuits/CircuitCodehashes.sol#L12-L15)).
It checks the code hash when the verifier is set and again on every proof
([`PlatformVerifierBase.sol:169-171`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L169-L171),
[`:241-246`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L241-L246)).
No caller can supply a verifier, a verification key or a result. A different
circuit needs a new Platform Verifier implementation.

The verifier builds the 57 public inputs itself, from the digest it rebuilt,
the hash of the client identifier, the nodes, the time and the modulus it
checked
([`OidcPlatformVerifierBase.sol:185-188`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L185-L188)).
A proof verifies only against those values.
