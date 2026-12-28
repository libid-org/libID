---
title: How the ceremony is distributed
description: What a CCDP Distribution serves to the ceremony popup, how an OAuth Bridge and an application select one, how its releases are published and cached, and what it protects and assumes.
---

The ceremony runs in a popup, on pages the application does not host. A
CCDP (Ceremony Cross-Document Protocol) Distribution is the static web origin that serves them: the Prefetch
and Prover pages, the callback page that OAuth Bridges serve, a Service
Worker, a version list, and the proving assets (JavaScript, WASM and
circuits). One Distribution serves any number of Bridges and keeps no list
of them. It may be the canonical libID release or one an operator publishes
([Distribution boundary](/specs/ccdp-distribution/#distribution-boundary)).

![One popup shows four pages in turn. 1: Prefetch starts the downloads; the Distribution, trusted, serves the page, and its worker fetches the proving files. 2: you sign in on the platform's own page; the platform is trusted. 3: Callback takes the answer; the OAuth Bridge serves the Distribution's page, with the apps it allows. 4: Prover makes the proof; the Distribution serves the page, and the files wait in the browser's cache. Before it opens the popup, the app reads which versions the Distribution has.](../diagrams/distribution-pages.svg)
![One popup shows four pages in turn. 1: Prefetch starts the downloads; the Distribution, trusted, serves the page, and its worker fetches the proving files. 2: you sign in on the platform's own page; the platform is trusted. 3: Callback takes the answer; the OAuth Bridge serves the Distribution's page, with the apps it allows. 4: Prover makes the proof; the Distribution serves the page, and the files wait in the browser's cache. Before it opens the popup, the app reads which versions the Distribution has.](../diagrams/distribution-pages.dark.svg)

The popup is one window whose page changes at each step. Prefetch and Prover
run on the CCDP origin, the platform's sign-in on the platform's, and
Callback on the Bridge's
([CCDP: Documents and Routes](/specs/ccdp/#documents-and-routes)).

## What it does

- **Static pages, the same for every request.** The Distribution sets no
  cookies, runs no API and builds nothing at request time. No query, header,
  `Origin` or cookie selects different bytes
  ([REQ-DIST-01](/specs/ccdp-distribution/#protocol-resources)).
- **One callback page for every version.** `/ccdp/callback.html` bundles
  every supported CCDP version's Callback. A Bridge fetches it, inserts its
  allowed origins and CCDP origin, and serves it; the page picks its version
  in the browser from the OAuth `state`
  ([REQ-DIST-02](/specs/ccdp-distribution/#callback-artifact)).
- **A version list.** `/ccdp/versions.json` names the CCDP versions and the
  platform ceremony versions the Distribution includes. The application runs
  only versions the list names and its own code implements; a CCDP version
  the list lacks refuses the ceremony before the popup navigates
  ([REQ-DIST-06](/specs/ccdp-distribution/#version-list),
  [Public configuration](/specs/oauth-bridge/#public-configuration)).
- **A blank page to frame.** `/ccdp/warm.html` has no script and no
  content. The application frames it once it has read the version list, so
  the browser has a process for the CCDP origin running before the popup
  opens; extensions, wallets above all, have then already set up the scripts
  they add to every page, and Prefetch starts sooner. It is the one page any
  site may frame ([REQ-DIST-01](/specs/ccdp-distribution/#protocol-resources)).
- **Prefetch starts the downloads.** Prefetch registers the one Service
  Worker its release names, `/ccdp/worker.{hash}.js`, and has it fetch the
  selected platform's assets while the user signs in. An older Worker is
  never used instead
  ([REQ-DIST-08](/specs/ccdp-distribution/#worker-selection)).
- **The Prover runs isolated.** The Prover page asks the browser for
  cross-origin isolation, which proving needs for shared memory; when the
  browser does not grant it, a same-origin fallback page runs the same
  Prover. It never proves without isolation
  ([REQ-DIST-03](/specs/ccdp-distribution/#prover-isolation)).
- **Assets never change in place.** Each proving asset under
  `/ccdp/assets/` has one URL, one byte sequence and a one-year cache
  lifetime. Assets from elsewhere, such as the CRS, are copied there, and the
  build refuses any bytes but their content pin
  ([REQ-DIST-04](/specs/ccdp-distribution/#proving-assets)).
- **Releases switch whole.** A release becomes reachable only once every
  file it references is in place, and the version list last. Unchanged
  assets keep their URLs across releases. A ceremony running across the
  switch can fail and is started again
  ([REQ-DIST-05](/specs/ccdp-distribution/#publication-and-compatibility)).
- **Old assets leave the cache.** When a new Worker activates, it deletes
  cached assets no included version still needs
  ([REQ-DIST-07](/specs/ccdp-distribution/#browser-cache-reconciliation)).

## What it protects

- **A request cannot change the code.** Pages are the same for every
  request, and the OAuth return in a URL fragment never reaches the
  Distribution's server
  ([Security Considerations](/specs/ccdp-distribution/#security-considerations)).
- **Pages load only their own code.** Each page's content security policy
  starts from `default-src 'none'` and admits only the code the build
  generated, never `'unsafe-inline'` or `'unsafe-eval'` JavaScript; pages
  other than the blank warm page cannot be framed, and none sends a referrer
  ([REQ-DIST-01](/specs/ccdp-distribution/#protocol-resources)).
- **Bridge inputs cannot add code.** What a Bridge inserts into the callback
  page is configuration: it cannot change script bytes or add markup
  ([Security Considerations](/specs/ccdp-distribution/#security-considerations)).
- **A wrong version list releases nothing.** It can only withhold or fail
  ceremonies
  ([Security Considerations](/specs/ccdp-distribution/#security-considerations)).
- **Prefetched assets match the release.** Prefetch reports success only
  from its own release's Worker
  ([REQ-DIST-08](/specs/ccdp-distribution/#worker-selection)).

## What it assumes

- **The publisher serves honest code.** The Prover holds the identity
  evidence, and the publisher controls the code that runs it. Headers and
  content-addressed paths do not protect against a malicious publisher or a
  compromised release, and choosing another Distribution moves that trust to
  its publisher
  ([ASM-CCDP-01](/specs/ccdp/#conventions-and-boundary),
  [Security Considerations](/specs/ccdp-distribution/#security-considerations)).
  A release image can be traced to its source: the repository's CI builds
  it from a commit on `main` and promotes it by digest, never rebuilding
  it. The Worker's URL names the bytes that release built, but nothing
  checks at run time that an origin serves those bytes at it, so checking
  an origin against a release takes a byte comparison of its pages, its
  Worker and its assets with that image
  ([Publication and upgrades](https://github.com/libid-org/libid/blob/main/ts/packages/ceremony/docs/distribution.md#publication-and-upgrades),
  [Worker selection](/specs/ccdp-distribution/#worker-selection)).
- **The Prover proves in zero-knowledge mode with fresh randomness.** The
  privacy of the account behind a binding rests on it
  ([System model](/specs/#system-model-and-specification-ownership)).

Once a proof is made, nobody can change its account, its wallet, its
operation or how long it is valid, a Distribution included: the platform's
evidence, the Authorization Digest and the Platform Verifier fix those
([System model](/specs/#system-model-and-specification-ownership)). Before
that, the ceremony code handles the sign-in, so false code could have it
prove another wallet
([How libID protects a binding](/docs/protocol/protections/#the-app)).

## Further reading

- [CCDP Distribution](/specs/ccdp-distribution/): the full HTTP, artifact
  and publication contract.
- [CCDP](/specs/ccdp/): the popup's documents, messages and phases.
- [Build and deployment](https://github.com/libid-org/libid/blob/main/ts/packages/ceremony/docs/distribution.md):
  how to build and serve a Distribution.
