# Vault

Models of [`@libid/vault`](../../ts/packages/vault/README.md), as
[specified](../../specs/vault.md). Sections (§) are those of the specification.
CI does not run them, as they check the models and not the code. Run them after
changing one.

## Quint

What one tab does to its own state and to storage is written once, as pure
functions split where the implementation awaits
([`protocol.qnt`](protocol.qnt)). Two environments run that same protocol, and
TLC checks every reachable state of each; a third model covers the database
connection. An audit kept apart from the protocol watches each step and records
any violation.

| Model | Environment | Verified in every reachable state |
|---|---|---|
| [`adversary.qnt`](adversary.qnt) | One tab, while a storage writer may put **any** header and key records in IndexedDB before every step: swaps, partial edits, downgrades, eviction, garbage, replays, and restoring the original, in any order | Nothing is sealed to, written next to, or deleted beside any lock but the pinned one; the pin changes only through the tab's own `wipe()`; `replaced`, `lock()`, and `close()` end the unlocked state and every `unlock()` in flight; `requireProtection` never stores a private key unprotected; an unlocked lock, or one that gets another unlock method, is one the user made |
| [`vault.qnt`](vault.qnt) | Two honest tabs, each with one write, one `unlock()`, and one `addUnlockMethod()` in flight, over any number of wipes, re-protects, and reopens | All of the above for both tabs; no stored key is lost, resurrected, or sealed to another header; no keys without a header; no unlock method is lost, resurrected, or left opening another lock, and one always remains |
| [`connection.qnt`](connection.qnt) | `Connection` and `openDatabase` under blocked upgrades, version changes, forced closes, and `close()` | No open handle, new store, or waiting caller after `close()`; a transaction still running either commits, and its writer is told so, or is aborted, so a caller told the lock is closed has written nothing |

The state spaces are finite because ids are reused once nothing refers to them,
which bounds what exists at one moment rather than how long it runs: two header
ids, and in `vault.qnt` one generated key next to an external passkey that either
tab may add, alone or with `protect()`, or, in a run of its own, up to two unlock
methods and no keys. `connection.qnt` covers two calls and up to three attempts
to open the database. `pnpm spec:run` simulates larger bounds at random.

The models follow the code by hand.
[`concurrency.test.ts`](../../ts/packages/vault/src/concurrency.test.ts) and
[`protection.test.ts`](../../ts/packages/vault/src/protection.test.ts) test the
same interleavings against the code itself.

## Tamarin

[`crypto.spthy`](crypto.spthy) models the cryptography of §2.2 and the life of a
lock, against an attacker who controls storage and can have single secrets
leaked. It treats the secret of every unlock method as random bytes, fresh for
each lock. [`password.spthy`](password.spthy) shows what a password needs for
that, and [`passkey.spthy`](passkey.spthy) that a passkey gives it.

| Proved in `crypto.spthy` (29 lemmas) | |
|---|---|
| Secrecy (11) | Sealed keys stay secret if either P-256 or ML-KEM-768 is broken. Keys made after `protect()` stay secret if what the unprotected lock held leaks. A leak reaches no key beyond the lock it happened in |
| Authenticity (3) | `header_aad_authenticity`: an unlock method opens only the lock it was set up for. `key_substitution_resistance`: a signature is made by the key it is asked of. `key_metadata_aad_integrity`: vault, id, type, creation date, and label are the ones the key was stored with |
| Life of a lock (6) | No downgrade, second protection, or key under a wiped lock without a `wipe()` in between; nothing is sealed again after `protect()` commits. Proved from the state transitions, with no restriction assumed but equality |
| Reachability (9) | Honest unlocking, re-sealing, signing, and wiping are possible, and so is reading a key once both halves or an unlock secret leak |

| Proved in `password.spthy` (7 lemmas) | |
|---|---|
| Secrecy and authenticity (4) | The lock stays closed while either the password or the browser-held key is secret. What a password unlocks was set up with it, unless someone else knows it |
| Reachability (3) | Honest unlocking is possible, and so is opening the lock once both leak, or planting one with a known password |

| Proved in `passkey.spthy` (6 lemmas) | |
|---|---|
| Secrecy and authenticity (3) | A passkey may open many locks, and storage says which one it is asked for: its secret for one lock, if that leaks, opens no other. What a passkey unlocks was set up with it, unless its secret for that lock leaked |
| Reachability (3) | One passkey can open two locks, also one that it was added to later, and a leaked secret opens its lock |

Two variants of `passkey.spthy` leave the lock's id out of the PRF input or the
AAD. The run fails unless Tamarin finds the attack in both.

The two provers rest on each other. `crypto.spthy` seals new keys to the lock's
own public key; that the code never seals to another is what `adversary.qnt`
checks. That model in turn assumes that a storage writer cannot set up an unlock
method the user's passkey or password opens, which is `header_aad_authenticity`
here, and `unlocked_lock_is_the_users` for a password.

## Not covered

- That `wipe()` ends calls in progress. In the models they go on, which allows more
  than the code does.
- Adding passkeys as keys: their marks, the stored `publicKeys`, and what a
  `Lock` remembers of a passkey between two calls.
- Several vaults: no model tells them apart, as a lock treats all keys alike.
- Signing without protection, which `sign()` refuses. The key would sit in the
  browser profile (§1.2).
- Whether the other bindings are needed: the public keys and key metadata in the
  AAD, the transcript, and the check after signing. No variant leaves them out.
  The tests of the code edit what they protect.
- Guessing: passwords are symbolic, so whoever can guess one is modeled as
  knowing it.

## Running them

From `ts/packages/vault`. The last two fail if a proof is missing, does not
finish, or no longer shows what it should.

```sh
pnpm spec:typecheck
pnpm spec:test        # scenarios
pnpm spec:run         # random simulation
pnpm spec:verify      # every state, with TLC: about five minutes, needs Java 21 and 8 GB of memory
pnpm spec:crypto      # a minute, needs Tamarin 1.13 or its container image
```

Run the last two one after the other: Tamarin gives up on a check of its own that
takes over 30 seconds.
