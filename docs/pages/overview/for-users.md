---
title: Linking your account, for users
description: What linking a social account to your wallet does, what you pay, who can see it, what happens if your account is taken over, and what you can change.
sidebar:
  order: 3
---

libID links your Google, X, GitHub or Telegram account to your wallet, so
that someone who knows your username can find your wallet and pay you
([How libID works](/docs/overview/)). The rest of these docs call this link
a binding. Whom you rely on, and what the chain checks for you, is in
[What protects you](/docs/overview/why-safe/).

## How you link it

You link it inside an app that uses libID. The app opens a window where you
sign in to your account as you always do. Then your wallet asks you to
approve one transaction, which records the link
([From your account to your wallet](/docs/overview/#from-your-account-to-your-wallet)).
It carries a proof of your sign-in that names your account and your
wallet, and the app cannot change either
([Who does what](/docs/overview/#who-does-what)). Before you approve, check
that the wallet and the account are yours, and stop if either is wrong.

## What you pay

You pay when you approve the transaction. The amount can have three parts:

- **The network fee** that every transaction pays; most of it pays for
  checking that your sign-in was real
  ([What it costs](/docs/advanced/how-binding-works/#what-it-costs)).
- **A checking fee for GitHub and X:** two fixed fees, one for each record
  of your sign-in. Google and Telegram have none
  ([What it costs](/docs/advanced/how-binding-works/#what-it-costs),
  [What the notary does](/docs/protocol/notary/#what-it-does)).
- **The app's own fee**, if it charges one. The app sets it and chooses who
  receives it, so check it before you approve
  ([step 3](/docs/overview/#from-your-account-to-your-wallet),
  [The app](/docs/protocol/protections/#the-app)).

## Who can see the link

- **The app** sees your account's id and username
  ([Who does what](/docs/overview/#who-does-what)).
- **Google, X, GitHub or Telegram** sees that you signed in to this app
  ([Who does what](/docs/overview/#who-does-what)).
- **The OAuth Bridge**, the server that gives the app its sign-in
  settings, sees your Telegram account when it passes your Telegram
  sign-in on, and Google's answer to your Google sign-in, which arrives on
  its page ([Who does what](/docs/overview/#who-does-what)).
- **Anyone** who knows or guesses your username can find your wallet. The
  public record keeps a fingerprint of your username, and anyone with the
  username can compute that fingerprint
  ([How libID works](/docs/overview/)).
- **Your username in plain text** is written out when the app sends it, and
  the app should send it only when you ask. Anyone who pays you by your
  username writes it out too. Once written, it stays in the public record,
  even after you stop showing it as your wallet's name
  ([step 4](/docs/overview/#from-your-account-to-your-wallet),
  [The app](/docs/protocol/protections/#the-app),
  [A disclosure is permanent](/docs/concepts/primary-handle/#a-disclosure-is-permanent),
  [Security considerations](/specs/ceremony-common/#12-security-considerations)).
- **For X and GitHub**, the service that watches your sign-in sees it,
  including the access the platform grants, which can read your profile
  (and on X, your posts)
  ([Who does what](/docs/overview/#who-does-what)).

## If someone takes over your account

They can link your account to their own wallet, and the newest link wins.
Money sent to your username then goes to them, including money waiting
for you
([A platform account is taken over](/docs/concepts/trust/#a-platform-account-is-taken-over),
[Value sent to a handle](/docs/protocol/contracts/#value-sent-to-a-handle)).

Once you get the account back, link it again from your own wallet, and the
link moves back to you
([If a binding is wrong](/docs/overview/why-safe/#if-a-binding-is-wrong)).
What was paid to them in the meantime is not returned
([A platform account is taken over](/docs/concepts/trust/#a-platform-account-is-taken-over)),
so warn the people who pay you.

## Changing or removing the link

- **A new wallet:** link the account again from the new wallet. The newer
  link replaces the old one
  ([A binding's life](/docs/protocol/contracts/#a-bindings-life)).
- **A new username:** link again after you change it, and your old username
  stops pointing to you
  ([A binding's life](/docs/protocol/contracts/#a-bindings-life)).
- **Your wallet's name:** you can stop showing your username as your
  wallet's name. The account stays linked
  ([A binding's life](/docs/protocol/contracts/#a-bindings-life)).
- **Deleting it:** you cannot delete a link. A newer link replaces it,
  and what was once written stays in the public record
  ([A binding's life](/docs/protocol/contracts/#a-bindings-life),
  [A disclosure is permanent](/docs/concepts/primary-handle/#a-disclosure-is-permanent)).
