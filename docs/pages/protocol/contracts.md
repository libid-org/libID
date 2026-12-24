---
title: The contracts and a binding's life
description: Which contracts take part in a binding, how a bind call becomes a binding, how a binding later moves, retires and names its holder, and what the contracts protect and assume.
---

On each chain, `IdentityRegistry` holds the bindings. It never checks
evidence itself: it asks the Proof Verifier, which hands the proof to the
Platform Verifier registered for its platform and version. Around the
registry, `HandleEscrow` holds value sent to a handle before anyone holds
it, and `HandleResolver` gives handles ENS names. Contract links show the
[`libid-contracts` v0.27.0](https://github.com/libid-org/libid-contracts/tree/v0.27.0)
release. Each function's arguments, events and errors are in the
[IdentityRegistry](/docs/reference/identity-registry/) and
[HandleEscrow](/docs/reference/handle-escrow/) references, and each chain's
addresses in [Addresses](/docs/reference/addresses/).

![1: you call bind on the IdentityRegistry, with the proof; it keeps which wallet holds which account. 2: it asks the CeremonyProofVerifier whether it is true, which picks the platform's verifier, one for each platform. 3: that one asks who signed: the NotaryService for X and GitHub, the key list for Google and Telegram. 4: the registry pays a fee, if any, to the fee receiver named in the call. Beside it, HandleResolver gives handles ENS names, and its gateway reads the registry; anyone can send money to a handle in the HandleEscrow, which asks the registry who holds it.](../diagrams/contracts.svg)
![1: you call bind on the IdentityRegistry, with the proof; it keeps which wallet holds which account. 2: it asks the CeremonyProofVerifier whether it is true, which picks the platform's verifier, one for each platform. 3: that one asks who signed: the NotaryService for X and GitHub, the key list for Google and Telegram. 4: the registry pays a fee, if any, to the fee receiver named in the call. Beside it, HandleResolver gives handles ENS names, and its gateway reads the registry; anyone can send money to a handle in the HandleEscrow, which asks the registry who holds it.](../diagrams/contracts.dark.svg)

## At a glance

| Contract | What it does | Its owner can |
| --- | --- | --- |
| `IdentityRegistry` | binds an id node and a handle node to the address a proof names; stores names; answers who holds what | select the Proof Verifier; upgrade |
| `CeremonyProofVerifier` | routes each proof to the Platform Verifier registered for its platform and version, at that verifier's price | register and remove Platform Verifiers; upgrade |
| Platform Verifiers | check one platform's proof, evidence and time, and return the digest's operation | select the Notary Service and circuit verifier and, for Google and Telegram, the key list; upgrade |
| `NotaryService` | accepts a notary attestation only under a trusted key, for one fee | add and remove notary keys, set the fee and its recipient; upgrade |
| `GoogleJwtRoots`, `TelegramJwtRoots` | list each issuer's signing keys from notarized readings | select the Notary Service; upgrade |
| `HandleEscrow` | pays value sent to a handle to its holder, or holds it until someone binds the handle and claims it | upgrade |
| `HandleResolver` | answers ENS names for handles through a signed gateway | set the gateway URLs and signers |

On every network one key owns every upgradeable contract above
([The owner key](/docs/security/whom-you-trust/#the-owner-key)). A Google or Telegram
verifier's owner picks its key list with `setJwtRoots`
([`OidcPlatformVerifierBase.sol:125`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L125)).

The owners' authority and what bounds it are in
[How libID protects a binding](/docs/protocol/protections/#the-contract-owners).

## A bind call

A holder sends `bind`, `bindPrivately` or `bindWithFeeCall` with the
Submission the ceremony produced
([platform ceremonies §2.1b](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
[`IdentityRegistry.sol:206`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L206)).
The registry then works in this order:

- **Verification, at its exact price.** The registry asks the Proof Verifier
  for the payload's quote and forwards exactly that value with the proof.
  Only the payload the Proof Verifier verified last in the same
  transaction, under the same Platform Verifier, costs nothing again
  ([REQ-PLAT-08Q](/specs/platform-ceremonies/#21c-the-bind-operation),
  [`IdentityRegistry.sol:283-287`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L283-L287),
  [`CeremonyProofVerifier.sol:124-131`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L124-L131)).
- **The bind operation.** The verified operation must be the registry's own,
  `libid.bind-identity`, alone or as one entry of an Operation List
  ([REQ-PLAT-08P](/specs/platform-ceremonies/#21c-the-bind-operation),
  [`IdentityRegistry.sol:289`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L289)).
- **The digest.** The registry spends the Authorization Digest, so one proof
  binds once
  ([`IdentityRegistry.sol:291-294`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L291-L294)).
- **The sender.** The operation's data must be exactly one encoded address,
  and it must be the sender's
  ([REQ-CHAIN-07](/specs/chain-profiles/#33-authorized-transaction-data),
  [`IdentityRegistry.sol:296-302`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L296-L302)).
- **The fee's terms.** `bind` and `bindPrivately` take the service fee as
  `(0, zero address)` or a nonzero amount with a receiver; `bindWithFeeCall`
  takes only a nonzero one. The fee is exactly the value sent above the
  quote
  ([`IdentityRegistry.sol:250`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L250),
  [`:304-309`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L304-L309)).
- **The nodes and the time.** The proof must return an id node, a handle
  node and an observation time
  ([`IdentityRegistry.sol:311-313`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L311-L313)).
  The observation time is the platform's evidence time less the profile's
  future allowance, so it never runs ahead of the block
  ([platform ceremonies §2.2](/specs/platform-ceremonies/#22-metadata-ordering-and-validity-ceilings)).
- **The handle, if the call discloses it.** A handle passed beside the
  proof is folded, hashed under the platform's tag, and must equal the
  proved handle node
  ([REQ-PLAT-08D](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:317-321`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L317-L321)).
- **The write.** Both nodes take the sender as their holder and the
  observation time as their watermark, the two nodes are paired, and
  `IdentityBound` logs the nodes, the platform and the time, never a
  plaintext id or handle
  ([REQ-PLAT-08I](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:323`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L323),
  [`:376-402`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L376-L402)).
- **The disclosure.** After the write, a disclosed handle is logged in
  `HandleRevealed`, and with `primary` it becomes the holder's name, so a
  log reader sees `IdentityBound` first
  ([`IdentityRegistry.sol:324-327`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L324-L327)).
- **The fee, last.** `bind` and `bindPrivately` transfer the fee to its
  receiver and revert if it refuses
  ([`IdentityRegistry.sol:333-338`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L333-L338)).
  `bindWithFeeCall` instead calls the receiver's `onBindFee` with the binder,
  the platform, the handle node and the digest, and reverts unless it
  answers with its selector
  ([`IdentityRegistry.sol:254-268`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L254-L268)).
  `ReferralSplitterV2` is one such receiver: it pays a share of the fee to
  a referring handle through the escrow and the rest to its treasury
  ([`ReferralSplitterV2.sol:192`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/referral/ReferralSplitterV2.sol#L192)).

A failed step reverts the whole call, so a refused bind leaves the digest
unspent.

## A binding's life

A binding is two records, one per node: who holds it and the watermark of
the proof that last wrote it. Short of an upgrade, every change comes from a
newer proof, sent by the wallet it names, or from a holder's own name calls.

![1: bind: the handle alice leads to wallet A, which can show it as its name, or take that back. 2: a newer proof from another wallet: alice moves to wallet B, and wallet A no longer shows it as its name. 3: the account now proves another handle: alice is retired and leads to nobody; money no longer goes there. 4: a newer proof of the old handle: whoever has it now can hold it again, here wallet C. An older proof never replaces a newer one.](../diagrams/binding-life.svg)
![1: bind: the handle alice leads to wallet A, which can show it as its name, or take that back. 2: a newer proof from another wallet: alice moves to wallet B, and wallet A no longer shows it as its name. 3: the account now proves another handle: alice is retired and leads to nobody; money no longer goes there. 4: a newer proof of the old handle: whoever has it now can hold it again, here wallet C. An older proof never replaces a newer one.](../diagrams/binding-life.dark.svg)

- **A newer proof replaces, an older one never does.** A write must be
  strictly newer than both nodes' watermarks
  ([REQ-PLAT-08I](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:382-383`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L382-L383)).
  The same account proved again from another wallet moves both nodes there;
  the old wallet's identity list loses the id
  ([`IdentityRegistry.sol:393-399`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L393-L399)).
- **A rename retires the old handle.** When an account proves a handle other
  than the one it last proved, the old handle node loses its holder and
  `HandleRetired` is logged, unless another account has proved that handle
  since. The retired node keeps its watermark, so evidence no newer than
  the last binding cannot claim it back
  ([REQ-PLAT-08I](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:406-415`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L406-L415)).
- **A name is one handle per wallet.** `publish` makes a handle the wallet
  holds its name, replacing any name on any platform; `reveal` only logs the
  handle; `unpublish` withdraws the name. None of them needs a new proof
  ([REQ-PLAT-08E, REQ-PLAT-08J](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:432-449`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L432-L449)).
- **A name leaves with its handle.** When a handle node moves to another
  wallet or retires, the previous holder's name is withdrawn if it was that
  handle
  ([REQ-PLAT-08J](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:387`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L387),
  [`:419-425`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L419-L425)),
  and a read of a name answers none once its wallet no longer holds the
  handle
  ([REQ-PLAT-08K](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [`IdentityRegistry.sol:525`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L525)).
- **Reads follow the current holder.** `resolveHandle`, `resolveId` and
  `identitiesOf` answer from the latest write, and `resolveHandleAndId`
  answers whether a handle and an id still go together
  ([REQ-PLAT-08O](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names),
  [Resolving](/docs/reference/identity-registry/#resolving)).
- **Removing a verifier strands no binding.** A binding does not belong to
  the proof that made it; an unsupported ceremony version is run again
  under a supported one
  ([REQ-COMMON-05B](/specs/ceremony-common/#51-verification-path),
  [`CeremonyProofVerifier.sol:148`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L148)).

## Value sent to a handle

`HandleEscrow` lets anyone send native value or a token to a handle. A
deposit to a handle that has a holder goes straight to that holder; only a
deposit to an unheld handle is escrowed
([`HandleEscrow.sol:198`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L198),
[`:210`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L210),
[`:230-236`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L230-L236)).

- **Only the current holder claims.** `claim` pays everything held for the
  node to a recipient its caller names, and only the address the registry
  shows as the node's holder at that moment may call it
  ([`HandleEscrow.sol:267`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L267)).
- **A sender can take back its own deposit after 30 days.** Each deposit
  sets its sender's refund time 30 days ahead; a claim ends the round and
  its refunds
  ([`HandleEscrow.sol:245`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L245),
  [`:302`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L302),
  [Refunds](/docs/reference/handle-escrow/#refunds)).

## What it protects

The registry's rules for the holder, the digest and the owners are in
[How libID protects a binding](/docs/protocol/protections/#the-user). This
page adds the ones a binding's life depends on:

- **The id never reaches the chain in plaintext.** The registry keys every
  binding on the two nodes, and its events carry nodes; handle text appears
  only in `HandleRevealed`, from a call that discloses it. The app builds
  that call, so it decides what is disclosed
  ([SP-PRIV-01](/specs/ceremony-common/#4-security-properties),
  [REQ-PLAT-03A, REQ-PLAT-08H, REQ-PLAT-08F](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names)).
- **A renamed account stops receiving under its old handle.** Retirement
  clears the old handle's holder, so a deposit or an ENS lookup made for it
  does not reach the renamed account
  ([REQ-PLAT-08I](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names)).
- **A name never shows a handle its wallet no longer holds**
  ([REQ-PLAT-08K](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names)).
- **The caller never picks the verifier.** The Proof Verifier uses only the
  verifier its owner registered for the platform and version, and refuses
  one registered under another platform
  ([REQ-COMMON-05A](/specs/ceremony-common/#51-verification-path),
  [`CeremonyProofVerifier.sol:153`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L153),
  [`:169`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L169)).
- **Value is exact.** Verification takes exactly its quote and the fee
  exactly its amount, so no path refunds or keeps a remainder
  ([REQ-COMMON-06D](/specs/ceremony-common/#51-verification-path),
  [REQ-PLAT-08Q](/specs/platform-ceremonies/#21c-the-bind-operation)).

## What it assumes

- **The verifiers are correct.** The Proof Verifier is the most concentrated
  trust root: every binding takes its decision from it, and it takes its
  own from the Platform Verifier registered for the platform and version.
  Nothing ties the nodes a Platform Verifier returns to its platform, and
  the registry caps no observation time, so a faulty verifier can write
  or move a binding of any platform, and one written with a far-future
  time stays until an upgrade; removing the verifier does not free it
  ([System model](/specs/#system-model-and-specification-ownership),
  [`IdentityRegistry.sol:376-386`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/identity/IdentityRegistry.sol#L376-L386),
  [`CeremonyProofVerifier.sol:152-153`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/CeremonyProofVerifier.sol#L152-L153)).
- **The chain reports the caller and the time.** The registry takes the
  immediate caller as the holder, and the Platform Verifiers bound the
  observation time by the block's timestamp
  ([`PlatformVerifierBase.sol:229`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L229),
  [REQ-CHAIN-05](/specs/chain-profiles/#31-transaction-author),
  [REQ-CHAIN-06](/specs/chain-profiles/#32-block-time)).
- **A node is not a secret.** Anyone who guesses an account's id or handle
  can hash it and find its binding
  ([Enforceable guarantees](/specs/#enforceable-guarantees-and-accepted-boundaries)).
- **A deposit through a contract is that contract's.** Whoever can make it
  call `refund` can take the deposit back
  ([`HandleEscrow.sol:24-27`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/escrow/HandleEscrow.sol#L24-L27)).

[How libID protects a binding](/docs/protocol/protections/#the-contract-owners)
says what bounds the owners if these fail.

## Further reading

- [Platform ceremonies §2.1b and §2.1c](/specs/platform-ceremonies/#21b-bindings-disclosure-and-names):
  bindings, disclosure, names and the bind operation.
- [Ceremony common §5.1](/specs/ceremony-common/#51-verification-path):
  the verification path and its prices.
- [Chain profiles §3](/specs/chain-profiles/#3-the-evm-chain-profile): the
  Transaction Author, Block Time and the transaction data on EVM chains.
- [ENS integration](/specs/ens-integration/): names for handles.
