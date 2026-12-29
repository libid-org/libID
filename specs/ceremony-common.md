---
title: Common ceremony rules
description: Shared libID identity ceremony constructions and invariants, including authorization digests, proof bindings, serialization, and consumer acceptance.
sidebar:
  order: 2
---

# Common ceremony rules

Part of the [libID protocol specification](libid.md).

## 1. Scope

This document is the normative owner of the constructions shared by two or
more platform ceremonies: the Authorization Digest, OAuth request
serialization, the PKCE construction, notarized-transcript extraction, client
binding, and evidence-time rules. Each platform profile owns its endpoints,
ordered fields, authenticated response locations, canonical user-ID encoding, and
proof-validity rule. The browser protocol owns redirect transport,
persistence, continuation, and application control flow and code composition.

## 2. Terminology

Authorization Digest: The 32-byte value binding one authorization to its
   Authorized Transaction Data, which one Consumer applies, or under an
   Operation List one Consumer per entry, constructed as specified in §5.

Authorized Transaction Data: Opaque canonical bytes carried in the
   Authorization Digest and decoded by the Consumer into one
   transaction's expected arguments, or into an Operation List whose entry
   for that Consumer carries them.

Operation List: Authorized Transaction Data under the operation domain
   `keccak256(UTF8("libid.operations"))`: an ordered sequence of entries,
   each a 32-byte operation domain and that domain's own Authorized
   Transaction Data, encoded as the Chain Profile fixes (§5).

Own entry: The one entry of an Operation List that a Consumer applies,
   selected by the operation domain of the transaction kind it applies
   (REQ-COMMON-01I).

Authorization Nonce: Fresh 32-byte randomness that makes each Authorization
   Digest unique.

Proof Verifier: The component on the Consumer Chain that every Consumer calls
   to verify a libID proof. Its caller names the identity platform and the
   Verifier Version; it selects the Platform Verifier registered for that
   pair, forwards the Submission Payload and native value to it unread, and
   returns the result unchanged, or returns unchanged the result of the
   payload the same transaction verified last (REQ-COMMON-06F). It is not the
   party that produces proofs.

Platform Verifier: The component on the Consumer Chain registered under one
   identity platform and one Verifier Version. It implements exactly one
   Platform Ceremony Version: it decodes that version's Submission Payload,
   recomputes the Authorization Digest, validates the evidence, and returns
   its verified identity outputs. Different Consumer Chains may use different
   Platform Verifier implementations for the same Platform Ceremony Version.
   It obtains attestation authenticity from the Notary Service for each
   attestation its Platform Profile requires, which is no attestation at all
   where that profile carries none.

Platform Ceremony Version: The unsigned 16-bit `platformCeremonyVersion`
   selecting one identity platform's immutable Authorization Digest
   construction, OAuth construction, platform-specific proof statement, and
   protocol parameter values. The digest binds it, so it is the same number on
   every Consumer Chain. It identifies no Platform Verifier implementation and
   is not a routing key. It identifies its statement within one set of
   canonical Platform Verifier addresses. A new set of canonical addresses
   may restate a version; the previous set is then retired (platform
   REQ-PLAT-01A).

Verifier Version: The unsigned 16-bit key under which a Consumer Chain's
   Verifier Governance Process registers one Platform Verifier for one
   identity platform. It is local to that Consumer Chain, assigned on its own
   cadence, and not bound in the Authorization Digest. Two Verifier Versions
   of one platform may implement the same Platform Ceremony Version.

Supported Version Set: The identity-platform and Verifier Version pairs a
   Proof Verifier currently accepts. More than one Verifier Version of one
   platform can be supported at the same time.

Submission Payload: The opaque byte string a Consumer passes through the Proof
   Verifier to the selected Platform Verifier. Only that Platform Verifier
   fixes its encoding and reads it. For every profile it carries the Platform
   Ceremony Version it was built for, the operation domain, the Authorization
   Nonce, the Authorized Transaction Data, the proof, the platform's
   attestations in the notary's own format, and any further value the
   Platform Profile requires the caller to supply. It carries no Verifier
   Version, no handle, and no account identifier; a handle to
   disclose travels beside it in the Consumer's bind call (platform §2.1b).

Consumer Chain: The chain whose canonical state transition consumes a libID
   proof.

Consumer: The deterministic contract, program, module, or native transition
   handler on the Consumer Chain that submits a libID proof for verification
   and applies the Authorized Transaction Data it gets back, or under an
   Operation List its own entry.

Transaction Author: The Consumer Chain principal whose authenticated authority
   permits the transaction. It can be an account, multisignature contract,
   program, module, or equivalent chain principal.

Fee Payer: The principal economically charged for a transaction. It can differ
   from the Transaction Author.

Transaction Submitter: The principal that delivers a transaction to the
   Consumer Chain. Delivering a transaction alone grants no transaction
   authority.

Block Time: The Consumer Chain's consensus-provided integer Unix time in
   seconds, bounded by an unsigned 64-bit integer.

Chain Profile: The normative mapping from one Consumer Chain to its
   Transaction Author authentication, Block Time, and Authorized Transaction
   Data encoding.

Submission: The complete input a Consumer passes to the Proof Verifier for
   one verification: the identity platform, the Verifier Version, the native
   value the Consumer forwards (REQ-COMMON-05), and the Submission Payload.

Ceremony: The complete off-chain process that authenticates a user's selected
   identity-platform account through its platform-specific OAuth flow, derives
   its canonical user ID and handle, and locally generates the exact Submission
   for one Consumer, or under an Operation List for each Consumer with an
   entry. Consumer verification and the resulting state transition
   are outside the Ceremony.

Platform Profile: The immutable, independently versioned definition of one
   identity platform's ceremony: its endpoints, ordered request fields,
   revealed ranges, authenticated response locations, proof-validity inputs
   and rules, the value of each protocol parameter it names, and, where its
   Attestation Count is nonzero, its attestation protocol and format. A
   profile whose Attestation Count is zero defines neither of those two. Every
   Platform Verifier registered for that platform and version MUST enforce the
   same profile, but its implementation and deployment are ledger-specific.
   Of the profile constants, the Consumer holds only the set of platforms
   the profiles name, each platform's handle tag and the fold of platform
   REQ-PLAT-05B, with which it refuses an unknown platform and hashes handle
   text for disclosure and name reads.

Account identifier: The authenticated value a Platform Profile derives an
   identity's id node from: Google's signed `sub`, Telegram's signed `id`,
   and the X and GitHub identifiers (platform §2.1).

Proving Circuit: The zero-knowledge circuit whose proof a Platform Verifier
   checks. It proves only what cannot be read from authenticated evidence,
   which includes every identity value the evidence keeps hidden.

Redirect Runtime: The immutable browser component served at a registered
   redirect URI, which receives an authorization response, authenticates the
   Application, and privately carries that response to Prover as defined by
   CCDP. It does not deliver the raw response to the Application.

Verifier Governance Process: The authority over the verification path: the
   Proof Verifier's Supported Version Set and the Verifier Version each entry
   is registered under, and each Platform Verifier's verifier artifact, Notary
   Service, and trust roots. It is not the Consumer's governance.

Identity Platform: Google, X, GitHub, Telegram, or a future source of authenticated
   identity evidence. "Provider" is reserved for the formal OIDC term and for
   the EIP-1193 wallet provider.

Canonical Runtime: The browser-side implementation that constructs
   Authorization Digests, performs the required local evidence checks, and
   builds Submissions and derives their local identity fields.

Notary Service: The role that observes a TLS session and signs the resulting
   attestation, and that answers whether an attestation is authentic. Its
   answer is a single accept-or-reject decision covering its own signature
   over the data it attested, and it charges the Notary Fee for giving
   one. It holds no transcript when it answers: the attested data carries
   the transcript lengths, the revealed ranges, and the range commitments
   inside the bytes it signed, so that signature is what binds them to the
   session it observed. It knows nothing of any Platform Profile: which
   ranges a profile expects, and what the revealed bytes must contain, are
   proof-specific and belong to the Platform Verifier. A Platform Profile whose
   Attestation Count is nonzero defines the required attestation protocol,
   format, and security properties. The Verifier Governance Process selects
   the exact compatible Notary Service trusted for each supported platform and
   version pair; that mutable selection is not part of the Platform Ceremony
   Version. A profile whose Attestation Count is zero reaches no Notary
   Service. ASM-NOTARY-01 fixes what a selected service's signature is trusted
   for.

Notary Fee: The fixed amount a Notary Service charges for one verification,
   denominated in the Consumer Chain's native asset. One Submission carries
   one such fee for each attestation its Platform Profile requires, and no
   fee where that profile requires no attestation.

Attestation Count: The number of entries in the closed attestation list a
   Platform Profile fixes under REQ-COMMON-41 — the attestations the Platform
   Verifier must have verified before it accepts a Submission. It is derived
   from that list and never stated beside it, so the two cannot disagree. It
   is zero where the platform's evidence is a signed platform token, and two
   for each launch TLSNotary profile.

## 3. Assumptions

- ASM-CHAIN-01:
  The Consumer Chain authenticates the Transaction Author and supplies Block
  Time within tolerance of real time.
- ASM-PROV-01:
  An Identity Platform delivers an authorization response only to a redirect
  URI registered against the requesting client.
- ASM-PROV-02:
  An Identity Platform that received a `code_challenge` rejects a token request
  whose `code_verifier` does not match it.
- ASM-PROV-03:
  An Identity Platform binds an authorization code to the account that approved
  it, and accepts that code exactly once.
- ASM-PROV-05:
  Google and Telegram each sign ID Tokens with a key published at the
  platform's JWKS endpoint, and include the requested `nonce` verbatim.
- ASM-PROV-06:
  An Identity Platform emits a well-formed authenticated response in which
  each authoritative field appears exactly once at the JSON location fixed by
  its Platform Profile.
- ASM-PROV-07:
  For a Platform Profile that reads a decoded form field from a token request
  it does not hold whole, at the exact token endpoint and method fixed by that
  profile, the Identity Platform accepts token redemption only under the
  profile's media type and rejects a form body containing more than one
  decoded occurrence of any profile-listed field. Necessity: a circuit that
  extracts a field without proving the complete form grammar needs this
  parser property; without it a prover could witness one `code` or
  `code_verifier` while the platform consumes another. No launch profile
  depends on this assumption: X and GitHub each hold the complete revealed
  token body in the Platform Verifier under REQ-PLAT-63 and REQ-PLAT-61. A
  future Platform Profile that reads a decoded form it does not hold whole
  cites this assumption and joins the probes of REQ-COMMON-32. Evidence:
  recurring integration probes against each citing profile's production
  endpoint.
- ASM-NOTARY-01:
  The configured notary key is unforgeable, signs only transcripts it
  observed, and stamps their creation time from a clock within ordinary skew
  of real time. The enforced numeric bounds on future skew are REQ-PLAT-09's
  comparison against the Platform Profile's `maxFutureAttestationSkew` and,
  for Google Key List readings, platform REQ-PLAT-71's maximum reading lead;
  neither is part of this assumption.
- ASM-PROOF-01:
  A proof accepted under the verifier artifact selected for its platform and
  version pair satisfies that Platform Profile's complete proof statement.
  Verifier governance MAY replace an artifact only with one that enforces the
  same statement. Within one set of canonical Platform Verifier addresses,
  changing the statement requires a new Platform Ceremony Version.
- ASM-BROWSER-01:
  The Canonical Runtime executes unmodified, and the user agent enforces the
  same-origin policy over authorization responses.
- ASM-HASH-01:
  SHA-256 is preimage resistant: given a node, no party recovers its value
  except by hashing candidates under the public tag and comparing. A node
  is not a secret: a low-entropy value, such as a handle, an email
  address, or a sequential id, is recovered by hashing guesses, and this
  assumption gives no protection against that.
- ASM-ZK-01:
  The proof system is zero-knowledge in its zero-knowledge proving mode: a
  proof made in that mode with fresh prover randomness reveals nothing of
  the witness beyond its public inputs. No verifier can tell what
  randomness a proof was made with, so this holds only for proofs the
  Canonical Runtime makes as REQ-COMMON-45A requires.

## 4. Security properties

The properties below survive a malicious application operator under their
cited assumptions. They assume an unmodified Canonical Runtime, the selected
verifier artifact, the Consumer, and verifier configuration. Compromise of the
applicable
identity-platform signing root, notary key, Platform Verifier, verifier governance,
browser supply chain, or Consumer Chain invalidates the properties that depend
on it.

