---
title: How Google and Telegram sign-in is proved
description: The signed ID token, the issuer's key list, the GoogleJwtRoots and TelegramJwtRoots contracts that hold it on chain, and the checks a Platform Verifier makes, with the specification section and the contract line behind each.
---

Google and Telegram sign the identity themselves. Each issues an OpenID
Connect ID token: a JSON document naming the account, signed with an RSA key
the issuer publishes. libID proves that token in zero knowledge in the
browser, and the chain checks two things the proof cannot: that the signing
key is one the issuer published, and that the token is still in time. No
notary observes the sign-in, so a Google or Telegram binding pays no Notary
Fee.

Every statement below links to the [specification](/specs/) section that
requires it and the code that enforces it. Contract links show the
[`libid-contracts` v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0)
release, circuit links the
[`libid-circuits` v0.9.0](https://github.com/libid-org/libid-circuits/tree/v0.9.0)
release it pins. The proof itself has [its own page](/docs/protocol/proofs/),
and what each party is trusted for is on
[How libID protects a binding](/docs/protocol/protections/).

## The flow

![1: you sign in at Google or Telegram, trusted for their accounts, and a signed token comes back to your browser; Telegram's comes through the OAuth Bridge. 2: your browser proves the token; the token stays there. 3: your wallet sends the proof. 4: on chain, the verifier, trusted with its owners, asks: is the proof good, and still in time, and is its key on the list right now? The list gets its keys on a way of its own. a: the notary, trusted, reads the keys Google and Telegram publish, and signs. b: the keeper, or anyone, brings the reading to the key list, GoogleJwtRoots or TelegramJwtRoots.](../diagrams/google-telegram.svg)
![1: you sign in at Google or Telegram, trusted for their accounts, and a signed token comes back to your browser; Telegram's comes through the OAuth Bridge. 2: your browser proves the token; the token stays there. 3: your wallet sends the proof. 4: on chain, the verifier, trusted with its owners, asks: is the proof good, and still in time, and is its key on the list right now? The list gets its keys on a way of its own. a: the notary, trusted, reads the keys Google and Telegram publish, and signs. b: the keeper, or anyone, brings the reading to the key list, GoogleJwtRoots or TelegramJwtRoots.](../diagrams/google-telegram.dark.svg)

The issuers and the Bridge reach only the browser. What the chain accepts
depends on three things: the proof, the time it carries, and the key list.

## At a glance

| | Google | Telegram |
| --- | --- | --- |
| Token | ID token in the redirect | code, swapped by the Bridge |
| Account id | `sub` | `id` |
| Handle | verified `email` | `preferred_username` |
| Address and operation | digest as `nonce` | digest as `nonce` |
| Signed time | `exp` | `iat` |
| Valid until | `exp` | `iat` + 1 hour |
| Key list | `GoogleJwtRoots` | `TelegramJwtRoots` |
| Keys read from | `www.googleapis.com` | `oauth.telegram.org` |
| Circuit | `oidc-google` | `oidc-telegram` |
| Notary Fee | none | none |

## The token

The ceremony asks the issuer for an ID token and nothing else: no access
token, no profile call. The token's signature covers every field the proof
uses, so the browser, the Bridge and the app supply none of them.

- **Google answers in the redirect.** The ceremony requests
  `response_type=id_token` in the fragment, and refuses a code or an access
  token in the answer
  ([REQ-PLAT-11](/specs/platform-ceremonies/#31-authorization-request),
  [REQ-PLAT-15](/specs/platform-ceremonies/#32-browser-token-validation)).
  The fragment reaches no server; the callback page the OAuth Bridge serves
  reads it in the browser, so the Bridge's code can see Google identities
  too ([the OAuth Bridge](/docs/protocol/protections/#the-oauth-bridge)).
- **Telegram answers with a code the Bridge swaps.** Telegram's token
  endpoint needs a client secret, which the
  [OAuth Bridge](/specs/oauth-bridge/#telegram-profile) holds. The Bridge
  forwards the code and returns Telegram's answer unchanged, storing and
  logging none of it
  ([REQ-BRIDGE-07](/specs/oauth-bridge/#telegram-profile)). It
  learns the identity it relays, and can change nothing in it without
  breaking Telegram's signature.
- **The `nonce` is the Authorization Digest.** Before sign-in the ceremony
  fixes the operation, the address and the transaction in one 32-byte
  digest, and sends it as the token's `nonce`, base64url-encoded
  ([REQ-PLAT-10](/specs/platform-ceremonies/#31-authorization-request),
  [§5](/specs/ceremony-common/#5-authorization-digest)). The issuer signs it
  back, the circuit proves it, and the Platform Verifier rebuilds the digest
  from the bind call and feeds it to the proof as a public input
  ([REQ-COMMON-02A](/specs/ceremony-common/#5-authorization-digest),
  [`OidcPlatformVerifierBase.sol:171-173`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L171-L173)).
  A proof made for one address and operation verifies for no other.
- **The client is the signed `aud`.** The proof carries the SHA-256 of the
  token's audience, and the verifier hashes the client identifier from the
  bind call against it and returns it readable to the registry
  ([REQ-PLAT-19A](/specs/platform-ceremonies/#33-proof-statement),
  [`OidcPlatformVerifierBase.sol:175-177`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L175-L177),
  [`:187`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L187)).
  For Telegram the audience is the bot id.
- **The account never reaches the chain.** The account id and the handle
  leave the circuit only as SHA-256 nodes under a per-platform tag
  ([REQ-PLAT-05A](/specs/platform-ceremonies/#21-canonical-platform-user-identifiers),
  [REQ-PLAT-16C](/specs/platform-ceremonies/#33-proof-statement)). The
  handle reaches the registry only when the user discloses it.

### Time

Each token carries one signed time, and the Platform Verifier turns it into
the proof's deadline and the binding's ordering time
([§2.2](/specs/platform-ceremonies/#22-metadata-ordering-and-validity-ceilings)).
All of these are constants of the verifier, with no setter.

- **Google: the token's `exp`.** The verifier refuses a proof once Block
  Time reaches `exp`, and an `exp` more than two hours ahead of Block Time.
  The binding is ordered at `exp` minus two hours, about an hour before the
  token was issued
  ([REQ-PLAT-22](/specs/platform-ceremonies/#33-proof-statement),
  [`GooglePlatformVerifier.sol:57-61`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/GooglePlatformVerifier.sol#L57-L61)).
- **Telegram: the token's `iat`.** Telegram's tokens expire in 30 seconds,
  too soon to prove, so the proof is valid for one hour after `iat` instead,
  and `iat` may run at most five minutes ahead of Block Time. The binding is
  ordered at `iat` minus five minutes
  ([REQ-PLAT-77, REQ-PLAT-78](/specs/platform-ceremonies/#6a2-token-rules),
  [`TelegramPlatformVerifier.sol:53-55`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TelegramPlatformVerifier.sol#L53-L55),
  [`PlatformVerifierBase.sol:202-219`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L202-L219),
  [`CeremonyProfile.sol:160-162`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProfile.sol#L160-L162)).

## The key list

The circuit checks the token's RSA signature under whatever modulus the
prover supplies, and exposes that modulus. It cannot know whether the issuer
published it. That decision belongs to the chain alone: the Platform
Verifier refuses a proof unless the issuer's key list trusts the modulus
right now
([REQ-PLAT-16A, REQ-PLAT-23](/specs/platform-ceremonies/#33-proof-statement),
[REQ-PLAT-81](/specs/platform-ceremonies/#6a3-signing-keys),
[`OidcPlatformVerifierBase.sol:153-157`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L153-L157)).
The proof does not carry a key id, so trust is checked by the modulus alone.

The key list is a contract per issuer: `GoogleJwtRoots` and
`TelegramJwtRoots`, each deployed on every chain that runs libID, Ethereum
included. Both share one implementation,
[`JwtRootsBase.sol`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol),
and differ only in the host they read
([`CeremonyProfile.sol:63-66`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProfile.sol#L63-L66)).

### A reading

Keys enter the list only from a reading: one TLSNotary session in which a
notary watched the issuer's key set cross the wire. Anyone may submit one,
paying the exact Notary Fee; a refused reading pays no fee
([§3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle),
[`JwtRootsBase.sol:341-347`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L341-L347)).
The list refuses a reading unless:

- **the notary signed it**, under the Notary Service the list pins
  ([REQ-PLAT-24](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:352`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L352));
- **the server was the issuer's host**, by the TLS server name the notary
  authenticated
  ([`JwtRootsBase.sol:356-357`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L356-L357));
- **it is fresh**: at most five minutes ahead of Block Time and one hour
  behind it
  ([REQ-PLAT-71](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:359-361`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L359-L361));
- **the request was the key-set request**: the exact request line, CRLF
  line endings, and one `Host` header naming the issuer's host
  ([REQ-PLAT-24](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:450-477`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L450-L477));
- **nothing is hidden**: both directions are revealed whole, so no hidden
  range can hold a second `Host` header or a decoy key
  ([`JwtRootsBase.sol:423-437`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L423-L437));
- **the answer is a plain `200`** with no content encoding and one
  consistent framing
  ([REQ-PLAT-70](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:487-533`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L487-L533));
- **every key is one the circuit can check**: at most eight entries and at
  least one RSA key, each an RSA-2048 modulus with exponent 65537, no escaped
  value, no modulus listed twice
  ([REQ-PLAT-70](/specs/platform-ceremonies/#34-signing-key-lifecycle),
  [`JwtRootsBase.sol:643-644`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L643-L644),
  [`:659`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L659),
  [`:709-712`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L709-L712),
  [`:747`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L747));
- **it is newer** than the reading in force
  ([`JwtRootsBase.sol:792`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L792)).

A reading names no contract and no chain, so the same reading is valid on
every chain that trusts the notary. Freshness and the newer-than rule keep an
old reading from restoring keys the issuer dropped.

### Two generations, lapsing by time

The list keeps the current key set and the set it replaced, nothing else
([REQ-PLAT-72](/specs/platform-ceremonies/#34-signing-key-lifecycle),
[`JwtRootsBase.sol:790-807`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L790-L807)).

![1: a first reading lists the key: it is trusted for 30 days. 2: a newer reading with the same keys: the 30 days start again. 3: a newer reading with other keys replaces it: it is trusted for 2 hours more, never past its own 30 days, and gone at the next change of keys. 4: then it is not trusted, and nobody can bind with it. Google's list runs an older version, where a replaced key keeps its own 30 days, not 2 hours.](../diagrams/key-life.svg)
![1: a first reading lists the key: it is trusted for 30 days. 2: a newer reading with the same keys: the 30 days start again. 3: a newer reading with other keys replaces it: it is trusted for 2 hours more, never past its own 30 days, and gone at the next change of keys. 4: then it is not trusted, and nobody can bind with it. Google's list runs an older version, where a replaced key keeps its own 30 days, not 2 hours.](../diagrams/key-life.dark.svg)

- **A key the current set lists** is trusted until 30 days after the
  notary time of the latest reading of that set. A newer reading of the
  same set restarts the 30 days.
- **A key only the replaced set lists** is trusted until the earlier of
  its own 30 days and two hours after the block that replaced it. The
  two hours cover a token signed just before the issuer rotated, for the rest
  of its life.
- **Any other key** is not trusted
  ([`JwtRootsBase.sol:380-385`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L380-L385)).

`TelegramJwtRoots` runs these v0.27.0 rules. `GoogleJwtRoots` still runs the
code of libID-contracts v0.22.0 (v0.24.1 on Avalanche C-Chain, OP Mainnet,
Monad, Arc and Polygon PoS): a Google key that a new reading replaces stays
trusted up to 30 days after the last reading that listed it, unless Google
rotates its keys again first, where v0.27.0 trusts it until the earlier of its
own 30 days and two hours after the block that replaced it. `NotaryService`,
the GitHub verifier and, on eight networks, the Google verifier run earlier
builds, so their deployed code can differ from the lines linked here. One
difference: the Google verifier on Ethereum, Arbitrum One, Base, BNB Smart
Chain, Eden and the three testnets runs v0.22.0's code, which checks no
`AUTHORITY`, so there the owners can set any key list
([v0.22.0 `GooglePlatformVerifier.sol:107-115`](https://github.com/libid-org/libid-contracts/blob/v0.22.0/solidity/contracts/ceremony/GooglePlatformVerifier.sol#L107-L115)).

Trust ends by time, with no transaction from anyone: a key the issuer stops
publishing drops out within 30 days even if no one submits again. The list
reports when its current reading has seven days of trust or less left, so a
keeper renews well before then
([`JwtRootsBase.sol:406-412`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L406-L412)).

A key still in use can leave the list early. Under v0.27.0, a reading that
omits it, as when the issuer's servers answer with different sets during a
rotation, leaves it trusted for at most two hours more; the next change of keys
discards it at once. Proofs under it fail until a reading lists it again
([REQ-PLAT-72](/specs/platform-ceremonies/#34-signing-key-lifecycle),
[`JwtRootsBase.sol:800-801`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L800-L801)).
Rotation is open to anyone, so anyone can restore it with a reading. libID's
governance keeps readings reaching `TelegramJwtRoots` so that a key Telegram
publishes is listed within one hour
([REQ-PLAT-82](/specs/platform-ceremonies/#6a3-signing-keys)).

### What the owners can change

No owner operation writes a key into a list
([REQ-PLAT-73](/specs/platform-ceremonies/#34-signing-key-lifecycle)).
The owners still decide which keys are trusted, with no upgrade, through
what they select: a notary key they trust can sign any reading
([`NotaryService.sol:179-181`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L179-L181)),
and they choose the Notary Service a list reads
([`JwtRootsBase.sol:317`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L317))
and the list each Platform Verifier reads
([`OidcPlatformVerifierBase.sol:125`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L125)).
An upgrade of either contract can rewrite the list
([`JwtRootsBase.sol:968`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/JwtRootsBase.sol#L968)).
Each of these is a public transaction; the full list of what the owners
select is under [the contract owners](/docs/protocol/protections/#the-contract-owners).
A Platform Verifier accepts only a list that names its issuer's host as its
`AUTHORITY`
([`OidcPlatformVerifierBase.sol:134-137`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L134-L137)).

## What the Platform Verifier checks

The registry hands the bind call's payload to the Proof Verifier, which
selects the Platform Verifier registered for the platform and version
([§5.1](/specs/ceremony-common/#51-verification-path)). The Google and
Telegram Platform Verifiers share one `verify`
([`OidcPlatformVerifierBase.sol:164-197`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L164-L197)).
In order, it:

1. refuses any attached value, and a payload made for another ceremony
   version;
2. rebuilds the Authorization Digest from the operation, the ceremony
   version, the nonce and the transaction data in the payload;
3. refuses an empty client identifier;
4. refuses a signing modulus the key list does not trust now;
5. applies the profile's time rule above;
6. builds the circuit's 57 public inputs from the values above and verifies
   the proof under the pinned circuit verifier;
7. returns the id node, the handle node, the ordering time, the client
   identifier, the digest and the operation to the registry.

Because the verifier builds the public inputs itself, every value it
checked in steps 2 to 5 is the value the proof is verified against. What the
circuit proves is on [the proofs page](/docs/protocol/proofs/).
