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

### 3.4 WebWallet login and link data

The four `libid.webwallet.*` domains ([common](ceremony-common.md) §5,
operation domain table) share one Authorized Transaction Data tuple:

```text
data = abi.encode(uint256 chainId, address wallet, address submitter, bytes key, bytes32 policyHash)
```

| Domain string | What the entry does |
|---|---|
| `libid.webwallet.link-identity` | links the proven identity to `wallet` |
| `libid.webwallet.add-session` | adds `key` as a session of that identity at `wallet` |
| `libid.webwallet.remove-sessions` | ends every session of that identity at `wallet`, then adds `key` if there is one |
| `libid.webwallet.release-identity` | takes that identity off `wallet`, which cannot or will not do it (REQ-CHAIN-07K) |

`wallet` is the WebWallet the entry acts on, and its Transaction Author at
`WalletRegistry` (REQ-CHAIN-05). A release has no wallet to call for it: its
Transaction Author is `submitter`, and `wallet` is the address it takes the
identity off. `policyHash` is the hash of the session policy the wallet
applies to `key`, and zero when `key` is empty. For
`libid.webwallet.link-identity`, `submitter` is `wallet`: the wallet links
only through its own call (REQ-CHAIN-07O). An `add-session` entry may leave
both addresses zero (REQ-CHAIN-07F).

`key` is the session key to add, empty for a link, a release, or a removal
that adds none. It has the form of an ERC-7913 signer: a 20-byte address, or
the 20-byte address of a verifier contract followed by the key that contract
checks. For a 20-byte address, a WebWallet takes only an ECDSA signature,
never one checked through ERC-1271, so the address of a contract wallet
cannot sign. A WebWallet rejects a key shorter than 20 bytes
(REQ-CHAIN-07O).

The hash of a session policy is:

```text
policyHash = keccak256(abi.encode(uint48 validAfter, uint48 validUntil, bool admin, uint8 signers, bytes32 rulesHash))
rulesHash  = keccak256(abi.encode(bytes32 scopeRoot, bytes32 domainsRoot, bytes32 paymastersRoot, Allowance[] allowances))
Allowance  = (address token, uint128 amount, uint48 period)
```

`allowances` is in strictly ascending order of `token`; a WebWallet rejects a
policy in another order. What each field permits is in libID-contracts
`solidity/contracts/wallet/README.md`, "Sessions".

An entry acts on `wallet` on its own chain only, and the wallet's sessions
on other chains stay. To remove sessions, the client submits a
`libid.webwallet.remove-sessions` entry on every Consumer Chain where the
identity's record has a wallet (§3.5), not only the chain in use; each entry
names the wallet of its chain. One list can carry them all (REQ-CHAIN-07E).

- REQ-CHAIN-07C (upholds SP-BIND-01, SP-REPLAY-01):
  The WebWallet MUST pass its own immediate caller to `WalletRegistry` as
  the submitter. For a release, the submitter is the immediate caller of
  `WalletRegistry`. `WalletRegistry` MUST reject the entry unless
  `submitter` is not zero and equals that submitter; REQ-CHAIN-07F makes one
  exception, for an entry that names no wallet. Neither may read the
  submitter from a forwarded-sender convention such as ERC-2771.
  `WalletRegistry` MUST reject an entry whose `key` is empty and
  `policyHash` is not zero, or whose `key` is not empty and `policyHash`
  differs from the hash of the policy the wallet applies to `key`.
  Necessity: an entry's `data` is public once submitted (common §5), so
  without the submitter anyone could copy a login out of a signed batch and
  apply it alone, or choose which of two entries is applied first; and
  without the policy hash the user could consent to one policy and get
  another.
- REQ-CHAIN-07D (upholds SP-BIND-01):
  Where the Application names a `submitter`, it MUST name an address that
  only its holder can call through: the wallet itself, an externally owned
  account, or a contract that makes the call only on its holder's
  authority. The Application MUST NOT name a public multicall or any
  contract that relays calls from any caller. The rule binds the Application
  operator, as platform REQ-PLAT-03A does. Necessity: a contract that relays
  any caller makes every caller the submitter.
