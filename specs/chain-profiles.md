---
title: Chain profiles
description: libID specification for how consumer chains authenticate transaction authors, supply block time, and encode authorized transaction data.
---

# Chain profiles

Part of the [libID protocol specification](libid.md).

## 1. Scope

This document holds one profile per family of Consumer Chains. [Common](ceremony-common.md)
§2 defines what a Chain Profile is, and REQ-COMMON-01D, REQ-COMMON-01F, and
REQ-COMMON-01H say what one owes. §2 below is what holds across every
profile; each later section answers those duties for one family. EVM chains
are §3; a family that authenticates, keeps time, or encodes differently —
Solana, Move — takes a section of its own here rather than a document of its
own.

A profile defines no ceremony construction. It says how a Consumer on one chain
authenticates its caller, reads its clock, and decodes the Authorized
Transaction Data a ceremony committed.

## 2. What every profile fixes

| duty | required by |
|---|---|
| how the chain authenticates the Transaction Author | REQ-COMMON-01D |
| how the chain supplies Block Time | REQ-COMMON-01D |
| how Authorized Transaction Data is encoded | REQ-COMMON-01F, REQ-COMMON-01H |

- REQ-CHAIN-01 (upholds SP-BIND-01):
  A Chain Profile MUST answer all three duties for exactly one family of
  Consumer Chains, and MUST leave none of them to an implementation.
  Necessity: the Application and the Consumer apply these answers
  independently, so an answer left open is two answers that disagree only
  as a transaction the Consumer rejects.

## 3. The EVM Chain Profile

An EVM Consumer Chain is one whose execution environment reports an EIP-155
chain identifier, a block timestamp, and an immediate caller to the Consumer.

### 3.1 Transaction Author

- REQ-CHAIN-05 (upholds SP-BIND-01):
  The Transaction Author is the account the execution environment reports as
  the Consumer's immediate caller. The Consumer MUST authenticate it from
  that report alone.
- REQ-CHAIN-05A (upholds SP-BIND-01):
  The Consumer MUST NOT read the Transaction Author from the account that
  originated and pays for the transaction. Necessity: that account is the
  Transaction Submitter of REQ-COMMON-04, which this profile does not
  authenticate as the same principal — anything reached through an
  intermediate would authorize under the submitter's identity rather than the
  caller's.

### 3.2 Block Time

- REQ-CHAIN-06 (upholds SP-FRESH-01):
  Block Time is the block timestamp the execution environment reports, in
  whole seconds, bounded by an unsigned 64-bit integer. The Consumer MUST
  read it from that environment and never from the Submission or the
  Authorized Transaction Data.

### 3.3 Authorized Transaction Data

- REQ-CHAIN-07 (upholds SP-BIND-01):
  Authorized Transaction Data is the EVM ABI encoding of the transaction
  kind's argument tuple. The Consumer's protocol fixes that tuple for each
  transaction kind it accepts, and the Consumer MUST decode with a strict
  decoder that accepts only the exact bytes `abi.encode` produces for the
  decoded tuple, rejecting trailing bytes, nonzero padding, any other
  noncanonical encoding, and any other argument shape (REQ-COMMON-01F).

- REQ-CHAIN-07A (upholds SP-BIND-01):
  Where it commits a chain identifier under REQ-COMMON-01C, the Consumer
  MUST commit the EIP-155 chain identifier and compare it with the one its
  execution environment reports.

An Operation List (common REQ-COMMON-01H) is:

```text
struct Operation { bytes32 domain; bytes data; }
transactionData = abi.encode(Operation[] entries)
```

The entries are in list order. Each `data` is the Authorized Transaction
Data its entry's domain fixes under REQ-CHAIN-07. After the word `0x20` and
the entry count `n` come `n` offsets, one per entry, counted from the word
after `n`. Each entry is then its `domain`, the word `0x40`, the length of
its `data`, and its `data` padded with zero bytes to a whole word.

- REQ-CHAIN-07B (upholds SP-BIND-01):
  The Consumer MUST reject an Operation List unless it is exactly the
  `abi.encode` of the entries it decodes to: the first word is `0x20`; the
  count `n` fits the bytes; each entry's offset is the position where the
  previous entry ends, the first one right after the `n` offsets; each
  entry's inner offset is `0x40`; each `data` length fits the bytes; the
  padding after each `data` is zero; and no byte follows the last entry.
  Necessity: Solidity's `abi.decode` follows offsets and ignores trailing
  bytes, so a list with aliased or gapped offsets, dirty padding, or bytes
  after it decodes to entries from other bytes, and the Application and
  every Consumer must read the same entries (common REQ-COMMON-01H).

An Application meets common REQ-COMMON-01O with a batch call that lets one
call fail without reverting the rest, or with a check of common
REQ-COMMON-01N in the same transaction before each call. It pays a shared
verification with `verify` on the Proof Verifier at its payload quotation,
immediately before the entries.

