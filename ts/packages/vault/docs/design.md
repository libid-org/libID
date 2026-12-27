# Vault design

Why [`@libid/vault`](../README.md) is built the way it is. What it guarantees,
against whom, and what it stores is in the
[specification](../../../../specs/vault.md); how to use it is in the
[API guide](api.md).

## Decisions

### A lock with vaults behind it

A `Vault` holds keys, and a `Lock` holds the ways to unlock them. One unlock
opens all vaults, and code that is handed only a `Vault` cannot unlock or wipe
anything. A lock knows nothing of the keys, or of what a vault is for.

A lock and its vaults share one IndexedDB database. With a database for each
vault, `protect()` and `wipe()` could stop halfway, as no transaction spans two
databases, and a vault could be left with a lock that is gone. The price: a
vault cannot move to another lock.

### Keys without a prompt, signatures only once protected

An application can generate and register a key before the user has decided to
stay. It cannot sign with it until `protect()`, so that this does not become a
way of working. The alternatives were to store nothing before `protect()`, which
`requireProtection` does, or to sign as well. The price: that first key was
readable in the browser profile until then, so replace it with one generated
afterwards.

### Sealing to a hybrid public key

Protected keys are sealed to a key pair, ECDH P-256 and ML-KEM-768 together, and
only the private halves need unlocking. So a new key can be stored while the lock
is locked. With a symmetric key it would have to wait somewhere, unencrypted or
under another key.

P-256 alone would let someone who copies the profile today open `ml-dsa-65` keys
with a quantum computer later. ML-KEM alone would rest on one young library. The
price: about 1.1 KB for each key, and `protect()` has to seal every key again.

### Several ways to unlock, one of them a password

Each unlock method wraps the same private key pair, so adding or removing one
touches no key. Not every user has or wants a passkey, hence the password. It is
stretched with Argon2id, and with an HMAC under a key the browser does not
export, so that a script which reads the database cannot guess it elsewhere.
That key is stored apart from the header: a browser that loses it, as Safari
does without its entry in the Keychain, must not lose the passkeys with it.
PBKDF2 would need no JavaScript, but is far cheaper to guess on GPUs. The price:
about half a second for each unlock, and longer on slow phones.

Vault has no rules for passwords. They belong where the user is asked, with the
wording and the reason.

### One passkey that unlocks and signs

Protecting a lock and adding a key are different things, which a user may want
at different times. They are separate calls, instead of a `protect()` that also
stores its passkey as a key, and the lock knows nothing of keys this way.

They need no separate prompts, though. The `Lock` remembers in memory what a
prompt told it of a passkey, so `add('passkey', { unlock: lock })` needs none of
its own after `protect()` or `unlock()`. `sign()` can unlock with its prompt as
well. Both take the `Lock`, so that a `Vault` alone still cannot unlock
anything. The price: a passkey from another device takes two prompts, as it
takes two signatures to work out its public key.

### Bound to the lock it opened

Once a `Lock` object has seen a protected lock, it refuses any other it finds in
storage, and throws `replaced`. It cannot tell one that another tab set up from
an attacker's, so it does not adopt it. It goes by the lock's `id` and wrapping
public key and not by the whole header, or every other tab would have to reopen
whenever an unlock method is added. That would gain nothing, as an edited method
unlocks nothing. The price: after another tab wipes the lock and sets it up
again, this one has to be reopened.

### Transactions instead of locks between tabs

IndexedDB already puts writes in order. Vault does its cryptography first, then
checks in one transaction that nothing it relied on has changed, and otherwise
tries again. With the Web Locks API it would have to hold a lock while the user
looks at a passkey prompt. The price: some wasted work when two tabs collide.

### Key types behind one interface

`ed25519`, `secp256k1`, `ml-dsa-65`, and `passkey` each implement `KeyType` and
are listed in [`key-types.ts`](../src/key-types.ts). Nothing else depends on
which there are, so another one is added there.

`secp256k1` signs the SHA-256 of a message, or a digest as it is, and always
returns the recovery bit. So it works with Ethereum's `keccak256` and
`ecrecover` without Vault knowing about either.

### TypeScript instead of Rust and WebAssembly

P-256, AES-GCM, Ed25519, and HKDF keys stay in the browser as `CryptoKey`s that
cannot be exported, but for a private key in the moment it is wrapped. A page can
read the memory of a WebAssembly module as well as its own. It also saves loading
a `.wasm` file and allowing `wasm-unsafe-eval`. The price: secrets handled in
JavaScript can only be wiped as far as the engine lets it.

## Dependencies

Three pinned packages of the `@noble` suite, which depend on nothing else, for
what WebCrypto lacks or browsers get wrong. `@noble/hashes` and `@noble/curves`
have been audited independently, `@noble/post-quantum` only by its author.

| Package | Used for |
|---|---|
| `@noble/hashes@2.5.0` | Argon2id, and SHA-256 without an `await`, which a passkey prompt must not have before it |
| `@noble/curves@2.5.0` | `secp256k1`; working out a passkey's public key from its signatures; strict checks of Ed25519 signatures and P-256 points, where WebKit crashes on the one and lets bad ones through on the other |
| `@noble/post-quantum@0.8.0` | ML-KEM-768 for sealing, ML-DSA-65 for signing |

## Known limits

- **Post-quantum code without an independent audit.** Sealing also relies on the
  browser's P-256, so a flaw in ML-KEM alone opens nothing. `ml-dsa-65`
  signatures have no such second layer.
- **No recovery.** Losing every unlock method loses all sealed keys, and
  `wipe()` is the only way to start over.
- **Passkeys left at their providers.** `wipe()`, `removeUnlockMethod()`, and
  `vault.delete()` leave the passkey there, as it may unlock another device or
  sign elsewhere. Vault only asks for the removal of one that it just created and
  could not set up, where the browser can do that. It may not if the lock is wiped
  or closed or the page left meanwhile, and does not after a `generate('passkey')`
  that fails after its prompt. Unlock passkeys carry their creation date, so that users can
  tell them apart.
- **Notifications can get lost** if a tab closes right after a change. Changes
  made to the database by anything but Vault are not announced.
- **Not tried on real devices yet:** see [Testing](testing.md#real-devices).