Browser result acceptance is not ledger verification. Prover performs canonical
parsing and local request/commitment consistency checks; Application validates
the delivered result under the selected profile. Google's browser checks compare
public inputs with the delivered fields and Application's retained digest
without passing that expected digest to Prover; the
[platform profile](platform-ceremonies.md#32-browser-token-validation) owns those
checks. Neither endpoint verifies generated proofs or notary signatures
cryptographically. Well-formed forgeries can survive browser consistency checks
but still fail the applicable downstream proof, digest-binding, trusted signing-key, or
notary-signature check before an authoritative effect.

- SP-BIND-01:
  Evidence produced by a ceremony discharges only for the Authorized
  Transaction Data committed in its Authorization Digest, on whichever
  Consumer Chain it is presented. Depends on
  ASM-PROV-02, ASM-PROV-05, ASM-PROV-06,
  ASM-PROV-07 for a profile that cites it, ASM-NOTARY-01, ASM-PROOF-01,
  ASM-CHAIN-01. Evidence:
  conformance tests (supporting, not proving) plus the collision resistance of
  SHA-256 and keccak256.
- SP-CLIENT-01:
  The browser Prover rejects a parsed OAuth client identifier differing from
  the one selected and frozen by the Application for the ceremony. This checks
  local consistency, not the authenticity of an attestation's claimed identifier; ledger
  verification authenticates that identifier independently. Depends on ASM-PROV-05,
  ASM-PROV-07 for a profile that cites it, ASM-NOTARY-01, ASM-PROOF-01, and
  ASM-BROWSER-01.
  Evidence: checked invariant in the Canonical Runtime, plus conformance tests
  (supporting).
- SP-DELIVERY-01:
  The Identity Platform delivers an OAuth client's initial authorization
  response only to that client's registered redirect origin. Subsequent browser
  release follows REQ-COMMON-30: an Application outside that deployment's
  allowlist cannot use a borrowed client to obtain its response through CCDP.
  A shared or wildcard-admitting deployment deliberately permits other
  Applications; this property does not establish client ownership or user
  intent. Depends on ASM-PROV-01, ASM-BROWSER-01.
  Evidence: external audit of the registered redirect URI list, plus
  conformance tests (supporting).
- SP-EXCHANGE-01:
  An attested token exchange redeems the authorization code produced by this
  ceremony and no other. Depends on ASM-PROV-02, ASM-PROV-03, ASM-PROV-07
  for a profile that cites it, ASM-NOTARY-01, ASM-PROOF-01, ASM-BROWSER-01.
  Evidence: conformance tests
  (supporting, not proving).
- SP-FRESH-01:
  Evidence older than its authenticated ceiling is rejected. Depends on
  ASM-CHAIN-01, ASM-NOTARY-01, ASM-PROV-05, ASM-PROOF-01. Evidence: checked
  invariant in the Platform Verifier.
- SP-REPLAY-01:
  Within one Consumer on one Consumer Chain, one ceremony authorizes at most
  one authoritative effect. Depends on ASM-CHAIN-01. Evidence: checked invariant in the
  Consumer.
- SP-PRIV-01:
  The Consumer, the Proof Verifier, and the Platform Verifier emit or store
  an identity's handle in plaintext on the Consumer Chain only from an
  accepted bind call or disclosure call that carried it, and its id and
  account identifier never. No chain artifact, whether calldata, proof
  bytes, attestation bytes, event, or storage, yields a handle or id that
  no transaction carried, except by hashing a candidate under the public
  tag and comparing it with the identity's nodes. A binding whose handle no
  transaction carried is therefore unlisted: not disclosed, but guessable.
  Depends on ASM-HASH-01, ASM-PROOF-01,
  ASM-ZK-01, ASM-BROWSER-01. Evidence: conformance tests
  (supporting, not proving) plus the preimage resistance of SHA-256.

SP-PRIV-01 bounds what the chain's artifacts yield, not who learns the
identity. The Prover documents the CCDP Distribution supplies hold the
evidence, and the Application receives the id and the handle in the ceremony result;
each can send it anywhere, and a transaction that carries it is one the
property permits. A modified Prover could also leak the witness through the
proof bytes, so the property rests on the unmodified Canonical Runtime
(ASM-BROWSER-01, ASM-ZK-01).

## 5. Authorization digest

The Authorization Digest is the single value binding one authorization to the
Authorized Transaction Data it authorizes: one transaction's arguments, or an
Operation List of several Consumers' entries. `U16BE`, `U32BE`, and `U64BE` are
fixed-width unsigned big-endian encodings. `UTF8` emits the exact UTF-8 bytes
of a string.

```text
authorizationPreimage =
    operationDomain                          // 32 bytes
    || U16BE(platformCeremonyVersion)        //  2 bytes
    || authorizationNonce                    // 32 bytes
    || U32BE(BYTE_LENGTH(transactionData))   //  4 bytes
    || transactionData                       // variable

authorizationDigest = keccak256(authorizationPreimage)
```

Every field but `transactionData` is fixed width, so the preimage is 70
bytes plus the Authorized Transaction Data.

- REQ-COMMON-01 (upholds SP-BIND-01):
  The Canonical Runtime MUST construct every Authorization Digest as the
  keccak256 of exactly the byte concatenation above. The Canonical Runtime
  MUST encode `platformCeremonyVersion` in exactly two bytes and the
  Authorized Transaction Data byte length in exactly four bytes, rejecting a
  value which does not fit its field. The Canonical Runtime MUST encode
  `operationDomain` and `authorizationNonce` as exactly 32 bytes
  each, with no length prefix. Necessity: only `transactionData` varies in
  length, so every other field is at a fixed offset and the preimage cannot
  be reinterpreted by shifting a boundary.

`operationDomain` is the operation identifier and libID domain separator.

- REQ-COMMON-01A (upholds SP-BIND-01):
  The Consumer MUST fix one libID-namespaced ASCII operation-domain string for
  each transaction kind and derive
  `operationDomain = keccak256(UTF8(domainString))`. The Consumer MUST NOT assign the same
  operation domain to transaction kinds that can produce different
  authoritative effects. A domain string names one Consumer protocol. The
  Consumers of two different protocols MUST NOT fix the same domain string,
  apart from `libid.operations`;
  deployments of one protocol on several Consumer Chains share it. The
  Consumer MUST NOT fix an operation-domain string starting with `libid.`
  unless the operation domain table below lists it for the Consumer's
  protocol. A new operation or a change to one operation's
  transaction-data semantics uses a new domain string, not another digest
  field. Under an Operation List these rules apply to the domain of the
  Consumer's own entry (REQ-COMMON-01G). `libid.operations` itself selects
  no effect (REQ-COMMON-01K). The Consumer MUST NOT assign it to any
  transaction kind but applying its own entry of a list.

The operation domain table lists every operation-domain string starting
with `libid.`. Each row names the protocol that owns the domain and where
its Authorized Transaction Data encoding is fixed. A new `libid.` domain
is added here first. Its entry's `data` becomes public once any entry of
its list is submitted (REQ-COMMON-01L), so a new domain either binds the
immediate caller that applies it or is harmless when anyone applies it
first.

| Domain string | Owner protocol | Data encoding |
|---|---|---|
| `libid.operations` | Operation List; every Consumer (REQ-COMMON-01K) | [chain profiles](chain-profiles.md) §3.3 |
| `libid.bind-identity` | libID identity binding | [platform ceremonies](platform-ceremonies.md) §2.1c; EVM: [chain profiles](chain-profiles.md) §3.3 |
| `libid.bind-wallet` | libID identity binding | EVM: [chain profiles](chain-profiles.md) §3.6 |
| `libid.webwallet.link-identity` | libID WebWallet (`WalletRegistry`) | [chain profiles](chain-profiles.md) §3.4 |
| `libid.webwallet.add-session` | libID WebWallet (`WalletRegistry`) | [chain profiles](chain-profiles.md) §3.4 |
| `libid.webwallet.remove-sessions` | libID WebWallet (`WalletRegistry`) | [chain profiles](chain-profiles.md) §3.4 |
| `libid.webwallet.release-identity` | libID WebWallet (`WalletRegistry`) | [chain profiles](chain-profiles.md) §3.4 |
| `libid.claim-identity` | conformance tests: the §5 digest vector | the §5 vector |
| `libid.test.a`, `libid.test.b` | conformance tests: the Operation List vectors | [chain profiles](chain-profiles.md) §3.3 |

`platformCeremonyVersion` identifies the complete platform ceremony boundary:
this Authorization Digest layout, the platform's OAuth construction, its
platform-specific proof statement, and its protocol parameter values. It is
the only version the digest binds.
The Verifier Version a Consumer Chain routes on is not in the digest, so a
proof made for one ceremony version is acceptable at every Platform Verifier
implementing it under the same canonical addresses.

- REQ-COMMON-01B (upholds SP-BIND-01):
  The Proof Verifier MUST reject a Submission whose identity platform and
  Verifier Version pair lies outside its Supported Version Set. The Platform
  Verifier MUST reject a Submission Payload whose `platformCeremonyVersion`
  differs from the one it implements. A change to any part of the ceremony
  boundary bumps the affected platform's `platformCeremonyVersion`; a common
  Authorization Digest change bumps every affected platform's
  `platformCeremonyVersion`. A verifier implementation or deployment change
  which preserves the complete boundary does not bump it; which Verifier
  Version it is registered under is the Verifier Governance Process's
  decision. A new operation domain or Authorized Transaction Data encoding,
  the Operation List included, does not bump it either: the Platform
  Verifier recomputes the digest over both as opaque bytes, so the layout,
  the OAuth construction, the proof statement, and the parameters are
  unchanged.

- REQ-COMMON-01C (upholds SP-BIND-01, SP-REPLAY-01):
  The Canonical Runtime MUST NOT take a Consumer Chain identity as a ceremony
  input or commit one in the Authorization Digest. The Platform Verifier MUST
  recompute the digest without one. Where its authoritative effect must not
  be reusable on another Consumer Chain, the Consumer MUST commit a chain
  identifier in its Authorized Transaction Data. The Consumer MUST then
  reject Authorized Transaction Data whose chain identifier differs from the
  one it reads from its own execution environment or immutable deployment
  configuration. The Consumer MUST NOT take that comparison value from the
  Submission, the Authorized Transaction Data, or any other caller-controlled
  input. Necessity: a Consumer that requires the Transaction Author to be the
  subject of its Authorized Transaction Data gives the holder of a proof
  nothing on a second Consumer Chain that a second ceremony would not, so the
  common digest stays chain-free and one ceremony serves every chain. This
  assumes that the subject has one controller on every Consumer Chain where
  the effect can be applied: a contract account whose address another party
  controls on a second chain does not meet it. An
  effect that is chain-specific needs the chain in the data the ceremony
  authorized, compared against a value no caller chooses.
- REQ-COMMON-01D (upholds SP-BIND-01, SP-FRESH-01):
  The Chain Profile MUST define how the Consumer Chain authenticates the
  Transaction Author and supplies Block Time. The Consumer MUST obtain both
  from that authenticated environment rather than caller-controlled data.
  Necessity: the ceremony rules must not depend on one execution environment's
  caller or clock.

`authorizationNonce` makes each digest unique and therefore makes the digest
its own replay nullifier.

- REQ-COMMON-01E (upholds SP-REPLAY-01):
  The Canonical Runtime MUST draw the 32-byte `authorizationNonce` freshly for
  each ceremony from a cryptographically secure random source.

`transactionData` carries one transaction's arguments, or an Operation List,
as opaque canonical bytes.

- REQ-COMMON-01F (upholds SP-BIND-01):
  The Chain Profile and the Consumer's protocol MUST fix one exact Authorized
  Transaction Data encoding for each transaction kind. The Consumer MUST
  decode `transactionData` into that format and reject trailing bytes,
  noncanonical encodings, and any other argument shape. Under
  `libid.operations`, the Consumer applies this to the list under
  REQ-COMMON-01H and to its own entry's `data` under the encoding that
  entry's domain fixes.

One ceremony can authorize operations at several Consumers by committing an
Operation List under `operationDomain =
keccak256(UTF8("libid.operations"))`. The list is an ordered sequence of
entries. Each entry is a 32-byte operation domain and the `data` that
domain fixes as its Authorized Transaction Data. The list is the
Authorized Transaction Data, so the digest commits every entry's domain
and `data`. A Consumer reads its own entry's
`data` from the list.

The Chain Profile fixes the list's encoding; the EVM encoding and its
vectors are [chain profiles](chain-profiles.md) §3.3. A Consumer decodes a
list under its own Chain Profile, so one list serves only Consumers whose
profiles share that encoding. Entries for Consumers of a family that encodes
lists differently go in a separate ceremony.

- REQ-COMMON-01G (upholds SP-BIND-01):
  Where the returned operation domain is `libid.operations`, the Consumer
  MUST apply every per-Consumer rule of this specification and of the
  platform and chain profiles with the domain of its own entry as the
  operation domain and that entry's `data` as the Authorized Transaction
  Data. Necessity: each effect is decided by its own domain, carried in its
  entry, and the digest commits that entry and its `data` with the rest of
  the list.
- REQ-COMMON-01H (upholds SP-BIND-01):
  The Consumer MUST decode an Operation List under the Chain Profile's list
  encoding and reject any bytes other than the one canonical encoding of
  the entries they decode to (EVM: chain profiles REQ-CHAIN-07B).
  Necessity: the Application and every Consumer must read the same entries
  from the same bytes.
- REQ-COMMON-01I (upholds SP-BIND-01, SP-REPLAY-01):
  The Consumer's candidates are the list's entries under the operation
  domain of the transaction kind it applies. An entry under
  `libid.operations` is no Consumer's own entry. The Consumer MUST reject
  the list unless it holds exactly one candidate; that candidate is its own
  entry.
  Necessity: the Consumer accepts a digest once (REQ-COMMON-03A), so a
  second entry it would apply would never be applied though the user
  approved it; with no entry of its own the list authorizes nothing at that
  Consumer; and an entry under `libid.operations` selects no effect
  (REQ-COMMON-01A). Chain profiles make two exceptions: the EVM WebWallet's
  `WalletRegistry` selects its entry by chain (REQ-CHAIN-07E), and the
  candidates of the EVM bind call are under two domains, one of them
  selected by chain (REQ-CHAIN-07M).
- REQ-COMMON-01J (upholds SP-BIND-01):
  The Consumer MUST apply only its own entry. The Consumer decodes the
  whole list only to check its encoding under REQ-COMMON-01H and to read
  the domains that REQ-COMMON-01I needs. The
  Consumer MUST NOT interpret or act on any other entry. Necessity: an entry's `data` and its meaning belong to the
  Consumer that owns its domain. Chain profiles REQ-CHAIN-07E and
  REQ-CHAIN-07M make one exception: `WalletRegistry` and the EVM bind call
  read the chain in the `data` of the entries they select by chain.
- REQ-COMMON-01K (upholds SP-BIND-01):
  The Consumer MUST accept both its own domain with its data and an
  Operation List. Every Consumer fixes `libid.operations`. The Consumer
  MUST apply REQ-COMMON-01G through REQ-COMMON-01J and REQ-COMMON-01N.
  Necessity: an Application that had to know which Consumers take lists
  could compose a
  list one of them never applies, and two implementations could read one
  proof two ways.
- REQ-COMMON-01L (upholds SP-BIND-01):
  The Application that composes an Operation List MUST place at most one
  entry under the domains one Consumer deployment owns. The Application
  MUST NOT place an entry under `libid.operations`. The Application MUST
  NOT place in an entry `data` it needs kept private, or `data` whose
  application by another party first would harm the user. The rule binds the Application
  operator, as platform REQ-PLAT-03A does. Necessity: an entry under
  `libid.operations` is never applied; a second entry one Consumer would
  apply under the same domain makes it reject the list, and one under
  another of its domains never runs once the first spends the digest; and
  every entry's `data` becomes public, and appliable by others, wherever
  any entry is submitted. Chain profiles REQ-CHAIN-07E and REQ-CHAIN-07M
  make one exception: one entry for `WalletRegistry`, and one under
  `libid.bind-wallet`, for each Consumer Chain.
- REQ-COMMON-01M (upholds SP-BIND-01):
  The Application that composes an Operation List MUST show the user every
  entry, naming the Consumer it is for and the effect its `data`
  authorizes, and that every entry becomes public once any one is
  submitted, before the ceremony starts. The Application MUST NOT start a
  ceremony for a list it has not shown in full. The rule binds the
  Application operator, as platform REQ-PLAT-03A does. Necessity: the digest makes consent exact
  only over what the user saw, and no Consumer can tell an entry the user
  saw from one an operator added.
- REQ-COMMON-01N (upholds SP-REPLAY-01):
  The Consumer MUST let anyone read whether
  it has recorded a given Authorization Digest. Necessity: entries are
  applied independently, so the Application learns which remain only from
  each Consumer.
- REQ-COMMON-01O:
  The Application that applies several entries of one Operation List
  MUST submit them so that an entry another party already spent counts
  as done and does not stop the others. A read of REQ-COMMON-01N made
  off-chain before the submission does not meet this rule. Where the
  entries share one verification under REQ-COMMON-06F, the Application
  MUST pay it in a call no spent entry can reject. The Chain Profile names
  the mechanisms (EVM: chain profiles §3.3). The rule binds
  the Application operator, as platform REQ-PLAT-03A does. Necessity: an
  entry whose `data` is public can be spent by anyone first, for example
  from a copy of the Application's pending transaction, and a batch that
  requires every call to succeed then fails on that entry's
  already-spent digest.

Each entry is applied on its own, not atomically with the others. Whoever
holds the Submission can present it to each entry's Consumer. Each Consumer spends the digest in its own set
under REQ-COMMON-03 and REQ-COMMON-03A and applies its entry under its own
authorization predicate (REQ-COMMON-04). One transaction that calls several
Consumers is all-or-none only among its own calls; it cannot stop a third
party from spending an entry first. An entry not yet applied stays bound by
the proof's validity: once Block Time reaches `proofValidUntil`
(REQ-COMMON-26) no Consumer accepts it, and its metadata write follows the
watermark rule of REQ-COMMON-25A. So no list is guaranteed to be applied in
full, and an Application applying several entries submits them under
REQ-COMMON-01O. No Consumer may rely on another entry having been applied.

Every Consumer that receives the Submission receives the whole list, so
every entry's domain and `data` is public wherever any entry is submitted,
on every Consumer Chain. Nothing in the list is hidden; REQ-COMMON-01L
keeps out of it what must stay private. Once the Submission is public,
anyone may apply any entry first at a Consumer that accepts any
Transaction Submitter (REQ-COMMON-01L). The EVM WebWallet binds its
immediate caller and rejects the copy ([chain
profiles](chain-profiles.md) REQ-CHAIN-07C).

Each Consumer that applies an entry verifies the proof through the Proof
Verifier; Consumers called in one transaction share one verification only
under REQ-COMMON-06F. Every Consumer checks the encoding of the whole
list, so its cost grows with the number and size of the entries. This specification sets no limit on that
number; the Application bounds what it composes and shows.

The ceremony layer does not interpret the list; the Canonical Runtime
carries it as opaque bytes.

Each Platform Profile binds that recomputed digest to its evidence by one of
two methods, chosen by what the platform's authorization can carry. The
binding method is what the Platform Verifier compares:

| Identity platform | Where the Authorization Digest is bound | Who compares it |
|---|---|---|
| Google | Authorization Digest public proof input, carried by the signed OIDC `nonce` | the Platform Verifier, against the digest recomputed under REQ-COMMON-02 |
| X | revealed `code_verifier` of the notarized token request | the Platform Verifier, by recomputing that verifier under REQ-COMMON-15A |
| GitHub | revealed `code_verifier` of the notarized token exchange | the Platform Verifier, by recomputing that verifier under REQ-COMMON-15A |
| Telegram | Authorization Digest public proof input, carried by the signed OIDC `nonce` | the Platform Verifier, against the digest recomputed under REQ-COMMON-02 |

The X and GitHub circuits expose no Authorization Digest public input, so a
requirement to compare one is unsatisfiable on those paths; Google carries no
`code_verifier`, and Telegram's is never revealed to a verifier, so the
recomputation of REQ-COMMON-15A has nothing to compare there. Neither method
is optional, and no profile uses both.

- REQ-COMMON-02 (upholds SP-BIND-01):
  The Platform Verifier MUST recompute the Authorization Digest from the
  operation domain, `authorizationNonce`, and Authorized Transaction Data it
  decoded from the Submission Payload, the Platform Ceremony Version it
  implements. Necessity: only the Platform
  Verifier can read the payload. The recomputed digest is a commitment the
  evidence has to match under REQ-COMMON-02A or REQ-COMMON-02B, so a caller
  who changes any input produces a digest no proof opens against.
- REQ-COMMON-02A (upholds SP-BIND-01):
  Where a Platform Profile exposes the Authorization Digest as a public proof
  input, the Platform Verifier MUST reject a proof whose Authorization Digest
  public input differs from the digest recomputed under REQ-COMMON-02.
- REQ-COMMON-02B (upholds SP-BIND-01):
  Where a Platform Profile binds the Authorization Digest by the revealed
  `code_verifier` of §7 instead, the Platform Verifier MUST bind that digest by
  the verifier recomputation of REQ-COMMON-15A. The Proving Circuit of such a
  profile MUST NOT expose an Authorization Digest public input.
- REQ-COMMON-02C (upholds SP-BIND-01):
  The Platform Profile MUST bind the Authorization Digest by exactly one of
  the two methods of the table above, never by both and never by neither.
  A PKCE exchange whose `code_verifier` no verifier compares is not a binding
  method.
  Necessity: the two methods are complete alternatives, so a profile using
  neither carries evidence nothing has tied to the transaction it was
  authorized for.
- REQ-COMMON-03 (upholds SP-REPLAY-01):
  The Consumer MUST record every Authorization Digest it accepts, before
  applying any authoritative effect.
- REQ-COMMON-03A (upholds SP-REPLAY-01):
  The Consumer MUST reject an Authorization Digest it has already recorded.
  Necessity: recording belongs to the party the operation authorizes.
  Recording at the Proof Verifier instead would let anyone observing a
  Submission call the Proof Verifier first, consume the digest, and leave the
  Consumer nothing to apply — a denial of service costing the attacker only a
  fee. A digest is spendable once at each Consumer that accepts its operation
  domain, or under an Operation List the domain of its own entry
  (REQ-COMMON-01G), and REQ-COMMON-01A leaves domain choice with the
  Consumer that lives with that consequence.
- REQ-COMMON-04 (upholds SP-BIND-01):
  The Consumer MUST authenticate the Transaction Author under its Chain Profile
  and enforce the invoked transaction kind's authorization predicate before
  applying any authoritative effect. The Consumer MUST NOT treat the Transaction
  Submitter as the Transaction Author unless the Chain Profile authenticates
  them as the same principal.

The Ceremony remains independent of transaction semantics because it proves
the Authorization Digest rather than interpreting the operation domain or
Authorized Transaction Data. Transaction Author, Fee Payer, and Transaction
Submitter remain separate roles. No platform identifier or user identifier
appears in the digest.

Conformance vector, for `operationDomain =
keccak256(UTF8("libid.claim-identity"))`, `platformCeremonyVersion = 1`,
`authorizationNonce = 0x5555…5555`, and `transactionData = 0x00010203`:

```text
operationDomain       = 0xcb29bed0428519ef88a3d670e8203db76e06f41aca3e684e2c63b516c9b93e1b
authorizationPreimage = 0xcb29bed0428519ef88a3d670e8203db76e06f41aca3e684e2c63b516c9b93e1b000155555555555555555555555555555555555555555555555555555555555555550000000400010203
authorizationDigest   = 0x24083f6c849372d1fa0a95615a7b2b6a888edef92e9fa2bebd520b2f536e9350
```

Each platform carries the Authorization Digest in the form its authorization
allows: Google and Telegram as the OIDC `nonce`, X and GitHub through the
PKCE construction in §7.

### 5.1 Verification path

A Consumer never verifies a libID proof itself. Verification is four roles
on the Consumer Chain, each answering to the one above it:

```text
Consumer          names the platform and the Verifier Version, forwards
                  the verification value, records the digest, authorizes
                  the transaction it decodes
   |
   v
Proof Verifier    selects the Platform Verifier for that pair, forwards the
                  Submission Payload and the value unread, returns the
                  result unchanged; returns the result of the payload
                  this transaction verified last, for no value
   |
   v
Platform Verifier decodes the payload, recomputes the Authorization Digest,
                  checks that platform's fields, verifies the proof under
                  the artifact selected for it, then calls the Notary
                  Service once per attestation its profile requires — zero
                  times for a profile carrying none
   |
   v
Notary Service    authenticates one notary signature and charges one fee
                  (X and GitHub only)
```

Only the Consumer knows what the transaction means; only the Platform
Verifier knows what the payload is; only the Notary Service knows whether the
notary signed. Everything between them is dispatch. The Supported Version Set
lives in the Proof Verifier and is keyed by Verifier Version. The Platform
Profile defines every immutable platform constant — endpoints, revealed
ranges, attestation format, validity rules, and protocol parameter values —
and each Consumer Chain's Platform Verifier enforces that profile and fixes
the encoding of its own Submission Payload. Verifier governance owns the
mutable verifier artifact, Notary Service, trust roots, fees, and the
Verifier Version each verifier is registered under. The Consumer holds none
of those constants, except the set of platforms the profiles name, each
platform's handle tag and the fold of platform REQ-PLAT-05B, with which it
refuses an unknown platform and hashes a disclosed handle (platform
REQ-PLAT-08B, REQ-PLAT-08D, REQ-PLAT-08E).

Two versions travel this path, deliberately unrelated. The Platform Ceremony
Version is inside the payload and the digest, fixed by the Canonical Runtime
before the ceremony starts. The Verifier Version is beside the payload and in
no digest, learned by the Consumer from its deployment. Binding the second
into the digest would tie the Canonical Runtime to each Consumer Chain's
upgrade cadence and end a proof's validity at a verifier upgrade instead of at
the Consumer's nullifier.

The last hop is conditional. A Platform Profile whose evidence is a signed
platform token reaches no Notary Service at all: Google's and Telegram's
Attestation Counts are zero, so each path stops at the Platform Verifier and
costs nothing. X and GitHub each verify two attestations — a token or
token-exchange session and an identity session — so each verification of one
Submission on either path pays two fees.

- REQ-COMMON-05:
  The Consumer MUST call the Proof Verifier with the identity platform, the
  Verifier Version, the Submission Payload, and the payload quotation of
  REQ-COMMON-06F as native value: either the value its caller attached for
  verification, forwarded unchanged, or the value the Proof Verifier quotes
  for the payload in the same call. The Consumer MUST NOT compute the
  price itself. The Consumer MUST NOT decode the Submission Payload. The
  payload quotation is the quotation of REQ-COMMON-06E, which covers one
  Notary Fee of §9.1 for each attestation the selected profile requires
  and is zero where its Attestation Count is zero, or zero for the payload
  the transaction verified last. Necessity: cross-component
  interoperability of one verification entry point serving every Consumer;
  only the Proof Verifier knows which payload the transaction verified
  last.
- REQ-COMMON-05A:
  The Proof Verifier MUST select the Platform Verifier its Supported Version
  Set registers for that pair. The Proof Verifier MUST NOT accept a
  caller-supplied verifier address. Necessity: a caller-selected verifier
  verifies nothing. Each Consumer Chain selects its own implementations and
  assigns its own Verifier Versions; neither is part of the Platform Ceremony
  Version. The Proof Verifier MUST NOT decode the Submission Payload.
- REQ-COMMON-05B:
  The Proof Verifier MUST support more than one Verifier Version of one
  identity platform concurrently, including two that implement the same
  Platform Ceremony Version. Necessity: concurrent support lets a deployment
  run a new verifier beside the one it replaces, and a proof is acceptable at
  every Verifier Version implementing its ceremony version, so an upgrade
  strands no ceremony in flight. When a Verifier Version leaves the Supported
  Version Set is the Verifier Governance Process's decision under
  REQ-COMMON-05C; this specification fixes no minimum overlap, because a
  stranded ceremony can be run again under a supported version.
- REQ-COMMON-05C:
  The Verifier Governance Process MUST own every addition to and removal from
  the Supported Version Set. Necessity: the set decides which proof statements
  the Consumer Chain accepts, so it is authority, not configuration.
- REQ-COMMON-05D (upholds SP-EXCHANGE-01):
  The Platform Verifier MUST check every field its Platform Profile assigns to
  it under REQ-COMMON-19E.
  The Platform Verifier MUST obtain attestation authenticity from the Notary
  Service once for each attestation its Platform Profile requires. The
  Platform Verifier MUST treat each of those decisions as final. The Platform Verifier MUST NOT call
  the Notary Service where its Platform Profile
  requires no attestation.
- REQ-COMMON-05E (upholds SP-CLIENT-01):
  The Platform Verifier MUST return its verified fields: the Authorization
  Digest it recomputed, the operation domain and Authorized Transaction Data
  it decoded, the Platform Ceremony Version it implements, the client
  identifier, the id node and handle node of platform REQ-PLAT-05A and
  REQ-PLAT-05B, and `metadataObservedAt`. It returns no handle; the
  Consumer checks a disclosed handle against the handle node under platform
  REQ-PLAT-08D. Necessity: an authenticated
  identity and metadata watermark are what the ceremony exists to produce; the digest is the
  Consumer's replay nullifier, which it cannot recompute without reading the
  payload. The Consumer trusts these fields as it trusts the Platform Verifier
  the Verifier Governance Process installed.
- REQ-COMMON-45 (upholds SP-BIND-01, SP-EXCHANGE-01):
  The Platform Verifier MUST verify the proof carried in the Submission
  Payload under the exact verifier artifact the Verifier Governance Process
  selected for it. The Verifier Governance Process MAY select a different
  artifact for each Consumer Chain and each Verifier Version. The Verifier
  Governance Process MUST select only artifacts that enforce the proof
  statement of the Platform Ceremony Version the verifier implements. The Platform Verifier
  MUST reject a Submission whose proof does not verify under that
  artifact. The Platform Verifier MUST NOT accept a caller-supplied artifact,
  verifying key, or externally computed verification result. Necessity:
  ASM-PROOF-01 states what an accepted proof means and presupposes that some
  role performed the acceptance; with no rule placing that work anywhere, no
  role is obliged to run it, and every public input the surrounding rules
  compare is then a number the caller wrote down.
- REQ-COMMON-45A (upholds SP-PRIV-01):
  The Canonical Runtime (its Prover) MUST make every proof in the proof
  system's zero-knowledge proving mode, drawing that proof's prover
  randomness freshly from a cryptographically secure random source. The
  Verifier Governance Process MUST select only verifier artifacts that
  accept only proofs made in that mode. Necessity: the proof bytes sit in
  calldata beside the public inputs, and whether they reveal the hidden
  identity values is decided when they are made; the verifier accepts a
  proof whatever randomness it was made with.
- REQ-COMMON-46 (upholds SP-BIND-01):
  Where it calls the Platform Verifier it selected, the Proof Verifier MUST
  pass it the Submission Payload and the native value without decoding
  either. The Platform
  Verifier MUST take the digest that REQ-COMMON-02A and REQ-COMMON-15A
  compare against from its own recomputation under REQ-COMMON-02 and from
  nothing else. Necessity: a digest received from the caller is a digest the
  caller chose; one recomputed from the decoded payload is a commitment the
  evidence has to match.

The operation domain travels inside the Submission Payload and is
authenticated by digest recomputation rather than trusted: a payload naming a
domain other than the one the ceremony committed produces a different digest,
which fails whichever binding check of REQ-COMMON-02A and REQ-COMMON-02B its
profile uses. The Platform Verifier therefore returns the domain it
authenticated, the Proof Verifier forwards it, and the Consumer decides
whether that domain is its own.

- REQ-COMMON-06 (upholds SP-BIND-01):
  The Proof Verifier MUST return the Platform Verifier's result to the
  Consumer unchanged on acceptance: every field REQ-COMMON-05E lists, also
  when it returns a result under REQ-COMMON-06F. The Proof Verifier MUST
  return nothing but the rejection on rejection.
- REQ-COMMON-06A (upholds SP-BIND-01):
  The Consumer MUST reject a returned operation domain it does not own. The
  Consumer MUST select its transaction handler by that domain before decoding
  the Authorized Transaction Data under REQ-COMMON-01F. Under
  `libid.operations`, the Consumer MUST select it by the domain of its own
  entry, after decoding the list under REQ-COMMON-01H (EVM: chain profiles
  REQ-CHAIN-07B) and selecting its own entry under REQ-COMMON-01I, and
  before decoding its own `data`.
- REQ-COMMON-06B:
  The Proof Verifier MUST NOT decode, interpret, or apply the Authorized
  Transaction Data, nor any other part of the Submission Payload. Necessity:
  transaction semantics belong to the Consumer; the payload's shape belongs to
  the Platform Verifier.
- REQ-COMMON-06C (upholds SP-BIND-01):
  The Proof Verifier MUST dispatch on the Verifier
  Version the Submission names. The Platform Verifier MUST reject a payload
  whose Platform Ceremony Version is not the one it implements, before any
  Notary Fee is delivered. Necessity: the proof statement that verifies the
  evidence is bound in the digest, and recomputing that digest is the whole
  check on it. The
  Verifier Version is not in the digest and is checked against nothing: it
  only selects which registered Platform Verifier answers. Refusing the wrong
  ceremony version by name, first, keeps that refusal from surfacing as a
  digest mismatch after the fees were paid.

The Notary Fees of §9.1 are charged at the bottom of this path, so native
value passes down it and stops where the work is done. A path with no
attestation to verify carries no value at all.

- REQ-COMMON-06D:
  The Proof Verifier and the Platform Verifier MUST each reject a call whose
  native value differs from the value that role currently requires, read
  before forwarding: the payload quotation of REQ-COMMON-06F at the Proof
  Verifier, and the quotation of REQ-COMMON-06E at the Platform Verifier.
  The Proof Verifier MUST
  forward exactly the value the Platform Verifier requires. The Platform Verifier MUST deliver exactly
  one Notary Fee with each attestation
  verification its Platform Profile requires, and no value at all where that
  profile requires none. Necessity: exact value at every hop
  needs no refund path, so no partial-failure or reentrancy rule is required
  and no value can be captured in transit.
- REQ-COMMON-06E:
  The Proof Verifier MUST expose a fee quotation for an identity platform and
  Verifier Version covering the whole verification path, quoting one Notary
  Fee for each attestation the registered Platform Verifier's profile
  requires and zero where it requires none. It is the full price, for a
  caller that holds no payload yet. The Proof Verifier MUST NOT derive the
  quotation from the Submission Payload. Necessity: a price read
  from the payload would let a caller deliver less than the path forwards,
  and there is no refund path. Necessity: a Consumer cannot attach a correct
  fee if quoting requires knowing the path's internal topology, and a profile
  verifying two attestations costs two fees while one verifying none costs
  nothing.
- REQ-COMMON-06F (upholds SP-BIND-01):
  The Proof Verifier MUST expose a payload quotation for an identity
  platform, a Verifier Version, and a Submission Payload. It is zero when
  that payload, under the Platform Verifier the pair selects, is the last
  one the Proof Verifier verified in the current transaction through any
  Platform Verifier, and the quotation of REQ-COMMON-06E otherwise. The
  Proof Verifier MUST reject a call whose native value differs from the
  payload quotation. At zero for that last payload, the Proof Verifier
  MUST return that verification's result unchanged without calling the
  Platform Verifier;
  such a return is not a verification, reaches no Notary Service, and
  delivers no Notary Fee. Otherwise the Proof Verifier MUST verify through
  the Platform Verifier and keep the payload and its result as the last one verified,
  replacing any earlier one. The Proof Verifier MUST NOT keep a result past
  the end of its transaction, nor a result from a call that was rejected.
  Necessity: the Consumers of one Operation List each verify the same
  proof, and within one transaction a second verification proves nothing
  the first did not; a result kept longer would outlive the trust roots it
  was checked against.

A value fixed before the transaction, such as one signed into a batch, is
rejected when the same payload was verified last earlier in that
transaction. A third party in the same transaction, such as another
operation in a shared bundle, can cause this by paying for a verification
it gains nothing from. Only the last payload is kept, so a payload used
again after another one was verified pays again.

## 6. Canonical OAuth serialization

- REQ-COMMON-07:
  The Implementation MUST serialize each listed parameter tuple with the WHATWG
  `application/x-www-form-urlencoded` serializer, taking UTF-8 input, encoding
  space as `+`, and using uppercase hexadecimal percent escapes. Necessity:
  byte-exact request reproduction across implementations, without which the
  fixed range layout of §9 does not hold. This is a browser-side serialization
  rule; no circuit re-verifies it. The Canonical Runtime MUST compare a
  revealed raw form-value range with the exact value bytes this serializer
  emits for the expected unencoded value. The Canonical Runtime MUST NOT
  compare that range directly with the unencoded value or apply a second,
  permissive decoder.
- REQ-COMMON-07A (upholds SP-EXCHANGE-01, SP-CLIENT-01):
  The Platform Verifier MUST accept a complete revealed form body only as the
  profile's listed fields in the listed order, each the literal name, `=` and
  a nonempty value in the serializer's output alphabet, with `&` between
  pairs and nothing after the last. The output alphabet is the bytes the
  serializer passes through, `A`-`Z`, `a`-`z`, `0`-`9`, `*`, `-`, `.` and
  `_`, the `+` it writes for a space, and `%` followed by two uppercase
  hexadecimal digits spelling a byte that is neither passed through nor the
  space. The Platform Verifier MUST NOT decode a value. The Platform Verifier
  MUST NOT require that a value's escapes decode to UTF-8 or to any character
  set: a value it reads is held to a charset inside the pass-through set, and
  what any other value decodes to is not judged. Necessity: every byte has
  one spelling under the serializer, so a body every token of which is
  canonical is the serialization of what it decodes to, and a value in the
  alphabet cannot become another field. REQ-COMMON-07 and this rule judge
  different things by design: REQ-COMMON-07 governs what the Implementation
  sends, from UTF-8 input it alone holds; this rule governs the bytes the
  Platform Verifier judges. A value whose escapes decode to bytes that are
  not UTF-8 is canonical and passes the Platform Verifier, though the
  Implementation never emits one; a decoding check would be the second
  decoder REQ-COMMON-07 forbids.
- REQ-COMMON-08:
  The Implementation MUST emit each field listed in the platform profile
  exactly once, in the listed order. The Implementation MUST emit no other
  field. Necessity: cross-component interoperability of the transcript
  layout.
- REQ-COMMON-09 (upholds SP-BIND-01):
  The Implementation MUST NOT accept a caller-supplied parameter into a
  serialized authorization or token request.
- REQ-COMMON-10:
  The Implementation MUST send an authorization request's serialization as the
  endpoint query, and a token request's serialization as the body with media
  type `application/x-www-form-urlencoded`. Necessity: cross-component
  interoperability.
- REQ-COMMON-11 (upholds SP-EXCHANGE-01):
  The Implementation MUST NOT follow a redirect on a notarized request.
- REQ-COMMON-29 (upholds SP-DELIVERY-01):
  The Deployment MUST register with each Identity Platform only redirect URIs
  whose origins it controls.
- REQ-COMMON-30 (upholds SP-DELIVERY-01):
  The Canonical Runtime MUST release an authorization response beyond Callback
  only after authenticating the exact Application origin against the deployment
  allowlist. The Canonical Runtime MUST carry the response only to the configured
  Prover, preserving that authenticated origin restriction as defined by CCDP
  (REQ-CCDP-03, REQ-CCDP-04). The deployment allowlist follows the member and
  admission rules of popup transport REQ-POPUP-ALLOW-01 and REQ-POPUP-ALLOW-02.
- REQ-COMMON-31 (upholds SP-DELIVERY-01):
  The Canonical Runtime MUST ignore a forwarding target supplied in the
  redirect request.
- REQ-COMMON-32 (upholds SP-BIND-01, SP-EXCHANGE-01):
  The Deployment MUST run recurring integration probes establishing
  ASM-PROV-07 for each production Platform Profile that relies on it. The Deployment
  MUST make the affected Platform Profile ineligible for new ceremonies when
  a probe fails.

The HTTPS authority, method, path, parameter tuple, and authenticated
request and response values carry proof semantics. Header casing and order do
not, unless a platform profile commits them.

Serializer conformance vector:

```text
ordered tuple:
  label        = A B
  redirect_uri = https://redirect.example/oauth/redirect
  state        = _-~

serialized:
label=A+B&redirect_uri=https%3A%2F%2Fredirect.example%2Foauth%2Fredirect&state=_-%7E
```

## 7. PKCE construction

X and GitHub bind the Authorization Digest through S256 PKCE.
Telegram uses the same construction only to protect its code at the Bridge
swap. Its verifier is never revealed, so REQ-COMMON-15 and REQ-COMMON-15A do
not apply to it.

```text
verifierHash   = SHA256(authorizationDigest || authorizationNonce)
code_verifier  = BASE64URL_NOPAD(verifierHash)
code_challenge = BASE64URL_NOPAD(SHA256(ASCII(code_verifier)))
```

- REQ-COMMON-12 (upholds SP-BIND-01):
  The Canonical Runtime MUST derive `code_verifier` from the exact 64-byte
  concatenation of the Authorization Digest and the same
  `authorizationNonce` committed by that digest, as shown above. A change to
  this construction is a change to the platform ceremony boundary, which bumps
  `platformCeremonyVersion` for every profile that uses it.
- REQ-COMMON-14 (upholds SP-BIND-01):
  For a PKCE profile, the Canonical Runtime MUST NOT emit the raw
  `authorizationNonce` before its token exchange completes, as a platform
  parameter, a redirect value, or a log field. Necessity: until the code is
  redeemed, whoever learns the nonce can derive the verifier and redeem an
  intercepted code; afterwards the code is spent and the nonce protects
  nothing.
- REQ-COMMON-15 (upholds SP-BIND-01):
  The Platform Profile MUST reveal the `code_verifier` range of its token
  request.
- REQ-COMMON-15A (upholds SP-BIND-01):
  The Platform Verifier MUST recompute `code_verifier` from the Authorization
  Digest and the submitted `authorizationNonce`. The Platform Verifier MUST
  reject a Submission whose revealed verifier differs byte for byte.
  Necessity: this is what binds the digest to the token exchange. Retargeting
  an attestation to another digest would require a second-preimage of the
  revealed verifier.

The fresh `authorizationNonce` gives each ceremony both a unique Authorization
Digest and an unpredictable `code_verifier`. A new ceremony receives a new
nonce, digest, and verifier. A renewed authorization within a ceremony
([CCDP](ccdp.md#proveidentity)) keeps all three: the verifier has not been
disclosed to the platform, and the authorization code it replaces was never
sent. The verifier and nonce are published after the exchange, which is what lets the Platform Verifier check
this binding itself instead of trusting a proof statement about
values it cannot see. Both verifier and challenge are exactly 43 unpadded
base64url characters.

Conformance vector, using the Authorization Digest of §5 and
`authorizationNonce = 0x5555555555555555555555555555555555555555555555555555555555555555`:

```text
verifierHash   = 0xaf1d944593a36af91bca1c3c0574982dc2518e27db75515ca25a892bb1c15464
code_verifier  = rx2URZOjavkbyhw8BXSYLcJRjifbdVFcolqJK7HBVGQ
code_challenge = L6b8OlTpVUwPgkYcOYwl-iZdsMj1AN4bN_-DTAPNsX0
```

## 8. Client binding

The OAuth client that issued the evidence is authenticated evidence in its
own right, and it reaches the Consumer through §5.1. The Canonical Runtime
also compares it against the exact client fixed by the immutable ceremony
profile before returning the locally derived identity fields. Client admission
is permissionless: any OAuth application can produce acceptable evidence, and
no Consumer Chain registration of clients exists.

Every platform returns the client identifier the same way: its exact
authenticated bytes. How those bytes are authenticated differs, because the
evidence differs.

| Identity platform | Authenticated source | How the Platform Verifier authenticates the bytes |
|---|---|---|
| Google | signed ID-Token `aud` | the Submission carries the bytes; the Platform Verifier hashes them and requires the digest to equal the proof's audience public input |
| X | `client_id` in the notarized token request | the bytes are a revealed range of an attestation the Notary Service accepted |
| GitHub | `client_id` in the notarized token exchange | the bytes are a revealed range of an attestation the Notary Service accepted |
| Telegram | signed ID-Token `aud` (the bot id) | as Google |

The client identifier is not secret: it appears in every authorization URL the
user's browser follows. The protocol therefore spends nothing to conceal it,
and returns the readable value rather than a digest of it.

- REQ-COMMON-16 (upholds SP-CLIENT-01):
  The Platform Verifier MUST return the exact authenticated bytes of the
  client identifier. The Platform Verifier MUST NOT return a digest in their
  place. Necessity: one representation across platforms lets a Consumer
  compare, key, and display the identifier without knowing which platform
  produced it.
- REQ-COMMON-16A (upholds SP-CLIENT-01):
  The Platform Verifier MUST reject a Submission whose supplied client
  identifier bytes are not authenticated by that platform's evidence, by the
  method its row above fixes. Necessity: bytes a caller supplies and nothing
  checks are the caller's claim, not the platform's.
- REQ-COMMON-16B (upholds SP-CLIENT-01):
  The Platform Verifier MUST require a client identifier authenticated from a
  form-serialized request to match `[A-Za-z0-9*._-]+`, the serializer's
  nonempty byte-identical ASCII subset. The Platform Verifier MUST reject any
  other revealed client-identifier bytes. Necessity: the
  Platform Verifier returns the revealed bytes as the one cross-platform
  client-identifier representation; accepting percent-encoded bytes would
  return the serialization rather than the identifier.

A Consumer that wants a fixed-size key derives one itself, as the keccak256 of
the returned bytes. Deriving is cheap and lossless; returning only a digest is
not, because the readable value cannot be recovered from it.
- REQ-COMMON-17 (upholds SP-CLIENT-01):
  The Prover MUST reject locally parsed evidence whose client identifier
  differs byte for byte from the client selected and frozen by the Application
  for the ceremony. This browser comparison does not authenticate that evidence;
  ledger verification remains authoritative.
- REQ-COMMON-17C (upholds SP-CLIENT-01):
  The Proof Verifier and the Platform Verifier MUST NOT require the exposed
  client identifier to belong to a registered set. The Consumer
  MAY read the exposed client identifier for its
  own semantics. Necessity: client selection is permissionless application
  policy; authoritative transaction permission comes from the Consumer's
  Transaction Author predicate over the proof-bound Authorized Transaction
  Data.

Redirect origin, frontend origin, and application authorization remain
browser-local and produce no Consumer Chain effect.

## 9. Notarized transcripts and attestation verification

A proof authenticates bytes, not fields, and three roles check fields in
three disjoint places. The Proving Circuit checks the fields the profile needs
inside evidence that stays hidden — and only those fields, never the whole
template. The Platform Verifier checks the fields carried in revealed
attestation bytes, which it reads for itself. The Canonical Runtime checks the
ceremony state that exists only in the browser and reaches no proof and
produces no Consumer Chain effect. One role's extraction of each field is
the authoritative one — the
Proving Circuit's where the bytes stay hidden, the Platform Verifier's where
they are revealed. The Canonical Runtime may repeat an authoritative extraction
over the same bytes to derive local identity fields from the exact Submission,
and nothing on the Consumer Chain depends on that repeat. A comparison on an
already-extracted value may happen in a different role again. A JSON string
check matches the full `"field":"` delimiter,
the value, and its closing quote. JSON unsigned integers and booleans use the
typed local matches of REQ-COMMON-19D. A form-field check asserts a field
boundary, the exact ASCII name and `=`, the value, and the next `&` or body end.
Because authenticated response fields satisfy ASM-PROV-06, and form uniqueness
is enforced by the Platform Verifier over the revealed body under REQ-PLAT-61
and REQ-PLAT-63, or assumed under ASM-PROV-07 by a profile that cites it,
these local checks provide the required field meaning without the impractical
proving cost of a complete JSON or form parser. Hidden ranges stay behind the
pinned attestation format's range commitments; the circuit links transcripts
through those commitments, and the Authorization Digest is bound by whichever
method of §5 the profile uses.

That limit is deliberate, and is stated here so no reader infers otherwise:
nothing in this specification proves or parses a complete HTTP request
grammar, a complete HTTP response grammar, or a complete JSON document
grammar. A JSON field is matched by its exact delimiter template at an offset
the prover supplies (REQ-COMMON-19, REQ-COMMON-19D), a form field by its own
boundary template (REQ-COMMON-19C), and each committed response range is
anchored by the delimiters its Platform Profile fixes (REQ-COMMON-18A).
Uniqueness of a field inside an authenticated response is ASM-PROV-06 rather
than a scan the Proving Circuit performs; the only duplicate scan in the
protocol is the one REQ-COMMON-19A gives the Platform Verifier over bytes it
can read. A copy of a delimiter inside a committed range is not among those
bytes, so where a profile frames a committed value by revealed anchors, its
uniqueness rests on ASM-PROV-06 alone.

Disclosure and verification are two separate layers. The Platform Profile
fixes a minimal set of revealed ranges; every other byte stays behind a range
commitment native to its pinned attestation format. These commitments and
openings are verifier inputs, not libID public proof inputs unless a
profile's public-input table explicitly lists one. Separately, the proof
exposes a minimal set of public inputs, which never includes a credential.

- REQ-COMMON-17A (upholds SP-CLIENT-01):
  The Platform Profile MUST list the exact ranges a notarized session reveals
  beside the response framing of REQ-COMMON-19G.
- REQ-COMMON-17B (upholds SP-CLIENT-01):
  The Implementation MUST redact every byte outside the ranges its profile
  lists and the response framing of REQ-COMMON-19G.
- REQ-COMMON-18 (upholds SP-EXCHANGE-01):
  The Platform Profile whose Attestation Count is nonzero MUST fix the
  attestation protocol, format, and required security properties. The Verifier
  Governance Process MUST select an exact compatible Notary Service before it
  registers a Platform Verifier for that platform on a Consumer Chain. The
  Implementation MUST use that format's native commitment for every hidden
  range of such a profile. The Proving Circuit MUST open each hidden range
  whose value that profile checks. A profile whose Attestation Count is zero
  verifies no attestation, so it defines none of those requirements and this
  rule does not reach it.
- REQ-COMMON-38:
  The Platform Profile MUST pin the hash algorithm of every range commitment
  its pinned attestation format carries. The Proving Circuit MUST open each
  range commitment with that algorithm and no other, so a commitment made any
  other way fails the proof the Platform Verifier checks under
  REQ-COMMON-45. Launch profiles pin SHA-256. Necessity: the notarization
  library's default commit algorithm is BLAKE3 while the Proving Circuit
  computes SHA-256, so a prover left on library defaults produces
  commitments the circuit cannot open.
- REQ-COMMON-44:
  The Implementation MUST draw the blinder of every range commitment
  independently for each notarized session, from a cryptographically secure
  random source. Necessity: one credential committed in two sessions
  therefore has two different commitment values, which is the whole reason
  REQ-PLAT-32 and REQ-PLAT-52 state the circuit's job as opening two
  commitments to one hidden value; a shared blinder would make the two
  commitments equal, make that statement vacuous, and publish a stable
  identifier for the credential.
- REQ-COMMON-18A (upholds SP-EXCHANGE-01):
  The Platform Verifier MUST check that the revealed ranges and hidden-range
  commitments tile the transcript in the exact layout its profile fixes, with
  each hidden range bounded by revealed anchor bytes, or, where a hidden range
  reaches an end of the transcript, by the signed transcript length of
  REQ-COMMON-36. Necessity: the layout is
  a profile constant, and the Notary Service answers only for its own
  signature over what it observed; a leading or trailing hidden range has no
  revealed byte on one side and the signed length is what closes it.

Tiling accounts for the ranges a layout lists; it cannot see bytes the
layout never mentions. The rules that follow, through REQ-COMMON-39D, govern
one case only: a
notarized request that commits a credential carried in an HTTP
`Authorization` header. At launch that is the identity session of each
TLSNotary profile, and nothing else — X's `/2/users/me` request and GitHub's
`/user` request. Such a request carries a signed transcript length, covers
that length exactly, and admits exactly one anchored occurrence of the
credential header. The committed range is then the only region the Platform Verifier
cannot read, and its offset and length follow from the revealed
ranges around it.

GitHub's token request is fully revealed under REQ-PLAT-43D and its complete
form is validated under REQ-PLAT-61. It has no hidden request credential to
which the following identity-header rules could apply.

- REQ-COMMON-35 (upholds SP-EXCHANGE-01):
  For an identity-session request that commits a credential inside an HTTP
  `Authorization` header, the Platform Verifier MUST require the revealed
  ranges plus the committed range to account for exactly the signed
  transcript length of the request direction, with no gap and no overlap.
  Necessity: a check
  anchored on what a revealed prefix starts and ends with leaves the
  remainder of the request invisible; exact coverage leaves the committed
  range as the only unseen region and makes its offset and length
  derivable from the ranges around it.
- REQ-COMMON-36 (upholds SP-EXCHANGE-01):
  The Notary Service MUST carry the total transcript length of each direction
  of the session it observed in the data it signs. The Platform Verifier MUST
  take the transcript length used for the coverage check of REQ-COMMON-35
  from those signed lengths and from nothing else.
  Necessity: without a signed length, bytes past the last revealed range are
  invisible, which is what makes a planted-header request pass every
  substring-anchored check.
- REQ-COMMON-39 (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST
  normalize the revealed request bytes by ASCII-lowercasing them and
  removing every space and horizontal tab. The
  Platform Verifier MUST leave carriage-return and line-feed bytes in
  place. The Platform Verifier MUST require exactly one occurrence of the normalized,
  line-anchored credential header needle `\r\nauthorization:` across
  all revealed request bytes, whatever auth scheme follows it, counting the
  region before the committed range and the region after it together.
  Necessity: HTTP field names are case-insensitive and the colon admits
  optional whitespace, so a literal search over raw bytes is evadable;
  removing only bytes absent from the needle can create a spurious match, an
  over-reject which is safe, but can never hide a real one; keeping CR and LF
  is what makes the needle count header lines rather than any substring; and
  counting under any scheme is what rejects a second `authorization` header
  whatever it carries. A count of `bearer` lines alone leaves a second header
  under Basic or a platform's own token scheme uncounted, and the Identity
  Platform answering for whichever credential it honoured, which is the
  committed bearer or someone else's.
- REQ-COMMON-39A (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST reject
  revealed request bytes carrying a line feed not preceded by a carriage
  return, a carriage return not followed by a line feed, or a line beginning
  with a space or a horizontal tab. Necessity: the count of REQ-COMMON-39
  reads header lines, and each of the three is a byte some parser reads as a
  line boundary this one does not, so a second header could sit where the
  count sees none.
- REQ-COMMON-39B (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST reject a
  revealed header line whose name, normalized as REQ-COMMON-39 normalizes
  and with `_` read as `-`, is `cookie`, `content-encoding`,
  `transfer-encoding`, `x-http-method-override`, `x-http-method` or
  `x-method-override`. Necessity: each changes what the Identity Platform
  does with the request in a way no revealed byte shows. `cookie` is the case
  that matters: another credential a platform might honour over the
  committed bearer, and that bearer is the one thing the cross-bind to the
  token exchange fixes. The underscore folds because a CGI-style stack reads
  `content_encoding` as `content-encoding`. `authorization` is not on this
  list only because REQ-COMMON-39 already holds it to one line.
- REQ-COMMON-40 (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST require
  the raw transcript bytes immediately before the committed range to be
  exactly `\r\nauthorization: Bearer `,
  and the raw transcript bytes immediately after it to be exactly `\r\n`.
  Necessity: this frames the committed range as one header line's value by
  construction, so the credential literal cannot be hidden inside another
  header's value, and a request with one honest `authorization` header
  cannot commit a range positioned somewhere else. Two fixed comparisons
  at known offsets replace a derived one.
- REQ-COMMON-39C (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST
  require the request direction to carry exactly one HTTP request with no
  body: exactly one head end (`\r\n\r\n`) across the concatenation of its
  revealed ranges, no revealed byte after it, and the last revealed range
  ending at the signed transcript length of REQ-COMMON-36. Necessity: the
  header rules above read the revealed bytes as one request's head; a second
  request after the first, or a body, would be bytes the platform parses
  that no rule here reads, and a header in it could carry the credential the
  platform honours instead of the committed one.
- REQ-COMMON-39D (upholds SP-EXCHANGE-01):
  For that same identity-session request, the Platform Verifier MUST require
  exactly one header line whose name, normalized as REQ-COMMON-39B
  normalizes, is `host`, and whose value, once the optional whitespace
  around it is removed, is exactly the authority the Platform Profile pins
  for that session. The Platform Verifier MUST compare that value over the
  raw revealed bytes, not the bytes REQ-COMMON-39 normalizes, so a value in
  another letter case is rejected. Necessity: the authority reaches the
  Platform Verifier as the TLS server identity the notary authenticated (REQ-COMMON-21); a
  `host` naming another authority asks a shared front end for a different
  backend than the one the profile pins, and a second `host` is a second
  answer to which one. The Canonical Runtime sends the authority as pinned,
  so comparing that one spelling refuses no request it makes.
- REQ-COMMON-19 (upholds SP-EXCHANGE-01):
  The Proving Circuit extracting a JSON string field from a document it
  holds whole, such as Google's signed ID Token payload, MUST receive the
  field's offset as a private input supplied by the prover; the circuit
  performs no search. The Proving Circuit MUST assert the full `"field":"`
  delimiter at that offset, the value bytes, the closing quote, and the
  following structural byte fixed by the profile. A Proving Circuit that
  opens a committed value instead, as the bearer-link circuit opens the X
  and GitHub id and handle (platform REQ-PLAT-32D, REQ-PLAT-52C), asserts no
  delimiter: the Platform Verifier frames that commitment by its revealed
  anchors, and the circuit checks the opened value under platform §2.1a.
- REQ-COMMON-19B (upholds SP-EXCHANGE-01):
  The Proving Circuit extracting a field under REQ-COMMON-19 MUST constrain
  the extracted value's charset to exclude the closing delimiter. The
  Proving Circuit MUST assert the whole match lies inside the authenticated
  payload length, not in prover-controlled padding.
  Necessity: without the charset bound a longer witnessed value extends the
  match into the neighboring field; without the bounds check a pattern can be
  planted in zero-padding.
- REQ-COMMON-19D (upholds SP-BIND-01, SP-FRESH-01):
  The Proving Circuit extracting an unsigned JSON integer from a document it
  holds whole, such as Google's `exp`, MUST assert the exact
  `"field":` delimiter, a canonical `0|[1-9][0-9]*` decimal value bounded by
  the profile's integer type, and the following structural byte fixed by the
  profile. The Proving Circuit checking a JSON boolean MUST assert the exact
  `"field":true` or `"field":false` literal required by the profile and its
  following structural byte. The Proving Circuit MUST keep both matches inside
  the authenticated payload length and reject quoted, signed, fractional,
  exponent, leading-zero, padded, or wrong-type alternatives. A committed X
  or GitHub id is not extracted under this rule: the bearer-link circuit
  checks it as the digits the platform sent under platform REQ-PLAT-06, so
  `0123` proves.
- REQ-COMMON-19E (upholds SP-BIND-01):
  The Platform Profile MUST fix, for each field it requires, the authenticated
  bytes that field is read from and the one algorithm that reads them. The
  Platform Profile MUST name exactly one role whose extraction of that field
  is authoritative. The Platform Profile MUST make the Proving Circuit
  authoritative where those bytes stay hidden, and the Platform Verifier
  authoritative where they are revealed to the Consumer Chain. The Platform
  Profile MUST make the Canonical Runtime authoritative only for a field no
  proof statement and no Consumer Chain component reads. The Canonical Runtime
  MAY repeat an extraction another role owns, over the same bytes by the same
  algorithm, for display and local checks. The Canonical Runtime MUST return
  that repeat only with the exact Submission whose bytes it read. The
  Canonical Runtime MUST discard and rederive the local identity fields if any
  proof, attestation, identity platform, Platform Ceremony Version, or other
  Submission field changes. The Canonical Runtime MUST NOT label those fields
  authoritative before the Consumer accepts that Submission; only
  the Consumer's result is authoritative.
  The Platform Profile MUST NOT let a
  proof statement or a Consumer Chain component depend on that repeat. A
  comparison performed on an already-extracted value is not an extraction, and
  the Platform Profile MAY assign it to a different role. Necessity: two
  authoritative extractions of one field are two answers, each side able to
  assume the other checked it; the Canonical Runtime's repeat is what lets the
  browser derive the identity the exact Submission asks the Consumer Chain
  to bind, so allowing the local identity fields and Submission to diverge
  would reopen the gap where the display names one account and the Submission
  binds another; and an
  authoritative extraction owned by a role that cannot see the
  bytes is a check nobody performs. The Google audience, extracted in circuit
  and compared on the Consumer Chain, is the ordinary case the comparison
  sentence allows.
- REQ-COMMON-19C (upholds SP-BIND-01, SP-EXCHANGE-01):
  The Proving Circuit extracting a field from an
  `application/x-www-form-urlencoded` request MUST assert that the match begins
  at byte zero or immediately after `&`, followed by the exact ASCII field
  name, `=`, the charset-constrained value, and then `&` or the authenticated
  body end. The circuit does not scan the rest of the body for duplicates;
  a profile relying on the platform for that property cites ASM-PROV-07.
  X and GitHub instead check their fully revealed bodies under REQ-PLAT-63
  and REQ-PLAT-61.
- REQ-COMMON-19A (upholds SP-EXCHANGE-01):
  The Platform Verifier extracting a field from revealed attestation bytes
  MUST reject a transcript in which the field's full delimiter matches at
  more than one position. Necessity: an authenticated response value the
  account holder influences, such as a display name, can embed a lookalike
  field.
- REQ-COMMON-19F (upholds SP-BIND-01, SP-EXCHANGE-01):
  The Platform Verifier reading a JSON field from revealed attestation bytes
  MUST first remove each maximal run of JSON whitespace bytes (`0x20`,
  `0x09`, `0x0a`, `0x0d`) whose immediately preceding or immediately
  following byte is a structural byte (`:`, `,`, `{`, `}`, `[`, `]`), and no
  other byte. For a value it reads from revealed bytes, the Platform
  Verifier MUST match the field's delimiter, read the value, and judge its
  terminator inside one revealed range, over the bytes that removal leaves
  of that range. A committed value is not read: the Platform Verifier
  locates its commitment by the anchors and terminator the Platform Profile
  names (platform REQ-PLAT-31, REQ-PLAT-51), the delimiter ending the
  revealed range before the commitment and the terminator in the revealed
  range after it, each judged over the bytes the removal leaves of its own
  range; GitHub's `,` or `}` after the `id` digits is one such terminator.
  The Platform Verifier MUST count the delimiter's positions under REQ-COMMON-19A over the concatenation of
  the revealed bytes of that direction after its REQ-COMMON-19G head end, in
  transcript order, after the same removal, so that a delimiter a range
  boundary splits is still counted. The
  Platform Verifier MUST NOT read a value from that concatenation. The
  Implementation MUST reveal a member as the transcript carries it, its JSON
  whitespace inside the revealed range at its offsets. The Implementation
  MUST NOT commit that whitespace with a bearer. Every compact delimiter this
  specification spells, such as `"login":"` or `"access_token":"`, names the
  member that removal leaves, not the bytes a platform must serve. The
  Proving Circuit is outside this rule: REQ-COMMON-19 and REQ-COMMON-19D fix
  what it asserts in a document it holds whole, and platform §2.1a what it
  checks in a value it opens. Necessity: a platform
  may pretty-print the response it serves for the media type a profile pins,
  and GitHub does for `/user`. Removing a run only where a structural byte
  bounds it leaves every reader one exact template and makes a member in any
  spelling the same member, so a second copy spelled with spaces is still the
  duplicate REQ-COMMON-19A rejects, while `123 456` still does not read as
  `123456`. Reading and counting want opposite things: a read that crossed a
  range boundary would let a prover assemble, from fragments the notary
  signed at unrelated offsets, a document that never crossed the wire, and a
  count that stopped at one range would miss a second delimiter the prover
  cut a boundary through. The concatenation can only over-count, which fails
  closed.
- REQ-COMMON-19G (upholds SP-BIND-01, SP-EXCHANGE-01):
  In every notarized response direction, the Implementation MUST reveal the
  13 bytes `HTTP/1.1 200 ` at offset zero as one range and the response's
  first `\r\n\r\n` as another. The Implementation MUST NOT reveal any other
  byte of the status line or header fields. The Platform Verifier MUST reject a response
  direction that reveals no range starting at offset zero, or whose range
  there does not begin with `HTTP/1.1 200 `. The Platform Verifier MUST take as the head end the
  earliest `\r\n\r\n` inside one revealed range, or inside revealed ranges
  that adjoin with no byte between them, at its transcript offset. The
  Platform Verifier MUST reject a response direction that reveals no head
  end. The Platform Verifier MUST
  reject a response whose anchor ranges of REQ-COMMON-18A start before that
  head end's last byte. The Platform Verifier MUST apply the count of
  REQ-COMMON-19A to the revealed bytes after that head end only. The Implementation MUST refuse to prove a response
  whose body, the bytes after the head end with the removal of REQ-COMMON-19F
  applied, holds a member's delimiter at other than one position, and a
  response whose `Transfer-Encoding` fields, read together and
  case-insensitively, name anything other than one `chunked`. Necessity: a
  status other than 200, an HTTP/1.0 status line or an interim `1xx` answer
  ahead of the 200 is not the response the profile names; a header field can
  carry bytes the account holder chose, so an anchor counts only in the body;
  a hidden byte before a revealed head end can only move the real head end
  earlier, so an anchor past the revealed one is in the body. The reason
  phrase is optional (RFC 9112) and header fields such as cookies and request
  identifiers stay committed, since every revealed byte is public on the
  Consumer Chain.
- REQ-COMMON-19H (upholds SP-EXCHANGE-01):
  The Verifier Governance Process MUST NOT register a Platform Verifier for a
  new Platform Profile, or for a change to a pinned request line, without a
  recorded review that the Identity Platform's response to that request holds
  no member under the profile's id or handle key other than the one the
  profile reads. Necessity: a nested member's delimiter inside a committed
  range is invisible to the count of REQ-COMMON-19A, so its absence rests on
  ASM-PROV-06, and this review is that assumption's evidence.
- REQ-COMMON-20 (upholds SP-EXCHANGE-01):
  The Proving Circuit MUST constrain every variable value it opens or
  extracts to the charset the profile states, including values that are never
  disclosed.
- REQ-COMMON-37 (upholds SP-EXCHANGE-01):
  The Proving Circuit MUST constrain an opened credential range sent in an
  HTTP header to contain no carriage-return and no line-feed byte, in
  addition to the charset REQ-COMMON-20 already applies. Necessity: the
  committed range is the only region no verifier can see, so a value
  containing CRLF could carry a second header inside it.

Endpoint proof inputs use these canonical byte strings: authority is the
lowercase ASCII TLS server DNS name with no trailing dot, method is the exact
uppercase HTTP method, and path is the origin-form path beginning with `/`
and containing no query. Launch profiles use TCP port 443.

Authority prevents a transcript from an attacker-controlled server from
substituting for the platform; path separates operations on the same server;
method separates operations with different HTTP semantics. All three are
authenticated by the attestation itself, so the Platform Verifier compares
them against its profile constants and no circuit compiles a platform endpoint
constant.

- REQ-COMMON-21 (upholds SP-BIND-01):
  The Notary Service MUST authenticate the TLS server identity of the
  session it observes. Necessity: the authentication happens where the notary
  holds the session, which is at observation; the verifying side holds no
  transcript.
- REQ-COMMON-21A (upholds SP-BIND-01):
  The Platform Verifier MUST compare the authenticated authority, and the
  method and path revealed in the request, byte for byte with the profile
  constants it pins.
- REQ-COMMON-21B (upholds SP-EXCHANGE-01):
  The Implementation MUST construct every notarized request with the media type fixed
  by the selected Platform Profile and, where used, the `redirect_uri` frozen
  by the Application for the ceremony. Neither value is a
  Consumer input. Necessity: media type selects the platform's request parser,
  while redirect URI is application delivery configuration rather than
  Consumer Chain identity authority.
- REQ-COMMON-21C (upholds SP-CLIENT-01):
  The Proving Circuit MUST NOT embed a deployment-configured value, including
  a client identifier, client secret, or `redirect_uri`, as a compiled
  constant. Necessity: a compiled deployment value fragments the verifying
  key per deployment.
- REQ-COMMON-22A (upholds SP-CLIENT-01):
  The Proving Circuit MUST NOT expose a client secret, or any value derived
  from one, as a public proof input.

Disclosure alone does not enforce decoded form semantics. GitHub pairs full
request disclosure with REQ-PLAT-61's canonical, complete five-field check,
and X with REQ-PLAT-63's; a hidden suffix or a second form field is rejected
by the Platform Verifier. Neither depends on ASM-PROV-07.

REQ-COMMON-22A prevents adding request credentials to the circuit's public
inputs. It does not forbid revealing an intentionally public application
credential in an attestation; that disclosure is fixed by the Platform Profile.

### 9.1 Attestation verification and its fee

An attestation is authenticated on the Consumer Chain, not inside the Proving
Circuit. The Notary Service takes attested data and its notary
signature and answers one question: is this attestation authentic. Verifying
is a metered service and carries a fixed fee. A Platform Profile whose
Attestation Count is zero performs none of this and pays nothing; every rule
below governs one attestation a profile does require.

- REQ-COMMON-41:
  The Platform Profile MUST fix the closed list of attestations it requires,
  naming each by the session it covers. Necessity: the number of Notary
  Service calls and the fee quotation of REQ-COMMON-06E both count
  attestations, and a profile leaving that list open fixes neither.
- REQ-COMMON-33 (upholds SP-EXCHANGE-01):
  The Notary Service MUST take the attested data and its notary
  signature and return exactly one accept-or-reject decision covering that
  signature over exactly those bytes. The Notary Service MUST NOT decide
  anything profile-specific. Necessity: the attested data carries the
  transcript lengths, the revealed ranges, and the range commitments inside
  the bytes the notary signed, so the signature is the whole binding to the
  session the notary observed; the verifying side holds no transcript and
  can compare the attested data against nothing.
- REQ-COMMON-33A (upholds SP-EXCHANGE-01):
  The Notary Service MUST reject a signature outside the notary keys it
  currently holds as trusted.
- REQ-COMMON-34:
  The Notary Service MUST charge one fixed Notary Fee
  for each verification. The Notary Service MUST reject a verification
  whose fee was not delivered. Necessity: verification is a metered service,
  and an unpaid verification is unmetered.
- REQ-COMMON-34A:
  The Consumer MUST forward the verification value of REQ-COMMON-05 in the
  Consumer Chain's native asset
  over the native value-transfer path its Chain Profile fixes. Necessity:
  cross-component interoperability without naming one execution environment's
  transfer mechanism.
- REQ-COMMON-34B:
  The Chain Profile MUST define that native value-transfer path and the unit
  the fee is denominated in. Necessity: the fee is unpayable without both.
- REQ-COMMON-34C:
  The Notary Fee MUST NOT vary with the attested content,
  the Transaction Author, the Fee Payer, or the Transaction Submitter.
  Necessity: a fee that varies by principal or content is selective
  censorship of a permissionless service.
- REQ-COMMON-34D:
  The Notary Service MUST expose its current fee for reading before a
  Submission is constructed. Necessity: a fee that cannot be read cannot be
  bounded.
- REQ-COMMON-34E:
  The Notary Service MUST reject a verification whose native value differs
  from its current fee. Necessity: the fee is Notary-Service-controlled state
  that can change between constructing a transaction and including it;
  rejecting a mismatch fails the transaction visibly rather than silently
  overcharging the Fee Payer, and leaves no overpayment to refund.
- REQ-COMMON-42:
  The Platform Verifier MUST deliver the fees of one Submission's attestation
  verifications so that they all take effect together or none of them does.
  The Platform Verifier MUST leave no fee delivered once it rejects the
  Submission. The Chain Profile MUST define the mechanism by which a rejected
  call leaves no value transferred and no state changed in its Consumer. Necessity: a profile verifying two attestations pays the first
  before it asks for the second, so a rejection at the second would otherwise
  keep a fee for work the Fee Payer never received.

Fee changes are a liveness dependency, not a soundness one: a raised fee
cannot forge or retarget evidence, but a fee raised without bound stops every
ceremony for that platform until governance selects another Notary
Service.

## 10. Evidence time

- REQ-COMMON-23:
  The Implementation MUST decode every verified timestamp as an integer Unix
  time in seconds bounded by an unsigned 64-bit integer. Necessity:
  cross-component interoperability of authenticated time.
- REQ-COMMON-24 (upholds SP-FRESH-01):
  The Implementation MUST reject a fractional, negative, overflowing, or
  textual timestamp.
- REQ-COMMON-25 (upholds SP-FRESH-01):
  The Implementation MUST take `metadataObservedAt` from the value the
  Platform Profile derives from its signed evidence time. The Implementation
  MUST NOT infer it from an HTTP `Date` header or a local clock.
- REQ-COMMON-25A (upholds SP-FRESH-01):
  The Consumer MUST update mutable metadata and its watermark only when
  `metadataObservedAt` is strictly newer than the stored watermark. The
  Consumer MUST leave both unchanged otherwise, including for equal evidence
  carrying conflicting metadata. The Consumer MUST complete an otherwise
  valid operation with a further authoritative effect even when the metadata
  is stale. The Consumer MUST reject stale evidence when the metadata write
  is its only authoritative effect. Necessity: such an operation would spend
  the Authorization Digest for no effect.
- REQ-COMMON-26 (upholds SP-FRESH-01):
  The Platform Verifier MUST derive `proofValidUntil` from the platform profile's
  authenticated validity input and any protocol parameter value that profile
  fixes. The Platform Verifier MUST reject a Submission where
  `Block Time >= proofValidUntil`.
- REQ-COMMON-27 (upholds SP-FRESH-01):
  The Platform Verifier MUST NOT accept a caller-supplied validity bound.
- REQ-COMMON-28 (upholds SP-FRESH-01):
  The Implementation MUST perform every timestamp addition and comparison with
  checked arithmetic before narrowing to an unsigned 64-bit integer.

## 11. Conformance

Roles: Canonical Runtime, Redirect Runtime, Proving Circuit, Proof Verifier,
Platform Verifier, Notary Service, Consumer. The
Implementation claiming a role MUST pass the vectors covering
the constructions that role implements.

- TEST-COMMON-01 (exercises REQ-COMMON-01, REQ-COMMON-01A, REQ-COMMON-01B, REQ-COMMON-01C, REQ-COMMON-01D, REQ-COMMON-01E, REQ-COMMON-01F, REQ-COMMON-02, REQ-COMMON-02A):
  The §5 digest vector reproduces `authorizationDigest` exactly.
- TEST-COMMON-02 (exercises REQ-COMMON-01A, REQ-COMMON-01F, REQ-COMMON-06A):
  A Submission carrying a foreign operation domain, or Authorized Transaction Data with trailing bytes, a noncanonical encoding,
  or an argument shape other than the transaction kind's exact format, is
  rejected.
- TEST-COMMON-02A (exercises REQ-COMMON-01C, REQ-COMMON-01D, REQ-COMMON-04):
  The Canonical Runtime takes no Consumer Chain input, and one Submission
  recomputes to the same digest on two Consumer Chains. A Consumer that
  commits a chain identifier in its Authorized Transaction Data accepts data
  naming its own chain and rejects data naming another, and no value in the
  Submission or the Authorized Transaction Data changes the identifier it
  compares against;
  the Consumer rejects a
  caller-substituted Block Time; and a Transaction Submitter that cannot satisfy
  the transaction kind's Transaction Author predicate.
- TEST-COMMON-02B (exercises REQ-COMMON-01B, REQ-COMMON-01F, REQ-COMMON-01G, REQ-COMMON-01I, REQ-COMMON-01J, REQ-COMMON-01K, REQ-COMMON-06A):
  The Chain Profile's Operation List vector (EVM: chain profiles §3.3) reproduces `transactionData` and
  `authorizationDigest` exactly. A Consumer owning `libid.bind-identity`,
  called by the vector's target, accepts the vector's Submission and binds
  the target. A second Consumer owning `libid.test.a` accepts the same
  Submission once after the first did and reads `data = 0xff`, and
  resubmitting it to either is rejected. The Submission verifies at the Platform
  Verifier of an existing `platformCeremonyVersion`; that claim of
  REQ-COMMON-01B is exercised only against a real Platform Verifier.
- TEST-COMMON-02C (exercises REQ-COMMON-01A, REQ-COMMON-01F, REQ-COMMON-01H, REQ-COMMON-01I, REQ-COMMON-01K):
  Each derived list of the Chain Profile's vector set (EVM: chain profiles §3.3) is rejected by the
  Consumer named with it. A Consumer owning `libid.test.b`, which has no
  entry in the vector, rejects the vector's Submission.
- TEST-COMMON-02E (exercises REQ-COMMON-01A, REQ-COMMON-01L, REQ-COMMON-01M, REQ-COMMON-01O):
  An Application composing an Operation List shows every entry, with its
  Consumer and effect, before the ceremony starts, and starts no ceremony
  for a list it has not shown, and composes no two entries one Consumer
  deployment would apply.
  An Application applying three entries, one of which another party spent
  first, applies the other two.
  Every `libid.` operation-domain string a Consumer fixes is in the §5
  operation domain table under that Consumer's protocol, and no string is
  listed twice. Verification: Application tests and inspection of the
  table.
- TEST-COMMON-02F (exercises REQ-COMMON-01N):
  A Consumer reports a digest as not recorded
  before it accepts the digest's Submission and as recorded after, to any
  reader.
- TEST-COMMON-03 (exercises REQ-COMMON-03, REQ-COMMON-03A):
  Resubmitting a recorded Authorization Digest is rejected.
- TEST-COMMON-04 (exercises REQ-COMMON-01B, REQ-COMMON-01E):
  Two ceremonies over identical Authorized Transaction Data yield distinct
  digests, and a digest carrying a foreign `platformCeremonyVersion` is
  rejected.
- TEST-COMMON-05 (exercises REQ-COMMON-07, REQ-COMMON-07A, REQ-COMMON-08, REQ-COMMON-10):
  The §6 serializer vector reproduces byte for byte. Under the canonical form
  grammar a lowercase escape, an escape of a passed-through byte or of the
  space, a truncated escape, a raw space or a raw delimiter in a value fails;
  a value whose escapes decode to bytes that are not UTF-8 passes, and no
  serializer input produces it.
- TEST-COMMON-06 (exercises REQ-COMMON-09, REQ-COMMON-11):
  A request carrying an appended caller parameter is rejected, and a redirected
  notarized request is abandoned.
- TEST-COMMON-07 (exercises REQ-COMMON-12, REQ-COMMON-15, REQ-COMMON-15A):
  The §7 PKCE vector reproduces `code_verifier` and `code_challenge` exactly;
  a token attestation that hides its `code_verifier` range is rejected; and a
  Submission whose `authorizationNonce` does not reproduce the revealed
  verifier from the Authorization Digest is rejected.
- TEST-COMMON-08 (exercises REQ-COMMON-14):
  No artifact, log, or platform parameter emitted before the token exchange
  completes contains the raw `authorizationNonce` of a PKCE profile.
  Verification: inspection of the emitted artifacts.
- TEST-COMMON-09 (exercises REQ-COMMON-16, REQ-COMMON-16A, REQ-COMMON-16B, REQ-COMMON-17, REQ-COMMON-17C, REQ-COMMON-22A):
  The Prover rejects locally parsed evidence carrying a client identifier
  other than the Application's frozen client, while a proof carrying a client
  identifier registered nowhere remains acceptable to the Platform Verifier.
  Every platform returns the identifier as exact bytes, never a digest, and a
  Submission whose supplied bytes its evidence does not authenticate is
  rejected. X and GitHub reject an empty identifier and every identifier byte
  outside `[A-Za-z0-9*._-]` rather than returning a form serialization.
- TEST-COMMON-10 (exercises REQ-COMMON-17A, REQ-COMMON-17B, REQ-COMMON-18, REQ-COMMON-18A, REQ-COMMON-19, REQ-COMMON-19A, REQ-COMMON-19B, REQ-COMMON-19C, REQ-COMMON-19E, REQ-COMMON-20):
  An authenticated JSON response carrying a second copy of a templated field
  in its revealed bytes is rejected; a transcript whose
  extraction delimiter matches at two positions in the revealed bytes is
  rejected; a witnessed value containing the closing delimiter, or a pattern
  placed in padding past the payload length, fails to prove; a form-field match
  not bounded by the body start or `&` and the next `&` or body end fails to
  prove; and a transcript whose ranges do not tile the profile layout is
  rejected. A profile naming two authoritative extractions of one field, or
  naming an authoritative extraction by a role that cannot see the bytes, is
  ineligible; a profile whose Canonical Runtime repeats an extraction the
  Platform Verifier owns, and one extracting a field in one role and comparing
  it in another, both stay eligible. Replacing any field of the exact
  Submission after deriving the local identity fields discards those fields
  and requires derivation from the replacement Submission. A profile whose
  Attestation Count is nonzero and which defines no attestation protocol,
  format, or required security properties is invalid. A destination chain
  cannot support it without selecting a compatible Notary Service. A profile
  whose Attestation Count is zero remains valid without either.
- TEST-COMMON-10A (exercises REQ-COMMON-19F, REQ-COMMON-19A):
  A revealed member spelled with each JSON whitespace byte, alone and as a
  run, between its name and its colon, between its colon and its value, and
  between its integer and its terminator, reads as the compact member, and
  its bytes are revealed at their transcript offsets; a second copy of the
  field spelled with whitespace is rejected as a duplicate; a byte JSON does
  not call whitespace, such as `0x0b`, in any of those positions is rejected;
  an integer with whitespace between its digits is rejected; a member whose
  whitespace an HTTP chunk boundary splits is not built as a layout; a
  committed GitHub `id` whose `,` or `}` sits in the revealed range after
  its commitment is located; a revealed field
  assembled from two revealed ranges, the member's opening in one and its
  value's tail in another, is rejected as absent, however the ranges are
  ordered; a second copy of the delimiter cut in two by a range boundary is
  rejected as a duplicate; and a bearer prefix whose whitespace is pushed
  into the committed range, so that the revealed prefix ends before the
  value's opening quote, is rejected.
- TEST-COMMON-10B (exercises REQ-COMMON-19G):
  A response revealing a 404 status, an HTTP/1.0 status line, an interim
  `100` ahead of the 200, or `HTTP/1.1 200` with no space after the code is
  rejected, and so is one whose status line is committed rather than revealed; a response with no head end is rejected; a member whose delimiter
  sits only in a header field is rejected as absent, and a copy in a header
  field beside one in the body is not a duplicate; a `\r\n\r\n` joined
  across a hidden gap is not a head end; a 200 with no reason phrase is
  accepted; the joined revealed bytes of an accepted response hold no byte of
  any header line or reason phrase; a `Transfer-Encoding` naming a coding
  ahead of `chunked`, or split across two fields, is rejected; a delimiter
  revealed only in a header field is not counted by the Platform Verifier.
- TEST-COMMON-10C (exercises REQ-COMMON-19H):
  Each registered Platform Verifier's profile and pinned request line has a
  recorded review finding no second member under its id or handle key in the
  platform's response. Verification: inspection of the governance record.
- TEST-COMMON-11 (exercises REQ-COMMON-21, REQ-COMMON-21A, REQ-COMMON-21B, REQ-COMMON-21C):
  The Platform Verifier rejects an authenticated foreign authority, method,
  or path. The request constructor refuses a media type or `redirect_uri`
  differing from the selected profile's media type or the Application's frozen
  redirect URI, respectively. One verifying key serves
  two deployments configured with different clients and redirect URIs.
- TEST-COMMON-12 (exercises REQ-COMMON-23, REQ-COMMON-24, REQ-COMMON-25):
  A fractional, negative, overflowing, or textual timestamp is rejected, and
  an evidence time taken from an HTTP `Date` header or a local clock rather
  than the platform-profile value is rejected.
- TEST-COMMON-13 (exercises REQ-COMMON-25A, REQ-COMMON-26, REQ-COMMON-27, REQ-COMMON-28):
  A Submission at or after `proofValidUntil` is rejected, a caller-supplied
  validity bound has no effect, and reverse-order older or equal-conflicting
  metadata does not change the newer stored metadata or watermark: an
  operation with a further authoritative effect succeeds, and a Consumer whose
  only effect is the metadata write rejects the Submission.
- TEST-COMMON-14 (exercises REQ-COMMON-30, REQ-COMMON-31):
  Each of two explicitly admitted application origins can complete its own
  authenticated live channel; an unadmitted origin is rejected. A pattern or
  `*` admits the origins specified by the popup transport rules without granting
  client ownership. A redirect request carrying
  a forwarding target cannot change either result. Callback privately carries
  the return only to the configured Prover; that Prover authenticates the same
  Application origin before credential use.
- TEST-COMMON-15 (exercises REQ-COMMON-29):
  Every redirect URI registered against each production client resolves to an
  origin the deployment controls. Verification: audit of the platform client
  configuration.
- TEST-COMMON-16 (exercises REQ-COMMON-05, REQ-COMMON-05A, REQ-COMMON-05B, REQ-COMMON-05C, REQ-COMMON-05D, REQ-COMMON-05E, REQ-COMMON-06, REQ-COMMON-06A, REQ-COMMON-06B, REQ-COMMON-06C, REQ-COMMON-06D, REQ-COMMON-06E):
  A platform and Verifier Version pair outside the Supported Version Set is
  rejected; a caller-supplied verifier address has no effect; two supported
  Verifier Versions of one platform both verify, and two implementing the same
  Platform Ceremony Version accept the same Submission Payload and produce the
  same digest, which the Consumer spends once; a payload naming a Platform
  Ceremony Version other than the one the selected verifier implements is
  rejected before any fee moves; a payload naming an operation domain other
  than the one the ceremony committed fails digest recomputation; a Consumer
  receiving a domain it does not own rejects the result; the Proof Verifier
  forwards the payload byte for byte and returns the result unchanged; a rejected verification returns no
  transaction data;
  an accepted verification returns the client identifier; the quotation covers the whole path and quotes one
  Notary Fee for each attestation the selected profile requires; a profile
  whose Attestation Count is zero quotes zero, reaches no Notary Service, and
  moves no value; and a call whose native value differs from the quoted value
  is rejected at every hop; the Proof Verifier's quoted value is the
  payload quotation of REQ-COMMON-06F.
- TEST-COMMON-16A (exercises REQ-COMMON-05, REQ-COMMON-06, REQ-COMMON-06D, REQ-COMMON-06E, REQ-COMMON-06F, REQ-COMMON-34A):
  A Consumer passes the payload quotation as the verification value.
  Within one transaction, once a payload is verified its payload quotation
  is zero, a call with zero value returns the first result without
  reaching the Platform Verifier, and a call with the full quotation is
  rejected. After another payload is verified, the first one's payload
  quotation is the full price again. At a zero quotation a first call
  verifies and a repeat returns the first result. Any value other than the
  payload quotation is rejected. The same payload behind another Platform
  Verifier quotes the full price. The quotation of REQ-COMMON-06E stays the
  full price throughout. A rejected verification is not kept, and a later
  transaction pays again.
- TEST-COMMON-17 (exercises REQ-COMMON-33, REQ-COMMON-34B, REQ-COMMON-33A, REQ-COMMON-34, REQ-COMMON-34A, REQ-COMMON-34C, REQ-COMMON-34D, REQ-COMMON-34E):
  At ledger verification, the trusted Notary Service rejects an attestation
  carrying a foreign notary signature; a
  verification whose fee was not delivered is rejected; the charged fee is
  identical across differing attested content, authors, payers, and
  submitters; the current fee is readable before the Submission is submitted; and a
  verification whose native value differs from the current fee is
  rejected.
- TEST-COMMON-18 (exercises REQ-COMMON-35, REQ-COMMON-36, REQ-COMMON-39, REQ-COMMON-39A, REQ-COMMON-39B, REQ-COMMON-39C, REQ-COMMON-39D, REQ-COMMON-40):
  An identity attestation whose ranges do not sum to the signed request
  transcript length, or whose ranges leave a gap or an overlap, is
  rejected; an attestation carrying no signed total transcript length for
  each direction is rejected; an attestation planting a second
  `authorization` header — literal, differing only by letter case such as
  `AuthoriZation: BEARER`, or padded with spaces or horizontal tabs after
  the colon — is rejected for a duplicate needle occurrence; a planted
  occurrence inside another header's value is not counted, because the
  needle is line-anchored; and an attestation whose committed range is not
  immediately preceded by `\r\nauthorization: Bearer ` and immediately
  followed by `\r\n` in the raw bytes is rejected. A second `authorization`
  header under another scheme, such as `Basic`, is rejected for a duplicate
  needle occurrence; a request carrying a header the profile does not list,
  such as `accept-encoding`, passes; a header whose name normalizes to
  `cookie`, `content-encoding`, `transfer-encoding`,
  `x-http-method-override`, `x-http-method` or `x-method-override` -- in
  another letter case, with `_` for `-`, or padded before the colon -- is
  rejected; and revealed request bytes carrying a bare line feed, a bare
  carriage return, or a line beginning with a space or a horizontal tab are
  rejected. A request direction carrying a second head end, a body, or a
  revealed byte after its head, or whose last revealed range ends before the
  signed length, is rejected; a request with no `host`, two, or one naming
  another authority, in any letter case, is rejected; and a `host` whose
  name differs only in letter case or padding before the colon, or whose
  value has spaces around it, passes, while one whose value differs from the
  pinned authority only in letter case, such as `API.X.COM`, is rejected.
  Every case above runs on
  an identity-session attestation. GitHub token requests instead pass the
  complete-disclosure and form checks in TEST-PLAT-12 and TEST-PLAT-14;
  the identity-header needle and bearer framing rules do not apply to them.
- TEST-COMMON-19 (exercises REQ-COMMON-37, REQ-COMMON-38, REQ-COMMON-44):
  An opened bearer containing a carriage-return or line-feed byte fails to
  prove, and an attestation whose range commitments use an algorithm other
  than the profile's pinned SHA-256 is rejected. The two notarized sessions
  of one ceremony carry different commitment values for the one bearer they
  both commit. Verification: inspection of the emitted attestations for the
  independent-blinder rule.
- TEST-COMMON-20 (exercises REQ-COMMON-02A, REQ-COMMON-02B, REQ-COMMON-02C):
  A Google proof whose Authorization Digest public input differs from the
  recomputed digest is rejected; an X or GitHub Submission binds the same
  digest through the revealed verifier of REQ-COMMON-15A while its proof
  carries no Authorization Digest public input, and a proof adding one is
  rejected; and a profile binding the digest by neither method is ineligible.
- TEST-COMMON-21 (exercises REQ-COMMON-41, REQ-COMMON-42):
  A profile publishing no attestation list is ineligible; a Submission on a
  zero-count profile is quoted nothing, charged nothing, and reaches no
  Notary Service; a Submission on a two-count profile is quoted two fees,
  and each verification of it is charged exactly two fees; and a Submission whose second attestation verification
  rejects leaves no fee delivered for the first.
- TEST-COMMON-22 (exercises REQ-COMMON-45):
  A Submission whose proof does not verify under the artifact selected for
  the Platform Verifier registered under its identity platform and Verifier
  Version is rejected; a proof verifying only under another platform's or
  another ceremony version's artifact is rejected; and a caller-supplied artifact, verifying key, or precomputed
  verification result changes no decision.
- TEST-COMMON-22A (exercises REQ-COMMON-45A):
  The Canonical Runtime makes every proof in the zero-knowledge proving
  mode, two proofs it makes of one witness differ, and a proof of the right
  statement made outside that mode is rejected.
- TEST-COMMON-23 (exercises REQ-COMMON-02, REQ-COMMON-46):
  The Platform Verifier recomputes the digest from the operation domain,
  nonce and transaction data it decoded and the ceremony version it
  implements, and the comparisons of REQ-COMMON-02A and
  REQ-COMMON-15A run against that value; changing any decoded digest input
  in the payload fails the binding check; a digest supplied in or beside the
  payload changes no decision; the Proof Verifier decodes nothing.

## 12. Security Considerations

This document enforces SP-BIND-01, SP-CLIENT-01, SP-EXCHANGE-01,
SP-FRESH-01, SP-REPLAY-01, and SP-PRIV-01 under the assumptions of §3.

Replay within one Consumer deployment is prevented by `authorizationNonce`
and REQ-COMMON-03. The digest binds no Consumer Chain, so each Consumer that
accepts its operation domain, or under an Operation List the domain of its
own entry (REQ-COMMON-01G), on any Consumer Chain, spends it once. A
Consumer whose effect is chain-specific commits and checks its chain under
REQ-COMMON-01C; under an Operation List, it commits the chain in its own
entry's `data`, since the list carries none. Replay across Platform Ceremony Versions is prevented by
`platformCeremonyVersion`. A version restated under new canonical Platform
Verifier addresses (platform REQ-PLAT-01A) has the same number, and the
digest binds no Platform Verifier address, so neither separates the two.
Platform REQ-PLAT-01A does: the restated statement must not accept a proof or
Submission Payload made for the previous one. The current restatement meets
that with different verification keys, so a proof made for one does not
verify under the other's. A payload may still decode under the other's
encoding; the proof check refuses it. A restatement that changed only
Platform Verifier rules would keep the circuit and its verification key,
and would have to meet REQ-PLAT-01A another way. The digest does not bind the Verifier Version, so
a proof is acceptable at every Verifier Version implementing its ceremony
version; REQ-COMMON-03 prevents replay among them. The digest does not prevent cross-deployment replay
because it binds no Consumer identifier. Every Consumer transaction
kind therefore defines an authorization predicate over the authenticated
Transaction Author and the proof-bound Authorized Transaction Data. A copied
proof creates no authority for a submitter that cannot satisfy that predicate.

An Operation List keeps these properties. Consent is exact: the digest
commits every entry's domain and `data`, so no entry can be added,
dropped, or changed without breaking the proof, and a Consumer applies only
the `data` its own entry carries. A list adds no replay beyond what
each entry's own domain already allows: a Consumer with no entry of its own
rejects the list (REQ-COMMON-01I), a Consumer with one spends the digest
once in its own set, and a chain-free entry, such as the bind entry that
platform TEST-PLAT-20E requires to carry no chain, is spendable on every
Consumer Chain as it would be alone. One entry cannot be read as another: a
Consumer selects exactly one entry, by its transaction kind's domain, from
bytes with one decoding, and an entry under `libid.operations` is no Consumer's
own (REQ-COMMON-01H, REQ-COMMON-01I, REQ-COMMON-01J). There is no downgrade: a list's digest
commits `libid.operations`, so no single-operation digest equals it, and
no Consumer assigns `libid.operations` to any transaction kind but applying
its own entry of a list (REQ-COMMON-01A, REQ-COMMON-06A). The entries are
not atomic, so each must stand on its own Consumer's authorization
predicate.

A list does not hide its entries. Every entry's domain and `data` is
public wherever any entry is submitted. The Application keeps out of a list
what must stay private or must not be applied first by someone else
(REQ-COMMON-01L).

Client binding rejects evidence issued to a client other than the one whose
ceremony the Canonical Runtime opened. The check is local: the Application
freezes its selected Bridge's client configuration, which may be shared with
other admitted Applications. The Consumer
authenticates the proof-bound transaction and Transaction Author instead; it
does not maintain an OAuth-client allowlist or admit applications on the
Consumer Chain.

Consent-screen phishing remains outside protocol enforcement. The Identity
Platform delivers a borrowed client's response only to that client's registered
redirect URI (ASM-PROV-01); Callback then applies the deployment's allowlist.
An unadmitted Application cannot receive the response through that flow, but
a shared deployment or `*` may deliberately admit an unrelated Application.
Such an Application, or one using its own client and redirect, can obtain
evidence from a ceremony the user approves; the proof-bound operation,
Transaction Author authentication, and any composition-owned transaction authorization
contain that case. The ceremony layer defines no extra confirmation page and
does not describe an Operation List's entries; the Application that
composes a list shows them (REQ-COMMON-01M). The
registered redirect URI list and the origins on it are therefore trust-bearing
configuration.

The verification path of §5.1 concentrates authority. A Consumer accepts the
Proof Verifier's decision, operation domain, and Authorized Transaction Data
without rechecking them, so a compromised Proof Verifier authorizes arbitrary
transactions at every Consumer at once; a compromised Platform Verifier does
the same for one platform and version; a compromised Notary Service accepts
attestations no notary signed, including readings that admit Google and
Telegram signing keys. Their selection is verifier governance, which
is therefore a trust root rather than configuration. The Notary Fees are a
liveness dependency only: they cannot forge evidence, but an unbounded fee
stops every ceremony for the platforms whose profiles carry attestations.
Google's and Telegram's profiles carry none, yet each reading that renews
their signing keys pays one Notary Fee
([platform profiles §3.4](platform-ceremonies.md#34-signing-key-lifecycle),
[§6a.3](platform-ceremonies.md#6a3-signing-keys)). An unpayable fee, like a
gap with no reading, therefore stops every Google or Telegram ceremony at most
30 days after the last reading of that platform's keys, and sooner once the
platform signs with a key the Google Key List or `TelegramJwtRoots` does not
trust.

The client identifier is published deliberately: a binding exists to be
read, and the client is discoverable from the identity platform. The id and
the handle are not published. A binding puts their nodes on the Consumer
Chain ([platform profiles §2.1](platform-ceremonies.md#21-canonical-platform-user-identifiers)),
and the handle appears in plaintext only once a transaction discloses it
(SP-PRIV-01). That is privacy by not disclosing, not secrecy:

- The tags are public, so anyone can hash a guessed handle, email address,
  or id and look it up (ASM-HASH-01). Whoever already knows an account can
  resolve it; that is what a node is for.
- GitHub ids are sequential, so a GitHub id node is in effect public:
  hashing every id up to the current maximum takes about a minute. X ids
  and Google `sub` values are larger but not secret, and every application
  a user signs in to with Google knows that user's `sub`.
- The X and GitHub attestations carry the length of every committed range,
  so the lengths of the id and the handle are public.
- A disclosure is permanent. Withdrawing a name clears the Consumer's
  state, but the transaction that carried the handle stays in history, and
  a refused transaction's calldata is public too.
- A duplicate identity field hidden behind a commitment cannot be detected,
  so which account a binding names rests on ASM-PROV-06. That is a limit
  on soundness, not on privacy.
- A binding's existence, platform, Transaction Author, and
  `metadataObservedAt` watermark are public; only the values are not.
- Any other transaction that names a handle as text, such as a payment
  addressed by handle rather than by node, discloses it as surely as a
  disclosure call, whoever sends it: the holder or a payer.
- Off-chain readers see what they are asked: a resolver, an RPC provider,
  or an ENS gateway given a handle in plaintext learns it.

GitHub's application credential is also public,
including in its revealed token request; knowing it does not authenticate the
presenter. The bearer, commitment openings, and transcript bytes outside a
profile's revealed ranges are withheld from published evidence.
For a PKCE profile, the raw `authorizationNonce` is withheld until the token
exchange completes, per REQ-COMMON-14. The Submission publishes it afterwards
as the same nonce already required to recompute the Authorization Digest,
which also lets the Platform Verifier recompute the revealed `code_verifier`
under REQ-COMMON-15A.

Input validation, denial of service, trust-anchor lifecycle, and browser
origin, storage, and credential boundaries are owned by the browser
specification. Per-platform failure behavior, transports, and trust roots are
owned by the [platform profiles](platform-ceremonies.md).

## 13. References

Normative: [RFC6749], [RFC7636], [RFC7519], [OIDC].

Informative: [RFC9700].