- REQ-CHAIN-07E (upholds SP-BIND-01, SP-REPLAY-01):
  `WalletRegistry` selects its own entry of an Operation List by chain, as
  an exception to common REQ-COMMON-01I. Its candidates are the entries
  under the domain of the operation it applies. It MUST reject the list
  unless exactly one candidate's `chainId` is its own chain; that candidate
  is its own entry. It reads the first word of each candidate's `data` to
  find it, as an exception to common REQ-COMMON-01J. The Application MAY
  place one entry under the `libid.webwallet.*` domains for each Consumer
  Chain, except a release (REQ-CHAIN-07K), as an exception to common
  REQ-COMMON-01L, and MUST NOT place two that name the same chain, under one
  domain or under two. Necessity: one ceremony can log one identity into its
  wallets on several chains, and each `WalletRegistry` deployment applies
  only the entry for its own chain.
- REQ-CHAIN-07F (upholds SP-BIND-01, SP-REPLAY-01):
  An entry under `libid.webwallet.add-session` names no wallet when its
  `key` is not empty and its `wallet` and `submitter` are both zero.
  `WalletRegistry` MUST read both addresses of such an entry as the
  identity's current wallet (§3.5), taken before the entry changes anything,
  and apply every other rule to the entry so read. `WalletRegistry` MUST
  reject any other entry whose `wallet` or `submitter` is zero.
  Necessity: an Application that asks for a login before it knows who signs
  in cannot name the wallet. Read as one address, the two words leave the
  current wallet as the only account that can apply the entry, and only
  through its own call; a zero `submitter` beside a named wallet would let
  anyone submit it. Every other operation changes which wallet the identity
  has, or ends sessions there, so its entry names the wallet.

An entry that names no wallet still commits its chain, its key, and its
policy. It never moves an identity from one wallet to another: the wallet it
is read as naming is the one the identity already has. That wallet can still
reject it: an EIP-7702 account that never had a session does, by the
first-session rule of REQ-CHAIN-07O.

- REQ-CHAIN-07O (upholds SP-BIND-01):
  A WebWallet MUST itself reject the following, which `WalletRegistry`
  accepts from a contract that passes them on:
  - a link that is not the wallet's own call, and a link whose `key` is not
    empty;
  - an `add-session` whose `key` is empty;
  - a session `key` of 1 to 19 bytes;
  - an `add-session` or a `remove-sessions` of an identity the wallet does
    not link;
  - an `add-session`, or a `remove-sessions` with a key, while the wallet
    has never had a session, except under the **first-session rule**: a
    factory wallet takes its first session from an `add-session` of its
    genesis identity, with an admin policy, in a signed batch of its own,
    before any call of the batch that is not an `add-session`.

  A WebWallet that rejects an entry MUST leave its digest unspent and the
  identity's record (§3.5) as it was. A WebWallet MAY reject more, such as a
  login from an Application its owner did not list. Necessity:
  `WalletRegistry` applies an entry for any contract that calls it, and does
  not know which identities that contract links or which sessions it has. A
  key shorter than an address names no signer, so its session could never
  sign. Whoever adds a wallet's first session controls the wallet, so only
  the identity its address derives from can; and since a session must sign
  the batch, nobody can put a login copied from it into a batch of their
  own.

An EIP-7702 account has no genesis identity, so no login gives it a first
session: the account's own key adds that one.

Conformance vector, on chain 8453, wallet `0x…1234`, submitter `0x…5678`:

