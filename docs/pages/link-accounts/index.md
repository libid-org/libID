---
title: Link accounts
description: What your app does to link a user's GitHub, X, Google or Telegram account to their wallet, what it runs, and where to start.
---

Your app can link a user's GitHub, X, Google or Telegram account to their
wallet. The user signs in once, in a popup, and signs one transaction. The
link, called a binding, then works in every app and contract that reads libID
on that chain.

Start with [Link an account from your app](/docs/link-accounts/link-an-account/):
a whole web page that does it.

## What your app does

1. It builds the operation with `bindOperation(holder)` from
   `@libid/contracts`: binding an account to this address.
2. It runs the [libID ceremony](/docs/reference/packages/#typescript-libidceremony)
   with that operation. The user signs in, and their browser makes the proof.
3. It encodes the proof with `encodeTlsNotaryProof` for GitHub and X, or
   `encodeOidcProof` for Google and Telegram.
4. It reads the fee with `quoteBindFor`, and the user's wallet sends `bind`
   to `IdentityRegistry`.

[How binding works](/docs/how-binding-works/) follows one proof through these
steps.

## What you run

| Part | What it does | Who runs it |
| --- | --- | --- |
| [OAuth Bridge](/docs/protocol/oauth-bridge/) | gives the sign-in its settings, and swaps Telegram's sign-in code | You. A Bridge answers only the page origins in its `allowedAppOrigins`, and libID runs none that other apps can use today. Run one from [libID-bridge-rs](https://github.com/libid-org/libID-bridge-rs), with an OAuth app registered at each platform you enable. |
| [CCDP Distribution](/docs/protocol/distribution/) | serves the code that runs the sign-in and builds the proof | libID publishes one at `https://ccdp.lib.id`, or run your own. Your Bridge names it. |
| [Notary](/docs/protocol/notary/) | signs what GitHub and X answer about the signed-in user | A notary whose key the network's `NotaryService` accepts. Google and Telegram sign-ins need none. |

To try it all on your machine, the dev app of the libID repository starts a
Bridge, a CCDP Distribution and a notary:

```sh
pnpm -C ts dev
```

See its [README](https://github.com/libid-org/libID/tree/main/ts/apps/dev).

## Know before you ship

- [Platforms and nodes](/docs/link-accounts/platforms/): what each platform
  proves, and the keys the contracts store it under.
- [Freshness](/docs/link-accounts/freshness/): how old a proof may be, and how
  old is too old for you.
- [Fees](/docs/link-accounts/fees/): what a user pays, and how to add your own
  fee.
- [What becomes public](/docs/security/#what-becomes-public): what to tell
  your users before they link.

## Reference

[`bind` and its errors](/docs/reference/identity-registry/#binding),
[Packages](/docs/reference/packages/),
[Networks](/docs/networks/).
