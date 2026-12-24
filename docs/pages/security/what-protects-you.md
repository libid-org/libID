---
title: What protects you
description: What the chain checks in every libID binding, what limits the damage when a party misbehaves, and what to do when a binding is wrong.
---

Every binding passes the same checks on chain, whoever sends it.
[How libID protects a binding](/docs/protocol/protections/) gives the rule and
the contract line behind each one.

## What the chain checks

**Your proof**

- Your proof works only when your own wallet sends it, so a stolen proof
  cannot bind another address. The one exception is someone who controls
  your wallet's address on another chain, as can happen with a contract
  wallet ([Contract wallets](/docs/how-binding-works/#the-steps)).
- A proof names the operation it is for: one bind for one holder, or an
  Operation List whose entries are each read only by the contract they are
  for.
- A proof is used once at each registry, and an older proof never replaces a
  newer one.

**The app**

- Once the proof is made, nobody can change the account or the wallet in it.
  The app chooses that wallet when it starts the sign-in, so sign in only
  from an app you trust.
- The app sets the transaction's service fee, and nothing else checks it:
  read it in your wallet before you approve.
- Unless your handle is shown, the chain keeps only its fingerprint. Anyone
  who knows or guesses the handle can still match it
  ([why](/specs/ceremony-common/#12-security-considerations)).

**The platforms and the notary**

- Each platform's word counts only for its own accounts.
- A notary's record of an X or GitHub sign-in counts only if a trusted
  notary key signed it, and only within an hour, so an old record cannot be
  replayed.
- The chain learns Google's and Telegram's signing keys only from copies a
  notary read from those platforms, and stops trusting a key at most 30
  days after the last copy that lists it.

**On chain**

- Every proof is checked by the verifier the owners selected, with the
  same time limits for every caller. The owners can replace a verifier at
  any time, in a public transaction.
- The registry has no button that writes a binding directly.
- The OAuth Bridge has no say in what the chain accepts.
- Anyone can run the keeper, and it can submit only key lists a notary read.

## When things go wrong

### A platform account is taken over

The attacker can prove the account from
their own address. The newer proof wins, so the identity and its handle now
point to the attacker. Funds sent to the handle, and funds waiting in the
escrow for it, go to the attacker. When the real owner gets the account back,
they can prove it again from their address, and the binding moves back. What was
paid in the meantime is not returned.

### A handle is given to someone else

Once the new holder proves it, the handle points to them. See
[Handles move](/docs/use-handles/#handles-move) and
[Notice a new holder](/docs/use-handles/resolve-handle/#notice-a-new-holder).

### A key or verifier is compromised

The owners can replace a verifier or remove a notary key. That stops new
bad bindings. It does not undo bindings already written.

### A binding is wrong

Sign in again and send a new proof from the right wallet: a newer proof
replaces the binding. The one exception is a binding that a faulty verifier
stamped with a time far in the future: no newer proof can replace it, and
only the owners can undo it, by an upgrade.

The registry shows which wallet each account is bound to, and every change
the owners make is a [public event](/docs/security/audits/#watching-the-owners).
[Report](/docs/security/audits/#reporting-a-problem) a wrong binding, or a
contract or notary key you think is misused.

## What is not covered

The specification lists what it does not defend against: a user misreading a
platform's consent screen, a compromised browser or build of the sign-in
flow, and several parties colluding. See
[Enforceable guarantees](/specs/#enforceable-guarantees-and-accepted-boundaries).