```text
libid.webwallet.link-identity    = 0xb76778e70fe9491d05f3d66a477c7f1cb97c40b477b88d0c00442e80bcc4e15c
libid.webwallet.add-session      = 0xadc0929729a450db24efd5992bbc0f04693c7d8e9d706da31c8cca0a429d1d59
libid.webwallet.remove-sessions  = 0x7cabdd831000d819c7b2ae4f79b4d6b566aa21992764e735f944b1459cb43c1b
libid.webwallet.release-identity = 0x3d75475ea1de00ebfe0f2cea521a20e22a7c789c468d40ea495d2eef5ad5b161

policy: validAfter 10, validUntil 20, admin false, signers 2,
        scopeRoot = keccak256("s"), domainsRoot = keccak256("d"), paymastersRoot = keccak256("p"),
        one allowance: token 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, amount 10^18, period 86400
  rulesHash  = 0x91a60d66d4b51055570ae803ab60eeb97f5719221a31686eb83fba2cd2169b20
  policyHash = 0xc51a04460ba256d1efcef52fde677904487eed95b705a198c65d40178196f7e8

keyed: key = 0x1234, policyHash = 0xc51a04460ba256d1efcef52fde677904487eed95b705a198c65d40178196f7e8
  w0  0000000000000000000000000000000000000000000000000000000000002105  // chainId
  w1  0000000000000000000000000000000000000000000000000000000000001234  // wallet
  w2  0000000000000000000000000000000000000000000000000000000000005678  // submitter
  w3  00000000000000000000000000000000000000000000000000000000000000a0  // offset of key
  w4  c51a04460ba256d1efcef52fde677904487eed95b705a198c65d40178196f7e8  // policyHash
  w5  0000000000000000000000000000000000000000000000000000000000000002  // key length
  w6  1234000000000000000000000000000000000000000000000000000000000000  // key

keyless: key empty, policyHash = 0
  w0  0000000000000000000000000000000000000000000000000000000000002105
  w1  0000000000000000000000000000000000000000000000000000000000001234
  w2  0000000000000000000000000000000000000000000000000000000000005678
  w3  00000000000000000000000000000000000000000000000000000000000000a0
  w4  0000000000000000000000000000000000000000000000000000000000000000
  w5  0000000000000000000000000000000000000000000000000000000000000000
```

The 2-byte key keeps the vector short. `WalletRegistry` takes it; a
WebWallet rejects it (REQ-CHAIN-07O). The same vector is in libID-contracts
`solidity/contracts/wallet/test/fixtures/direct-execute-vector.json`.

Two more forms derive from it:

```text
names no wallet   keyed with w1 = w2 = 0, under libid.webwallet.add-session
release           keyless, under libid.webwallet.release-identity:
                    0x…5678 takes the identity off 0x…1234
```

Each of these entries, derived from the vector, is one that REQ-CHAIN-07F
rejects:

```text
one zero address   keyed with w1 = 0, or with w2 = 0, under libid.webwallet.add-session
no key             keyless with w1 = w2 = 0, under any of the four domains
other domain       keyed with w1 = w2 = 0, under libid.webwallet.remove-sessions
```

### 3.5 One wallet for each identity

An identity here is a platform and an id node
([platform ceremonies](platform-ceremonies.md) §2.1b). `WalletRegistry` keeps
one **wallet record** for each identity: a wallet, or none, and a time, zero
at first. The record is for its own Consumer Chain only.

A **factory wallet** is a WebWallet deployed by the wallet factory that
`WalletRegistry` names. The factory derives its address from one identity,
the wallet's **genesis identity**, and a salt, and the wallet links that
identity from its creation. An identity's **current
wallet** is the wallet in its record, or, when the record has none, the
address of its factory wallet at salt 0, deployed or not.

- REQ-CHAIN-07G (upholds SP-BIND-01):
  `WalletRegistry` MUST change the wallet in a record only as the table
  below and REQ-CHAIN-07K say, and MUST reject an entry where the table says
  "rejected". `W` is the immediate caller. `WalletRegistry` MUST let anyone
  read an identity's current wallet. `WalletRegistry` MUST NOT change its
  wallet factory once it has one.

  | `W` submits | the record has no wallet | it has `W` | it has another wallet |
  |---|---|---|---|
  | `link-identity` | becomes `W` | stays | rejected |
  | `add-session` | becomes `W` if `W` is a factory wallet of the identity, else rejected | stays | becomes `W` if both are factory wallets of the identity, else rejected |
  | `remove-sessions`, with or without a key | rejected | stays | rejected |
  | the clearing call of REQ-CHAIN-07I | no effect | cleared | no effect |

  The table says what `WalletRegistry` does; the wallet can still reject the
  entry (REQ-CHAIN-07O). Necessity: a login names an identity, so it can
  find a wallet only if the identity has one; and since only the wallet in
  the record takes a removal, a person knows where to send one. A login
  moves an identity only between its own factory wallets, which is the way
  out of a lost one: their addresses derive from the identity, so no other
  account can take over a record that has a wallet. Another factory would
  change the current wallet of every identity whose record has none.