Conformance vector for an Operation List, with `platformCeremonyVersion =
1`, `authorizationNonce = 0x5555…5555`, and two entries: a bind entry
(platform §2.1c) for target `0x1111…1111`, and an entry under the test
domain `libid.test.a` whose `data` is the single byte `0xff`. The second
entry stands for another Consumer's entry. `transactionData` is 384 bytes,
shown one 32-byte word per line:

```text
operationDomain = 0x60b329d7366897b03545eb9f63f4a707253258ee2e1cd0ba3a8973aa4959e967  // libid.operations
entry 0 domain  = 0x4d59cd4487de0a5957f8c83addaac7a1238175aa5c29eeea2fbef57a8f5165ac  // libid.bind-identity
entry 0 data    = 0x0000000000000000000000001111111111111111111111111111111111111111  // abi.encode(target)
entry 1 domain  = 0x6b8fd3a153cb2bc403041d7ca7d029d031243d8143d49a248230df9dd07fb723  // libid.test.a
entry 1 data    = 0xff

transactionData =
  w0   0000000000000000000000000000000000000000000000000000000000000020  // offset of the array
  w1   0000000000000000000000000000000000000000000000000000000000000002  // entry count
  w2   0000000000000000000000000000000000000000000000000000000000000040  // offset of entry 0
  w3   00000000000000000000000000000000000000000000000000000000000000c0  // offset of entry 1
  w4   4d59cd4487de0a5957f8c83addaac7a1238175aa5c29eeea2fbef57a8f5165ac  // entry 0 domain
  w5   0000000000000000000000000000000000000000000000000000000000000040  // entry 0 offset of data
  w6   0000000000000000000000000000000000000000000000000000000000000020  // entry 0 data length
  w7   0000000000000000000000001111111111111111111111111111111111111111  // entry 0 data
  w8   6b8fd3a153cb2bc403041d7ca7d029d031243d8143d49a248230df9dd07fb723  // entry 1 domain
  w9   0000000000000000000000000000000000000000000000000000000000000040  // entry 1 offset of data
  w10  0000000000000000000000000000000000000000000000000000000000000001  // entry 1 data length
  w11  ff00000000000000000000000000000000000000000000000000000000000000  // entry 1 data, padded

authorizationPreimage = operationDomain || 0x0001 || authorizationNonce || 0x00000180 || transactionData
authorizationDigest   = 0x872d461409ba5b7731cc6aaf6abe7522b5f985d69ca66eb333e02e008e3ae496
```

A Consumer owning `libid.bind-identity`, called by the target, reads
`abi.encode(target)` from entry 0 and binds the target. A Consumer owning
`libid.test.a` reads `0xff` from entry 1. The list of entry 0 alone, under
the same version and nonce, has the digest
`0x36de6c95183d8017fd4cd613a64c0862ebf9272ff69c4d5261492d6905305fad`.

Each of these lists, derived from the vector, is canonical and is rejected
under common REQ-COMMON-01I by the Consumer named:

```text
two entries   w8 = entry 0 domain  // bind Consumer: two candidates
no entry      the vector itself    // Consumer owning libid.test.b
                (0x80b4f95cb6d89708133947b68dcfcfb49b7e1e55f8b96984b151e9c446e91a1f)
```

Each of these lists is rejected under REQ-CHAIN-07B by the bind Consumer:

```text
offset off by a word    w2 = 0x20, or w3 = 0xe0
aliased entry           w3 = 0x40              // abi.decode reads entry 0 twice
inner offset            w5 = 0x20
length past the end     w10 = 0x21
dirty padding           w11 = 0xff00…0001
count too large         w1 = 3
trailing byte           transactionData || 0x00
```

## 4. Conformance tests

- TEST-CHAIN-01 (exercises REQ-CHAIN-01):
  Every profile in this document answers all three duties of §2.
  Verification: inspection.
- TEST-CHAIN-04 (exercises REQ-CHAIN-05, REQ-CHAIN-05A):
  A Consumer reached through an intermediate account authorizes on that
  account and rejects a call that only the originating account's identity
  would satisfy.
- TEST-CHAIN-05 (exercises REQ-CHAIN-07, REQ-CHAIN-07B):
  Authorized Transaction Data carrying trailing bytes past its argument
  tuple is rejected, and so is a bind target word whose high 12 bytes are
  not zero. At a Consumer owning `libid.bind-identity`, each noncanonical
  list of §3.3 is rejected.
- TEST-CHAIN-06 (exercises REQ-CHAIN-07A):
  A Consumer that commits a chain identifier accepts Authorized Transaction
  Data naming the EIP-155 chain identifier its execution environment reports
  and rejects data naming another.
