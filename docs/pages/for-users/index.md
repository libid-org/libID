---
title: Linking your account, for users
description: What linking a social account to your wallet does, what you pay, who can see it, what happens if your account is taken over, and what you can change.
---

libID links your Google, X, GitHub or Telegram account to your wallet, so
that someone who knows your username can find your wallet and pay you. The
rest of these docs call this link a binding. The chain checks every proof
you send; what it checks is in
[What protects you](/docs/security/what-protects-you/), and whom you rely on
in [Whom you trust](/docs/security/whom-you-trust/).

## What you need

- A wallet app, which holds your address and approves transactions.
- Enough of the network's coin to pay the fees.
- The account you want to link.
- An app that uses libID. One such app is
  [handles.link](https://handles.link); any app that uses libID works the same
  way. libID has no sign-up of its own.

## How you link it

1. **Sign in.** The app opens a window where you sign in to Google, X,
   GitHub or Telegram as you always do, and approve. Google and Telegram
   answer with a signed statement about your account. X and GitHub sign
   nothing, so once you are signed in, your browser asks them who you are
   through a notary, a service that signs their answer. It never sees your
   password.
2. **Make the proof.** Your browser turns that answer into a proof. It names
   your account and a wallet. Once it is made, nobody can change either. The
   app chooses that wallet when it starts the sign-in, so sign in only from
   an app you trust.
3. **Send it.** Your wallet asks you to approve one transaction, which pays
   the fees it shows and records the link. It gives no one a right to spend
   from your wallet later. Before you approve, check on the app's page that
   the account and the wallet are yours, and stop if either is wrong.
4. **Stored.** The chain checks the proof and keeps the link under
   fingerprints of your account's id and username.

An app then asks the chain for a username, and gets the wallet it is linked to.

Read more: [How binding works](/docs/how-binding-works/),
[Who does what](/docs/security/whom-you-trust/#who-does-what).

## What you pay

You pay when you approve the transaction. The amount can have three parts:

- **The network fee** that every transaction pays; most of it pays for
  checking that your sign-in was real.
- **A small fee for GitHub and X,** set per chain, which pays for checking
  your sign-in. Google and Telegram have none.
- **The app's own fee**, if it charges one. The app sets it and chooses who
  receives it, so check it before you approve.

Read more: [Fees](/docs/link-accounts/fees/),
[What the notary does](/docs/protocol/notary/#what-it-does),
[The app](/docs/protocol/protections/#the-app).

## Who can see the link

- **The app** sees your account's id and username.
- **Google, X, GitHub or Telegram** sees that you signed in to this app.
- **The OAuth Bridge**, the server that gives the app its sign-in
  settings, sees your Telegram account when it passes your Telegram
  sign-in on. Google's answer to your Google sign-in arrives on a page the
  Bridge serves but stays in your browser; a Bridge serving bad code could
  read it.
- **Anyone** who knows or guesses your username can find your wallet. The
  public record keeps a fingerprint of your username, and anyone with the
  username can compute that fingerprint.
- **Your username in plain text** is written out when the app sends it, and
  the app should send it only when you ask. Anyone who pays you by your
  username writes it out too. Once written, it stays in the public record,
  even after you stop showing it as your wallet's name.
- **For X and GitHub**, the notary passes your browser's questions to the
  platform on, encrypted, and signs a record of them. It never sees your
  password, and it does not receive the access that the platform grants
  your browser.

Read more: [Who does what](/docs/security/whom-you-trust/#who-does-what),
[What the Bridge assumes](/docs/protocol/oauth-bridge/#what-it-assumes),
[The app](/docs/protocol/protections/#the-app),
[A disclosure is permanent](/docs/use-handles/primary-handle/#a-disclosure-is-permanent),
[Security considerations](/specs/ceremony-common/#12-security-considerations).

## If someone paid you before you linked

The money waits in a contract until you link that username and claim it. The
sender can take it back 30 days after their last payment to you, so claim it
before then.

Read more: [Send funds to a handle](/docs/use-handles/pay-a-handle/).

## If someone takes over your account

They can link your account to their own wallet, and the newest link wins.
Money sent to your username then goes to them, including money waiting
for you.

Once you get the account back, link it again from your own wallet, and the
link moves back to you. What was paid to them in the meantime is not
returned, so warn the people who pay you.

Read more: [A platform account is taken over](/docs/security/what-protects-you/#a-platform-account-is-taken-over),
[Value sent to a handle](/docs/protocol/contracts/#value-sent-to-a-handle),
[If a binding is wrong](/docs/security/what-protects-you/#a-binding-is-wrong).

## Changing or removing the link

- **A new wallet:** link the account again from the new wallet. The newer
  link replaces the old one.
- **A new username:** link again after you change it, and your old username
  stops pointing to you.
- **Your wallet's name:** you can stop showing your username as your
  wallet's name. The account stays linked.
- **Deleting it:** you cannot delete a link. A newer link replaces it,
  and what was once written stays in the public record.

Read more: [A binding's life](/docs/protocol/contracts/#a-bindings-life),
[A disclosure is permanent](/docs/use-handles/primary-handle/#a-disclosure-is-permanent).