- REQ-CHAIN-07H (upholds SP-BIND-01):
  `WalletRegistry` MUST take an address as a factory wallet of an identity
  only when a contract there states that identity and a salt, and the
  factory derives the same address from the two. An address without code, or
  one that fails or answers in another shape, is no factory wallet.
  `WalletRegistry` MUST NOT accept a release because its caller supplied too
  little gas for this check. It MAY reject a login for that reason; the same
  login passes again with more gas. `WalletRegistry` MAY limit the gas of
  this check. Every release of the wallet MUST answer within that limit on
  every chain it runs on. Necessity: a link can put any contract in a
  record, so what that contract states proves nothing, and its failure must
  not stop the release that takes the identity off it; one that burns its
  gas would make that release dear, and a wallet that needs more than the
  limit would count as no factory wallet; and a submitter who could make the
  check fail would release an identity from a factory wallet
  (REQ-CHAIN-07K).
- REQ-CHAIN-07I (upholds SP-BIND-01):
  `WalletRegistry` MUST offer a call, without a proof, that clears the
  wallet of a record when that wallet is the caller, and that does nothing
  and does not fail otherwise. A WebWallet MUST make this call in the same
  transaction when it unlinks one identity, by its own operation or by a
  removal without a key. Such a removal unlinks the identity unless it is
  the wallet's genesis identity. A WebWallet MUST NOT let any batch or
  session call `WalletRegistry`. Necessity: an identity the wallet no longer
  links would otherwise stay in its record and could enter no other wallet;
  and a batch that reached `WalletRegistry` could put the wallet in a record
  without a link, or clear the record and keep the sessions.
- REQ-CHAIN-07J (upholds SP-BIND-01, SP-FRESH-01):
  An entry is newer than a record when its claim's `metadataObservedAt` is
  strictly greater than the record's time. `WalletRegistry` MUST reject an
  entry that is not newer where the table below says "must be newer", MUST
  set the record's time to that `metadataObservedAt` where it says "set",
  and MUST leave the time as it is otherwise. A record that loses its wallet
  keeps a time.

  | Accepted operation | must be newer | the record's time |
  |---|---|---|
  | `link-identity` or `add-session` that changes the record's wallet | yes | set |
  | `link-identity` at the record's wallet | no | stays |
  | `add-session` at the record's wallet | yes | stays |
  | `remove-sessions`, with or without a key | yes | set |
  | `release-identity` (REQ-CHAIN-07K) | yes | set |
  | the clearing call of REQ-CHAIN-07I | it carries no proof | stays |

  Necessity: an owner answers a login they were tricked into with a removal
  or a release, and neither would hold if a login or link made before it
  could still be applied after it. A session added at the record's wallet
  leaves the time, so the logins of two devices land there in either order.
  A login that puts its wallet in the record, such as an identity's first,
  sets the time: one that is not newer is rejected after it, and that device
  logs in again. The record's wallet is authority, not mutable metadata, so
  common REQ-COMMON-25A does not ask `WalletRegistry` to complete an entry
  that is not newer.
- REQ-CHAIN-07K (upholds SP-BIND-01, SP-REPLAY-01):
  `WalletRegistry` MUST apply a release only in a call its `submitter` makes
  to it directly, and MUST reject an entry under
  `libid.webwallet.release-identity` in any operation a wallet asks for.
  `WalletRegistry` MUST reject a release unless `wallet` is the wallet in
  the identity's record and `key` is empty. `WalletRegistry` MUST reject a
  release when the record has no wallet, or has a factory wallet of any
  identity. On accepting one, it MUST clear the record's wallet. The
  Application MUST put a release entry alone: under its own domain, or as
  the only entry of its Operation List. Necessity: a link can put in the
  record a contract that is no WebWallet, or an account that stops being
  one, and no removal there clears it. That contract sees the release before
  it lands. If it could ask for the same operation, or apply another entry
  of the list for that chain, it would spend the digest first; and an entry
  under `libid.bind-wallet` would bind the identity to it (§3.6). A factory
  wallet accepts a removal, which also ends the identity's sessions; a
  release would leave them.

