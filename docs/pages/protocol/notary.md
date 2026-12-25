---
title: The notary
description: How a notary attests a user's X and GitHub sessions (zkTLS), how the chain checks its attestations, what it protects and what it assumes.
---

X and GitHub do not sign a token the chain can check. Instead, the ceremony
code makes two requests to the platform through a TLSNotary notary: the
token exchange and the identity request. The notary signs a record of each
session, and the chain checks those records. Contract links show the
`libid-contracts` v0.27.0 release.

![Your browser asks X or GitHub, trusted, twice, through the notary, trusted, which signs a record of each. 1: the first record is a code for an access token: the whole request is in the open, tied to the digest, and the token is sealed. 2: the second record says who this is: the request to the platform is in the open; the token, your id and your handle are sealed. Sealed means from the chain: in today's Proxy mode the notary itself sees what is inside. 3: your browser proves that both records hold the same token; out come two hashes, of your id and your handle. 4: your wallet sends records and proof. 5: on chain, the Notary Service checks that a trusted notary signed each record, for one fee each. 6: the verifier checks the platform, the request, the time, the digest and the proof.](../diagrams/notary-records.svg)
![Your browser asks X or GitHub, trusted, twice, through the notary, trusted, which signs a record of each. 1: the first record is a code for an access token: the whole request is in the open, tied to the digest, and the token is sealed. 2: the second record says who this is: the request to the platform is in the open; the token, your id and your handle are sealed. Sealed means from the chain: in today's Proxy mode the notary itself sees what is inside. 3: your browser proves that both records hold the same token; out come two hashes, of your id and your handle. 4: your wallet sends records and proof. 5: on chain, the Notary Service checks that a trusted notary signed each record, for one fee each. 6: the verifier checks the platform, the request, the time, the digest and the proof.](../diagrams/notary-records.dark.svg)

## What it does

- **Two sessions, two records.** The token session reveals the whole
  request, including `client_id` and `code_verifier`, and commits the
  returned access token. The identity session commits the access token, the
  account id and the handle. The notary signs each record with its time
  ([platform ceremonies §4.1](/specs/platform-ceremonies/#41-attested-data),
  [GitHub §6.3](/specs/platform-ceremonies/#63-browser-notarization)).
- **The proof links them.** The circuit opens the two token commitments,
  shows they hold the same token, and outputs the hashes of the id and the
  handle. The token and the commitment openings stay in the browser
  ([`TlsNotaryVerifierBase.sol:136`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L136)).
- **The chain checks each record.** The Notary Service accepts a record
  only under a notary key it holds as trusted, for one fixed fee per record;
  it decides nothing about the platform
  ([§9.1](/specs/ceremony-common/#91-attestation-verification-and-its-fee),
  [`NotaryService.sol:113`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L113),
  [`:128`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L128)).
  The caller sends exactly both fees to the Platform Verifier
  ([`TlsNotaryVerifierBase.sol:122`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L122)),
  which pays one fee to the Notary Service with each record it checks
  ([`PlatformVerifierBase.sol:188`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L188)).
- **The verifier reads the records itself.** It checks the platform host
  the notary saw, the exact request line and form fields, that every byte
  is either revealed or committed, and that the revealed `code_verifier`
  matches the digest it recomputed from the bind call
  ([`PlatformVerifierBase.sol:194`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L194),
  [`TlsNotaryVerifierBase.sol:172`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L172),
  [`:189`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L189)).

The same notary also signs readings of Google's and Telegram's published
signing keys; [platform ceremonies §3.4](/specs/platform-ceremonies/#34-signing-key-lifecycle)
covers those.

## What it protects

- **The sign-in belongs to this transaction.** The revealed `code_verifier`
  is derived from the digest, and the platform accepted it, so the record
  cannot be moved to another address or operation
  ([REQ-COMMON-15A](/specs/ceremony-common/#7-pkce-construction)).
- **The code was redeemed by this ceremony.** The token exchange redeems the
  code from this ceremony's redirect and no other
  ([SP-EXCHANGE-01](/specs/ceremony-common/#4-security-properties)).
- **The client is authenticated.** The client identifier the verifier
  returns is the `client_id` in the notarized request
  ([§8](/specs/ceremony-common/#8-client-binding)).
- **The token record expires.** It is accepted for one hour after the
  notary's time and at most five minutes ahead of the block; the identity
  record's own time is not checked. This stops replay of an honest record,
  not a compromised notary, which signs with the current time
  ([Protocol parameters](/specs/#protocol-parameters),
  [`TlsNotaryVerifierBase.sol:159`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/TlsNotaryVerifierBase.sol#L159),
  [`PlatformVerifierBase.sol:207-211`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/PlatformVerifierBase.sol#L207-L211)).
- **The token stays off chain.** The published proof hides the
  access token, the id and the handle behind commitments, and the token and
  the commitment openings go into no submission, log or published artifact
  ([REQ-PLAT-55](/specs/platform-ceremonies/#63-browser-notarization)). In
  Proxy mode the notary sees the token
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)). Only the hashes of the id and handle
  reach the chain, and the handle itself only from a bind call that
  discloses it
  ([the ceremony](/docs/protocol/ceremony/#what-it-protects)).
- **A fee change cannot forge evidence.** The fee is fixed per record,
  readable before a call, the same for every caller, and a call with the
  wrong value fails; a raised fee can only stop ceremonies
  ([§9.1](/specs/ceremony-common/#91-attestation-verification-and-its-fee)).

## What it assumes

- **The notary signs only what it observed**, with a true time, and its key
  cannot be forged
  ([ASM-NOTARY-01](/specs/ceremony-common/#3-assumptions)). A notary key that
  signs a false session can bind any X or GitHub account until the Notary
  Service removes it, and a false reading of Google's or Telegram's keys
  stays trusted up to 30 days
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)).
- **The path from the notary to the platform is not adversarial.** In the
  launch Proxy profile the notary connects to the pinned endpoint, and the
  platform sees the notary's address, not the user's. Session traffic, the
  access token included, passes through the notary
  ([platform ceremonies §4](/specs/platform-ceremonies/#4-browser-tlsnotary-launch-transport)).
- **The platform answers in its fixed format**, each field once where the
  profile expects it
  ([ASM-PROV-06](/specs/ceremony-common/#3-assumptions)).

## Keys and operation

- **Which keys count is public.** The Notary Service's owner adds or
  removes a trusted key with `setNotary`, and each change emits
  `NotaryTrustChanged(key, trusted)`, so anyone can list the trusted keys
  from the chain
  ([`NotaryService.sol:180`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/NotaryService.sol#L180)).
  With the Notary Service address from [Addresses](/docs/reference/addresses/),
  ask about one key, or list every change since the service was deployed:

  ```sh
  cast call <notary-service> "isTrustedNotary(address)(bool)" <key> --rpc-url <rpc>
  cast logs --address <notary-service> "NotaryTrustChanged(address indexed,bool)" \
    --from-block <deployment-block> --rpc-url <rpc>
  ```

  The log scan needs an RPC that serves logs over that whole range, such as
  an archive or keyed endpoint; many public endpoints refuse or cap it.
- **Who holds the key.** The notary is the one service whose key carries
  power over bindings. Its key is an AWS KMS key that only the notary
  service can use. Running the notary inside a TEE (a trusted execution
  environment) is planned, and so is spreading it across independent
  operators ([What you rely on](/docs/security/whom-you-trust/#what-you-rely-on)).
- **A compromised key is removed by its owner.** Nothing on chain detects
  it; once the owner removes the key, no record it signs counts.
- **No promise on retention.** The protocol does not promise that the
  notary keeps session traffic, the access token included, confidential or
  for any bounded time
  ([Security Considerations](/specs/platform-ceremonies/#9-security-considerations)).

[How libID protects a binding](/docs/protocol/protections/#the-notary) says
what bounds the notary if these fail.

## Further reading

- [Ceremony common §9](/specs/ceremony-common/#9-notarized-transcripts-and-attestation-verification):
  notarized transcripts and attestation verification.
- [Platform ceremonies §5](/specs/platform-ceremonies/#5-x-ceremony) and
  [§6](/specs/platform-ceremonies/#6-github-ceremony): the X and GitHub
  requests, ranges and checks.
