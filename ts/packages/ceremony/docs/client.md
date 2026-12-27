# Client guide

Create one client per Bridge configuration lifetime. It fetches the Bridge's
public configuration once, then the version list of the CCDP Distribution that
configuration names, once; pass an optional `signal` to cancel either fetch
(for example with `AbortSignal.timeout(...)`), and create a new client to pick
up a changed deployment.
Bridge selects the CCDP origin. Both reads are cross-origin `fetch` calls, so an
application whose Content-Security-Policy has `connect-src` lists the Bridge and
CCDP origins there. `client.connect(popup, options)` configures
`@libid/popup` with both exact origins, without duplicating CCDP configuration
in the application. It returns the ordinary popup connection for application
composition. The application creates the window. CCDP documents also
[request closure](#closure-and-retries) when their work ends.

### The warm frame

Once both reads succeed and a platform is enabled, the client frames
`/ccdp/warm.html`, a blank page of the CCDP origin, in your page. The frame is one inert, transparent pixel, added
after the page's `load` event and loaded without a referrer. The page has no
script.

The popup keeps its opener, so Chromium and Firefox open Prefetch in the process
the frame started. Browser extensions, wallets above all, have already set up
the scripts they inject into every page there. Without the frame, a wallet
extension can hold Prefetch for most of a second on a slow computer. With it,
that wait drops to about a third when the person starts within half a minute;
Chromium sheds some of the process's compiled extension code as it idles, so
after two minutes the frame saves about 30% of the extension's work.

WebKit (Safari and every iOS browser) gives no site its own process, so it gets
no frame. Neither do browsers built into another app (`PopupWindow.embedded`).
Android Chromium gets it as desktop Chromium does, unmeasured on devices.

The frame goes when Prefetch is ready and does not come back. It leaves five
minutes after the client was ready. All clients of one CCDP origin share it. It
costs one more renderer process while it lives: about 10 MB without
extensions, 30 to 45 MB with wallet extensions, which inject into it too. There
is no option to turn it off.

Page code that counts frames, through `window.length` or `iframe` elements,
sees it. If your Content-Security-Policy restricts frames, list the CCDP origin
in `frame-src`. A refused frame costs the head start and logs a console error
each time a client is prepared, plus a violation report under a reporting CSP.
A page that sends Cross-Origin-Embedder-Policy refuses it too. Your
Distribution must serve `/ccdp/warm.html` before you update to a package that
frames it.

## Launch a ceremony

This example connects an existing anchor and status element. Call it during
application setup, then let the user click the anchor. Supply the application's
ledger, 32-byte operation-domain hash and opaque transaction bytes.

```ts
import { CeremonyStage, createCCDPClient } from '@libid/ceremony'
import type { LedgerId } from '@libid/ledger'
import { PopupWindow } from '@libid/popup'

async function bindGoogleAction(
  anchor: HTMLAnchorElement,
  status: HTMLElement,
  ledger: LedgerId,
  operationDomain: Uint8Array,
  transactionData: Uint8Array,
) {
  const bridgeOrigin = 'https://bridge.example'
  const client = await createCCDPClient({ oauthBridge: bridgeOrigin })

  anchor.addEventListener('click', (event) => {
    // Keep window creation and the run's start synchronous with the user's activation.
    const connection = client.connect(PopupWindow.fromAnchor(event))
    try {
      const ceremony = client.new(
        connection, 'google', ledger, operationDomain, transactionData,
      )
      const off = ceremony.onStage((update) => {
        status.textContent = update.status === 'active'
          ? CeremonyStage.message(update.stage, 'Google')
          : update.message ?? update.status
      })
      void ceremony.proveUserIdentity().then(
        (result) => {
          if (result.status === 'accepted') {
            // Hand result.identity and result.oauthProof to your ledger adapter,
            // together with the original operation inputs.
          }
          connection.close() // This application closes on acceptance or denial.
        },
        (error: unknown) => {
          status.textContent = error instanceof Error ? error.message : 'Ceremony failed.'
          // A failed document may already have asked the browser to close.
        },
      ).finally(off)
    } catch (error) {
      event.preventDefault()
      connection.close()
      status.textContent = error instanceof Error ? error.message : 'Unable to start ceremony.'
    }
  })
}
```

The [development app](../../../apps/dev/src/app.ts) shows platform buttons,
concurrent runs, independent Close controls and timing history. Each live run
needs its own popup and connection. `client.connect` gives each connection a fresh
`connectionId`, and `client.new` runs the ceremony under it. Reserve no CCDP message
handlers yourself on that connection.

`connect` accepts popup's `ConnectOptions` except `allowedPopupOrigins`,
`connectionId` and `keepsOpener`; the client supplies the allowlist from its frozen Bridge
configuration, generates the ID, and declares that the first destination keeps the opener,
as Prefetch does, so a window lost before it loads, or one nobody sees, tells the popup
package that this browser cannot keep one, unless it reached the person first. The
application page must keep it too: serve it without `Cross-Origin-Opener-Policy` or with
`same-origin-allow-popups`. Under `same-origin` the popup loses its opener as it leaves
`about:blank` for Prefetch, so every run fails, unless a fallback carrier recovers it. Fallback and
diagnostic options pass through to the popup package. It adds no message handlers
or navigation. The returned connection supports other application protocols whose first page also
keeps the opener;
`client.new()` also accepts independently constructed connections, such as one that
admits an application's own pages before and after the ceremony. Their creator generates
a fresh `connectionId`, and `client.new` runs only a canonical UUIDv4.
The Bridge and the CCDP are both admitted popup origins. Prefetch/Prover gates,
proof delivery, denial, fallback observations, and proving operations require the
CCDP origin; `authorization.finished` requires the Bridge origin. When both share
an origin, normal protocol state still determines which occurrences are valid.
The [ceremony sequence](../src/ccdp/client/sequence.ts) checks message order
and origin before the client navigates or sends a request. Only CCDP-origin
Prover readiness releases the code verifier.

`new(connection, platformId, ledger, operationDomain, transactionData, version?)`
is synchronous and snapshots its inputs before OAuth. It reads
`ledger.notaryAddress()` once and derives fresh authorization material from the
byte inputs before returning, without retaining those buffers. The digest commits
no chain, so one ceremony's proof serves every ledger whose Consumer accepts its
operation domain.
Invalid selection, ledger values or inputs fail before OAuth. A live connection ID cannot be reused, by this client or another: creating a
second run for it throws, so a connection never runs two ceremonies simultaneously. Full signatures and lifecycle JSDoc live in
[client.ts](../src/ccdp/client/client.ts) and [ceremony.ts](../src/ccdp/client/ceremony.ts).

`proveUserIdentity(signal?)` starts the run once and owns its protocol navigation. Called
during the anchor's activation, its first navigation also points a blocked
`fromAnchor` popup's anchor at Prefetch; `launchUrl` is that same Prefetch URL.
Raw OAuth returns stay inside Callback and Prover; the application receives
neither them nor bearer credentials or private witnesses.

## Platform and version discovery

- `client.enabledPlatforms`: frozen platform IDs the Bridge configures and the
  Distribution bundles at a version this package implements, in catalog order.
- `client.enabledVersions(platform)`: the ascending intersection of the package
  catalog and the Distribution's list; empty for a platform the Bridge does not
  configure or a known disabled platform.
- `supportedPlatforms`, exported from either entrypoint: package capabilities
  before fetching configuration. It does not establish Bridge availability.

`PlatformId` is derived from the closed catalog (`google`, `x`, `github`,
`telegram`). Display
names and icons belong to the application. Only ceremony version 1 currently
exists. An omitted version chooses the highest compatible one; select a version
explicitly when promising a particular disclosure behavior. Unsupported selections
fail synchronously before OAuth.

The [Distribution catalog](distribution.md#version-catalog) is fetched after the
Bridge record, without credentials, redirects or persistent browser caching.
Every version list is validated, including lists for unknown platforms; unknown
platforms do not participate in selection. Failure of either fetch or validation
rejects client creation. A platform missing from either record is disabled.

Client derives fixed `/auth/callback` from its configured Bridge origin; public
configuration contains no callback path or redirect URI.

The Bridge record names, per configured platform, one OAuth client: its
`clientId` and, for GitHub only, a `clientCredential`: a nonempty printable
ASCII public OAuth application credential without whitespace, of at most 512 bytes.
Every version uses the same frozen registration; Prover never refetches it.
Known platform entries are exact-validated: a missing required credential,
an unexpected credential or an extra field rejects the configuration. Unknown
platform entries in the Bridge record are ignored. A ceremony cannot override
its registration.

## Ledger and notary inputs

[`@libid/ledger`](../../ledger/README.md) owns the ledger interface. Production
ledger definitions are still deferred; the dev app uses an explicit synthetic
fixture. Ceremony includes no chain catalog, EVM adapter or ledger decoder.

Client forwards the ledger's notary address for every platform. Google ignores
it; X and GitHub require it before notarized work. There is no client override,
environment lookup or automatic notary substitution. The address selects routing,
not a trusted signing key. Downstream verification establishes notary authority.

Bridge, CCDP and notary origins must be canonical HTTPS origins, with HTTP
allowed on exactly `localhost` and `127.0.0.1` at arbitrary ports. Credentials,
paths, query strings and fragments are not origins. The HTTP exception does not
relax platform HTTPS or the Prover's isolation requirement.

## Results and errors

Popup transport failure reports `failed`, including a window that becomes
unavailable during consent without a recovery carrier. The error explains that
closure and provider isolation (COOP) cannot be distinguished. An available
fallback keeps the ceremony pending until reconnection, fallback failure, or
explicit application closure. This does not alter OAuth denial handling.

Application ending its connection cannot stop a provider page after opener
severance. On return, Callback and Prover display their own connection failures
locally, stop the progress indicator and further work, and preserve the transport
error rather than replacing it with a generic closure message. The user can
return to Application and start a new ceremony. No successful report back to
Application is required; an undeliverable failure leaves only the sanitized local
diagnostic. This identifies a connection/setup failure, not which component
caused it.

A mobile browser can discard your page while the person is at the provider, and
later restore the provider's tab. That tab has no opener and may refuse to close.
Its Callback then opens your origin at `/#libid-sign-in-interrupted`. Offer to
sign in again there, and start nothing before the person's click: anyone can
open that address.

[CCDP UI messages](../src/ccdp/uiMessages.ts) groups stage labels, document UI text,
error-page text, and translations of popup error codes. Popup returns programmatic
errors; ceremony translates them before display or forwarding. Unexpected
exceptions retain their bounded opaque text for debugging. A window lost while
the person authorizes (`popup-unavailable`, `event` `authorization`) names the
platform instead. Where the platform's login page isolates the window
(`loginIsolatesWindow` in the [catalog](../src/platforms/index.ts)), as X's does
for a browser signed out of x.com, the text says to log in there in this browser
first, then try again. The error keeps its `PopupError` cause.

`proveUserIdentity()` resolves either `{ status: 'denied' }` or an accepted result
containing separate `identity` and `oauthProof` values:

- `identity`: exact platform ID, OAuth client ID, user ID and user name, plus
  their `idNode` and `handleNode`. The user ID is Google's signed `sub`,
  Telegram's signed `id`, or the X or GitHub account ID; the name is Google's
  signed email, Telegram's signed `preferred_username`, X's username or
  GitHub's login. Both are as the platform sent them, without normalization.
- `oauthProof`: selected `platformCeremonyVersion`, fresh `authorizationNonce`,
  client-derived `authorizationDigest` (32 bytes), platform-specific `proof` and
  `expiresAt` in Unix seconds. The retained digest binds the original
  operation domain, transaction bytes, ceremony version and nonce; it must equal
  the resulting claim's `CeremonyBound.authorizationDigest`. It is copied from the
  live ceremony, never supplied by Prover.

Client derives `expiresAt` after structural validation: Google's signed JWT
`tokenExpiresAt`, or the X/GitHub token attestation's `createdAt` plus that
platform's released lifetime. The [GitHub](../src/platforms/github/1/provider.ts)
and [X](../src/platforms/x/1/provider.ts) providers import their separate lifetime
constants from the pinned `@libid/contracts/ceremony` package. The identity
attestation does not extend the window. Consumers may discard retained proofs
when block time is greater than or equal to `expiresAt`; ledger verification
remains authoritative. This local metadata is absent from CCDP proof payloads.

Google's proof contains `identityProof`, `publicInputs`, `tokenExpiresAt` and
`signingKeyModulus`. Its `publicInputs` is a readonly array of 57 lowercase,
0x-prefixed, 32-byte hex fields. Before acceptance Client reconstructs those fields
from the validated identity, retained digest, expiry and modulus and requires an
exact match in order. X/GitHub contain `bearerLinkProof`, `tokenAttestation` and
`identityAttestation`. A `NotaryAttestation` preserves original `attestedData`
and `signature` bytes; decoded records are not exposed in the result.
Client derives `idNode` and `handleNode`, 32 bytes each, from the delivered user
ID and name: the keys the binding is stored under. An X or GitHub bind payload
carries both beside the attestations and `bearerLinkProof`; a Google payload
carries them in its public inputs. They are SHA-256 of the platform's tag and the
user ID, or the name folded A–Z to a–z ([platform-ceremonies §2.1](https://github.com/libid-org/libID/blob/main/specs/platform-ceremonies.md#21-canonical-platform-user-identifiers)).
Use `OAuthProof<'google'>['proof']`, for example, to name a payload type without
importing private modules. A literal platform argument infers its result type;
a dynamic `PlatformId` produces the corresponding union.

**Accepted means structurally accepted, not cryptographically verified.** Client
checks the selected platform/version, exact shapes, bounds and OAuth client ID.
For X/GitHub it decodes the token attestation to derive expiry, without parsing
HTTP evidence or verifying notary signatures or ZK proofs. The ledger adapter must preserve signed bytes
and combine the result with the original operation inputs; the separate `identity`
is not authoritative ledger evidence.

Technical failure and connection loss reject with `CeremonyError`, carrying
`event` (operation context), bounded opaque `message`, and `status`:
`'failed'` for technical failures or `'closed'` for a reported connection closure.
Closure emits a neutral interruption through both subscriptions and rejects the
pending operation; it is not OAuth denial. Popup detection remains best-effort,
including after opener severance. Closure after an accepted result or denial
cannot overwrite that terminal outcome. Display text with
`textContent`; do not interpret it as a stable error code or export it as
telemetry. A caught dependency message is not guaranteed free of sensitive data.
An OAuth denial resolves normally; closing a consent page without a valid denial
return does not imply denial.

## Events and presentation

Subscribe before starting; subscriptions do not replay past observations.
`onEvent` combines local and received operation occurrences into one timeline.
Active events have `event`, optional `phase`, `timestamp` and optional
`instrumentation`. Client derives exactly one terminal lifecycle update before
the promise settles. Status is `active | completed | denied | failed | closed`.
Only accepted proof delivery produces `prover.finished` with `completed` status;
early outcomes do not fabricate a finished operation.

`onStage` provides a sequential UI projection, including terminal status and
failure text, so a simple UI needs only this subscription:

| Stage | Trigger |
|---|---|
| `preparation` | Prefetch dispatch starts. |
| `authorization` | Provider navigation starts. |
| `proof-preparation` | Authorization return, or Prover readiness if that observation was lost. |
| `notarization` | Token fetch or token attestation starts; Google skips it. |
| `zk-proving` | ZK generation starts. |

Use `CeremonyStage.message(stage, platformName)` for package wording. Stages
never move backwards and do not represent exclusive execution intervals or
percentages. ZK generation may finish while attestations remain pending.
[Measurements](metrics.md) explains occurrence timestamps and timing limits.
Observers can throw or unsubscribe without disrupting protocol processing.

## Closure and retries

For a retry, use the person's next click to call `client.connect` on a new
popup, then call `client.new`. This gives the run a fresh connection ID and
OAuth state. The example above does this on each activation.

The application can close its endpoint. The foreground documents also ask
the browser to return the person to the application, which may be suspended
until it becomes visible. A denial or failure page sends any report first,
draws its message and requests a local window close. A refused close may
leave the connection usable for another application page. After sending a
proof, Prover closes through the transport and retires its endpoint even if
the browser leaves the window visible. Neither a close request nor a
departure confirms receipt of an outcome.

To stop a live run, call `connection.close()` or abort the signal passed to
`proveUserIdentity`, which closes the connection too. Either produces a `closed`
lifecycle update and rejects with `CeremonyError.status = closed`; an aborted
signal starts nothing. An application wanting a separate cancellation label
records its own intent.

A Ceremony is one-shot. There is no resume API. Sequential binding to a
surviving connection remains possible after a clean terminal outcome, but
reuses the ID and OAuth state. Only a fresh connection separates the next
run from delayed records after an uncertain end. A retained port can carry
`navigate` after isolation even when the browser has severed direct control.
If `connection.canNavigateAway` is false on a connected peer, a new run
rejects at `prefetch-dispatch` before navigation and leaves the port alone.
An absent snapshot allows the normal attempt. Control can still be lost
before provider navigation. Discard subscriptions when the consuming
view is removed. Optional opener-independent fallback requires matching popup
adapters in the application and [distribution build](distribution.md#bridge-and-popup-integration).

## Embedded browsers

Wallet in-app browsers cannot run the popup. The popup package tells an Android
WebView, a React Native WebView or an iOS app's WebKit before any window
(`PopupWindow.embedded`), and opens none there (see the popup package's
[connection docs](../../popup/docs/connection.md)). Send people there to the
system browser before they start a ceremony. Elsewhere a run whose popup fails
`popup-unsupported`, as where a blocker refuses the window, fails alone, and the
next run tries a popup again.