What is guaranteed is one recorded wallet, not one wallet with sessions. The
sessions a wallet has are its own, and they still sign there after:

- a login that moves the identity to another of its factory wallets;
- a release of the identity from an EIP-7702 account that still links it;
- the clearing call, made by the key of such an account outside its wallet.

`WalletRegistry` then rejects a removal at that wallet. So a person who wants
those sessions gone removes them first, while the record still has the
wallet. Afterwards, a newer login that names the old factory wallet can move
the identity back, and a removal there can follow it; at an EIP-7702 account,
the account's key can unlink the identity. A release is for a contract where
a removal does not work.

An EIP-7702 account that starts over drops all its links and sessions at once
and leaves the records as they are. Where the tables above say "stays" for a
login or a removal at that account, the account itself rejects it until it
links the identity again, and a login also until its key has added a first
session (REQ-CHAIN-07O). A new link at that account, or a release, puts such
a record right.

### 3.6 Binding a handle to the identity's wallet

`libid.bind-wallet` is a second transaction kind of the bind calls of
[platform ceremonies](platform-ceremonies.md) §2.1b: on one Consumer Chain,
it binds the proven identity to its current wallet there, whichever that is.
Its Authorized Transaction Data names the chain and the `WalletRegistry`
that says so:

```text
data = abi.encode(uint256 chainId, address walletRegistry)
```

- REQ-CHAIN-07L (upholds SP-BIND-01, SP-REPLAY-01):
  A Consumer that owns `libid.bind-identity` and is configured with a
  `WalletRegistry` MUST also accept a bind call under `libid.bind-wallet`,
  as an exception to platform REQ-PLAT-08P. The Consumer MUST reject the
  call unless `chainId` is its own chain (REQ-CHAIN-07A) and
  `walletRegistry` is the address it is configured with; without one, it
  MUST reject every such call. The Consumer MUST take as the target the
  identity's current wallet, read from that `WalletRegistry` in the same
  call, and MUST reject the call unless the Transaction Author is the
  target. The Consumer MUST reject the call when the id node has an owner
  other than the Transaction Author. Every other rule of a bind call applies
  unchanged. Necessity: an Application that asks for a login before it knows
  who signs in cannot name the target. An identity can have a different
  wallet on each chain, and they can have different controllers, so a proof
  for one chain must not bind on another (common REQ-COMMON-01C). The
  address in the data keeps a Consumer configured with another registry from
  choosing another target. An id node that has an owner moves only under an
  entry that names the new address, so a wallet that entered the record by a
  link the user was tricked into cannot take an identity that is bound.
- REQ-CHAIN-07M (upholds SP-BIND-01, SP-REPLAY-01):
  In an Operation List, the candidates of a bind call are the entries under
  `libid.bind-identity`, and the entries under `libid.bind-wallet` whose
  `data` starts with the Consumer's own chain identifier, as an exception to
  common REQ-COMMON-01I. The Consumer reads that first word to find them, as
  an exception to common REQ-COMMON-01J. The Consumer MUST reject the list
  unless it holds exactly one candidate. The Application MAY place one entry
  under `libid.bind-wallet` for each Consumer Chain, as an exception to
  common REQ-COMMON-01L. The Application MUST NOT place two that name the
  same chain. An entry under `libid.bind-identity` names no chain, so it is
  a candidate on every chain, and a list that also has an entry under
  `libid.bind-wallet` is rejected on the chain that entry names. Necessity:
  one login can bind an identity on several chains, and each Consumer
  applies only the entry for its own. Two candidates would bind the same
  identity and spend the same digest, so whoever submits first would choose
  between them.
