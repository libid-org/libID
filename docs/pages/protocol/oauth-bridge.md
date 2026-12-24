---
title: The OAuth Bridge
description: What the OAuth Bridge serves during a ceremony, how it admits applications and delivers the callback page, how it relays Telegram's token exchange, and what it protects and assumes.
---

An identity platform returns the user to a redirect URI registered for an
OAuth app. The OAuth Bridge is the server that owns those registrations. It
publishes the public ceremony configuration, serves the callback page at the
registered redirect URI, and, for Telegram only, swaps the code for a token
with the app's secret. It decides nothing the chain accepts. The Bridge, the
application and the [CCDP Distribution](/docs/protocol/distribution/) may
each have a different operator. Anyone can run an OAuth Bridge or a keeper:
their code is open and their images are public
([What you rely on](/docs/security/whom-you-trust/#what-you-rely-on)).

```mermaid
sequenceDiagram
  participant App as Application
  participant Bridge as OAuth Bridge
  participant Dist as CCDP<br/>Distribution
  participant Popup as Ceremony<br/>popup
  participant Platform as Identity<br/>platform
  Bridge->>Dist: Fetch the callback<br/>page (at startup,<br/>then revalidated)
  Bridge->>Bridge: Insert allowed<br/>origins and the<br/>CCDP origin
  App->>Bridge: GET /api/v1/<br/>ceremony/config
  Bridge-->>App: Client ids, public<br/>credentials,<br/>CCDP origin
  App->>Dist: GET /ccdp/versions.json
  App->>Popup: Open the ceremony
  Popup->>Platform: Sign in and consent
  Platform-->>Popup: Redirect to the<br/>Bridge's<br/>/auth/callback
  Popup->>Bridge: GET /auth/callback
  Bridge-->>Popup: The configured<br/>callback page
  Popup->>Popup: Callback<br/>authenticates the<br/>application, then<br/>opens the Prover
  opt Telegram
    Popup->>Bridge: POST /api/v1/ceremony/<br/>telegram/token
    Popup->>Bridge: GET /api/v1/ceremony/<br/>telegram/jwks
    Bridge-->>Popup: Telegram's key set
    Bridge->>Platform: Code exchange with<br/>the client secret
    Platform-->>Bridge: Token response
    Bridge-->>Popup: The response, unchanged
  end
```

## What it does

- **Public configuration.** `GET /api/v1/ceremony/config` returns the CCDP
  origin and, for each enabled platform, its public client id and, where
  the platform's ceremony sends one, a public client credential. The record
  carries no redirect URI, secret, user token, allowlist or notary setting
  ([REQ-BRIDGE-03](/specs/oauth-bridge/#public-configuration)).
- **The application picks the versions.** The application reads the
  configuration, then the Distribution's version list. It enables a
  platform only when the configuration lists it and the version list names
  a version of it the application implements; the configuration names no
  versions. It derives the
  redirect URI from the Bridge's origin, not from the response, and freezes
  all of it for the live ceremony
  ([Public configuration](/specs/oauth-bridge/#public-configuration)).
- **Origin admission.** The configuration and Telegram routes answer a
  browser only from an origin in the deployment's allowlist, which always
  adds the CCDP origin, or, for a request that sends no `Origin`, when the
  browser marks it same-origin. The allowlist comes from
  deployment configuration, never from a request
  ([REQ-BRIDGE-01](/specs/oauth-bridge/#deployment-configuration),
  [REQ-BRIDGE-02](/specs/oauth-bridge/#route-surface)).
- **The callback page.** `/auth/callback` serves the Distribution's callback
  page with the allowlist and the CCDP origin inserted. The Bridge fetches
  the page itself, independently of any callback request, keeps the last
  valid copy, and sends nothing from the OAuth return upstream
  ([REQ-BRIDGE-04](/specs/oauth-bridge/#callback-document)).
- **Telegram's code exchange.** Telegram's token endpoint needs a
  confidential client secret, so the Bridge forwards the code, the PKCE
  verifier and the redirect URI with the secret and returns Telegram's
  answer unchanged. It also relays Telegram's key set, cached for at most
  an hour
  ([REQ-BRIDGE-07](/specs/oauth-bridge/#telegram-profile),
  [platform ceremonies §6a](/specs/platform-ceremonies/#6a-telegram-ceremony)).

The Bridge has no other ceremony route: no notarization, proving, status or
result route, and it keeps no ceremony state
([Route surface](/specs/oauth-bridge/#route-surface)). X and GitHub exchange
their codes in the browser, and Google's ID token arrives in the URL
fragment with no code to exchange
([REQ-PLAT-11](/specs/platform-ceremonies/#31-authorization-request)); none
of their tokens reaches the Bridge's server.

## What it protects

- **One configuration for every request.** The allowlist and the callback
  inputs come from deployment configuration, so a request cannot widen the
  origins the callback page trusts
  ([REQ-BRIDGE-01](/specs/oauth-bridge/#deployment-configuration)).
- **The OAuth return stays out of logs and upstream requests.** The Bridge
  redacts callback query strings in its proxies, logs, traces and errors,
  and forwards none of them to the Distribution. A Google ID token arrives
  in the URL fragment, which never reaches the server
  ([REQ-BRIDGE-04](/specs/oauth-bridge/#callback-document)).
- **Telegram identities are not kept.** The Bridge stores and logs nothing
  of a Telegram token request or response, except Telegram's `error` code
  ([Telegram profile](/specs/oauth-bridge/#telegram-profile)).
- **A substituted Telegram key fails on chain.** The browser takes
  Telegram's keys from the Bridge, but a proof under a key `TelegramJwtRoots`
  does not trust fails at the Platform Verifier
  ([REQ-PLAT-81](/specs/platform-ceremonies/#6a3-signing-keys),
  [`OidcPlatformVerifierBase.sol:156`](https://github.com/libid-org/libid-contracts/blob/v0.27.0/solidity/contracts/ceremony/OidcPlatformVerifierBase.sol#L156)).

## What it assumes

- **The Bridge serves correct code and configuration.** Its code and
  deployment are trusted for the browser ceremony, not for what the chain
  accepts. A compromised Bridge can serve a callback page that reads the
  OAuth return in the browser, Google's ID token included: the fragment never
  reaches the server, but it reaches the page the Bridge served. For Telegram
  it can leak the client secret and the identities it relays
  ([ASM-CCDP-01](/specs/ccdp/#conventions-and-boundary),
  [Security Considerations](/specs/oauth-bridge/#security-considerations),
  [platform ceremonies §9](/specs/platform-ceremonies/#9-security-considerations)).
- **The platform returns to the registered redirect URI**
  ([ASM-CCDP-02](/specs/ccdp/#conventions-and-boundary)).
- **The public credential is public.** CORS and origin checks protect
  browsers, not the configuration: any non-browser client can read it, and
  the public client credential carries no user authority
  ([Security Considerations](/specs/oauth-bridge/#security-considerations)).

[How libID protects a binding](/docs/protocol/protections/#the-oauth-bridge)
says what a compromised Bridge can reach.

## Further reading

- [OAuth Bridge Server](/specs/oauth-bridge/): the full route, configuration
  and callback contract.
- [CCDP](/specs/ccdp/#documents-and-routes): the callback page's role
  between the platform and the Prover.
