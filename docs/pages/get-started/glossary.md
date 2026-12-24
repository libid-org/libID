---
title: Glossary
description: Terms used in these docs.
---

- **Binding**: the record that an identity, and its handle, are bound to a
  holder.
- **Ceremony**: the sign-in that makes a proof. The user signs in to the
  platform in a popup, and the browser turns the answer into a proof. The
  [libID ceremony](/docs/reference/packages/#typescript-libidceremony)
  package runs it.
- **Chain**: a blockchain, such as Ethereum or Sepolia. Each runs its own
  copy of the libID contracts, with its own bindings.
- **Disclosure**: putting a handle's text on chain, with `bind`, `publish`,
  `reveal` or `HandleEscrow.depositToHandle`. Each emits `HandleRevealed`.
  It cannot be undone.
- **ENS**: the Ethereum Name Service, which turns names like
  `octocat.github.handles.link` into addresses. See [ENS names](/docs/use-handles/ens/names/).
- **Escrow**: a contract that holds funds until the right person claims
  them. In libID, that is `HandleEscrow`.
- **Fingerprint**: a hash of a value. The same value always gives the same
  fingerprint. It does not hide a value that can be guessed: whoever guesses
  it computes the same fingerprint, and a GitHub id is guessed by counting.
  The pages for users say fingerprint for a **Node**.
- **Folding**: lowercasing `A` to `Z` in a handle before it is hashed.
  Nothing else changes, so `@octocat` and `octocat` are different handles.
- **Gas**: the fee a chain charges to run a transaction, paid in its coin.
- **Handle**: the name an identity uses on its platform: a GitHub login, an X
  username, a Google email address, or a Telegram username. It can change.
- **`HandleEscrow`**: the contract that holds funds sent to a handle, and
  pays them to whoever holds the handle when they claim. See
  [Send funds to a handle](/docs/use-handles/pay-a-handle/).
- **`handleNode`, `idNode`**: the `bytes32` keys a handle and an id are stored
  under. See [Platforms and nodes](/docs/link-accounts/platforms/).
- **Holder**: the address an identity is bound to.
- **Id**: the id a platform gives an account. It never changes. For Google,
  it is the `sub` claim of the sign-in token; for Telegram, the `id` claim.
  libID stores only its node.
- **Identity**: a platform account proved to a holder. It has an id and a
  handle.
- **Keeper**: a program anyone can run that submits notary-signed readings
  of Google's and Telegram's signing keys to `GoogleJwtRoots` and
  `TelegramJwtRoots`.
- **Node**: a SHA-256 hash of a platform's tag and an id or a folded handle.
  The registry stores bindings under nodes, not the text.
- **Notary**: the service that signs records of a user's sessions with GitHub
  and X, and readings of Google's and Telegram's signing keys.
- **OAuth Bridge**: the server a ceremony reads its sign-in settings from.
  For Telegram it also swaps the sign-in code for the token.
- **`observedAt`**: when the platform confirmed a binding, in Unix seconds.
  See [Freshness](/docs/link-accounts/freshness/).
- **Owner**: the admin of a contract, who can upgrade it or change its
  settings. Never the holder of an identity.
- **Platform**: GitHub, X, Google or Telegram. Its key is `github`, `x`,
  `google` or `telegram`.
- **`platformId`**: `keccak256` of the platform key.
- **Primary handle**: the one handle a holder chose to show as its name, on
  any platform. See [Primary handle](/docs/use-handles/primary-handle/).
- **Proof**: the evidence a holder sends to `bind`: platform data plus a
  zero-knowledge proof.
- **Registry**: the contract that keeps every binding, `IdentityRegistry`.
- **Round**: in `HandleEscrow`, the deposits of one token to one handle that
  the next claim pays out together.
- **Verifier**: a contract that checks a proof. `CeremonyProofVerifier`
  picks the platform verifier, which checks that platform's evidence.
- **Wallet**: the app that holds a user's keys and sends their
  transactions. The address it binds from becomes the holder.