- REQ-CHAIN-07N (upholds SP-BIND-01):
  Before the Application gives any other party a Submission with an entry
  that names no wallet (REQ-CHAIN-07F) or an entry under
  `libid.bind-wallet`, it MUST read the identity's current wallet on every
  Consumer Chain that such an entry names, not only on the one where the
  Submission is used first. The Application MUST NOT give the Submission to
  any other party unless it has read each of these wallets, and each is the
  identity's factory wallet at salt 0 on its chain, or one the user confirms
  as theirs.

  The Application MUST NOT place an entry under `libid.bind-wallet` beside
  an entry for the same chain that is under `libid.webwallet.link-identity`
  or `libid.webwallet.remove-sessions`, or that is under
  `libid.webwallet.add-session` and names a wallet other than the identity's
  current one there. The Application MUST NOT give any other party a
  Submission that has such a pair. To bind to the wallet that the link or
  the login names, the Application names it under `libid.bind-identity`.
  After a removal, it binds in a second ceremony, once the removal has
  landed. The sessions that the removal ends can also use an entry under
  `libid.bind-identity` that names their wallet, so common REQ-COMMON-01L
  keeps that one out of the list too.

  These rules bind the Application operator, as platform REQ-PLAT-03A does.
  Necessity: what the user approved before the ceremony (common
  REQ-COMMON-01M) could not name the wallet, a link the user was tricked
  into can have made it someone else's, and no Consumer can tell. The first
  use on one chain makes every entry public, so the current wallet on each
  other chain can use its own at once. An entry under `libid.bind-wallet`
  binds to the wallet that is current when it is used, which can be the one
  at salt 0 and can have a session of someone else. Beside a login that
  moves the identity, that is the wallet the person is leaving, until the
  login lands. Beside a link, it is any other wallet in the record, and the
  link is then rejected; when the record has none, whoever has an unused
  login of the identity can open the wallet at salt 0 and use the entry
  there. Beside a removal, it is the wallet whose sessions the removal ends,
  and until it lands they still sign. A pair for two different chains adds
  no gap: a link, a login or a removal on one chain leaves the record and
  the sessions on another as they are.

A record can still change between these reads and the end of the proof's
validity. The risks that this section and §3.5 leave to the user are in
libID-contracts `solidity/contracts/wallet/README.md`, "Accepted risks".

Conformance vector:

```text
libid.bind-wallet = 0x9d9d9a9d80111c2012adacfe41c36b343047224ce9be0f5bbe63572590a6280f
chainId           = 8453
walletRegistry    = 0x0000000000000000000000000000000000009abc

data =
  w0  0000000000000000000000000000000000000000000000000000000000002105
  w1  0000000000000000000000000000000000000000000000000000000000009abc
```

The same vector is in libID-contracts
`solidity/contracts/wallet/test/fixtures/direct-execute-vector.json`.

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
- TEST-CHAIN-07 (exercises REQ-CHAIN-07C, REQ-CHAIN-07O):
  At `WalletRegistry`, an entry under a `libid.webwallet.*` domain whose
  `submitter` alone is zero, or differs from the caller the wallet passed,
  is rejected and its digest stays unspent. Submitted through the wallet by
  any other caller, it is rejected and its digest stays unspent. The same
  entry submitted through the wallet by the named submitter is applied. An
  entry with an empty `key` and a nonzero `policyHash`, and one whose
  `policyHash` differs from the wallet's policy for `key`, are rejected.
  Through a WebWallet, a link with a `key`, a link from any caller but the
  wallet, an `add-session` without a `key`, an `add-session` and a removal
  with a `key` of 19 bytes, and an `add-session` and a removal of an
  identity the wallet does not link are rejected, and each digest stays
  unspent. The §3.4 vector's policy hash and transaction data reproduce.
- TEST-CHAIN-08 (exercises REQ-CHAIN-07E):
  `WalletRegistry` is deployed on two Consumer Chains A and B. A list with
  two entries under `libid.webwallet.link-identity`, naming A and B, is
  accepted once at each chain, which applies the entry naming it. At A, a
  list whose only such entry names B is rejected, and so is a list with
  two such entries naming A.
- TEST-CHAIN-09 (exercises REQ-CHAIN-07F, REQ-CHAIN-07O):
  An entry that names no wallet, with a valid key (§3.4) and an admin policy
  whose `validUntil` is zero, is applied when the identity's current wallet
  submits it through its own call: for an identity with no record, at its
  factory wallet at salt 0; for one linked to another identity's wallet, at
  that wallet. Any other wallet, and any other submitter at the current
  wallet, is rejected and the digest stays unspent. `WalletRegistry` rejects
  each entry that §3.4 lists as rejected, and an entry on a chain it does
  not name. A factory wallet that never had a session rejects an
  `add-session` with a policy that is not admin, one that follows another
  call of its batch, one of another identity it links, and one that a
  submitter outside the wallet sends. An EIP-7702 account that never had a
  session rejects every `add-session`. Each digest stays unspent.
- TEST-CHAIN-10 (exercises REQ-CHAIN-07G, REQ-CHAIN-07H, REQ-CHAIN-07I):
  Each cell of the REQ-CHAIN-07G table holds. An identity linked at one
  wallet is refused a link, a login, and a removal at every other. A login
  at another salt of the genesis identity moves the record, and the old
  wallet is then refused a link and a removal. An unlink and a removal
  without a key clear the record; a removal with a key, and one of the
  genesis identity, do not. The clearing call from any other address changes
  nothing and does not fail. A batch that calls `WalletRegistry` is
  rejected.
- TEST-CHAIN-11 (exercises REQ-CHAIN-07J):
  Each row of the REQ-CHAIN-07J table holds for evidence one second older
  than the record's time, equal to it, and one second newer. A login and a
  removal made before a removal are rejected after it, and so is a link made
  before a removal that cleared the record, at the same wallet and at
  another. Two logins newer than the record land at its wallet in either
  order. Evidence with a zero time puts no wallet in a record.
- TEST-CHAIN-12 (exercises REQ-CHAIN-07H, REQ-CHAIN-07K):
  An identity linked at a contract that is no WebWallet is freed by a
  release from the submitter it names, whatever the contract answers about
  its genesis identity, and so is one linked at an EIP-7702 account that
  started over. Neither can spend a release that stands alone first, under
  its own domain or another. A release is rejected for a record without a
  wallet, for a factory wallet of the identity or of another one at any gas
  limit of the transaction, from another submitter, with another `wallet`,
  with a `key`, and when it is not newer than the record. A link older than
  the release is rejected after it. The answer of a factory wallet stays
  within the registry's gas limit, if it has one.
- TEST-CHAIN-13 (exercises REQ-CHAIN-07L, REQ-CHAIN-07M):
  A bind call under `libid.bind-wallet` from the identity's current wallet
  binds the identity to it, alone and from an Operation List that also
  carries an `add-session` entry naming no wallet. From another address it
  is rejected. It is rejected when the data names another chain, another
  registry or the zero address, when the data is not exactly a chain
  identifier and an address, when the Consumer is configured with no
  registry, and when another address owns the id node; a
  `libid.bind-identity` entry then binds.

  The Consumer is deployed on Consumer Chains A and B. A list with an entry
  under `libid.bind-wallet` for each binds once at each. At A, a list whose
  only bind entry is under `libid.bind-wallet` and names B is rejected, and
  so is a list with two such entries naming A. A list with an entry under
  `libid.bind-identity` and one under `libid.bind-wallet` naming B is
  rejected at B, and at A it binds the address it names. The §3.6 vector's
  domain and data reproduce.
- TEST-CHAIN-14 (exercises REQ-CHAIN-07D, REQ-CHAIN-07K, REQ-CHAIN-07N):
  An Application whose login resolves to a wallet other than the identity's
  factory wallet at salt 0 gives the Submission to no other party until the
  user confirms that wallet, and names no submitter that relays calls from
  any caller. It puts no other entry beside a release.

  With an entry for each of two Consumer Chains that names no wallet or is
  under `libid.bind-wallet`, the Application gives the Submission to no
  other party, for use on either chain, while the identity's current wallet
  on either chain cannot be read, or is neither its factory wallet at salt 0
  there nor one the user confirmed. A chain that no such entry names does
  not hold the Submission back.

  An Application puts no entry under `libid.bind-wallet` in a list with a
  link, with a removal, or with a login that names a wallet other than the
  identity's current one, when both are for the same chain, and gives no
  other party a Submission that has such a pair. A list can carry a link, a
  removal or such a login for one chain and an entry under
  `libid.bind-wallet` for another. In a list with a removal it puts no entry
  under `libid.bind-identity` that names the removal's wallet. Verification:
  Application tests.
