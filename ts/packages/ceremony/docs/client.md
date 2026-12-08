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
composition; window creation and closure remain application-owned.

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
          // Keep this application's failed popup available for inspection.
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
The code verifier is sent only after CCDP-origin Prover readiness.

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
`fromAnchor` popup's anchor at Prefetch; `launchUrl` is that same Prefetch URL
(for a handoff from the start, the link's page: see [Embedded browsers](#embedded-browsers)).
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

`PlatformId` is derived from the closed catalog (`google`, `x`, `github`). Display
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

[CCDP UI messages](../src/ccdp/uiMessages.ts) groups stage labels, document UI text,
error-page text, and translations of popup error codes. Popup returns programmatic
errors; ceremony translates them before display or forwarding. Unexpected
exceptions retain their bounded opaque text for debugging.

`proveUserIdentity()` resolves either `{ status: 'denied' }` or an accepted result
containing separate `identity` and `oauthProof` values:

- `identity`: exact platform ID, OAuth client ID, user ID and user name, plus
  their `idNode` and `handleNode`. The user ID is Google's signed `sub` or the X
  or GitHub account ID; the name is Google's signed email, X's username or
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

Ceremony closes the supplied connection only when the run's signal aborts, or
where `new` hands off from the start over one `client.connect` made (see
Embedded browsers), never after success or denial. The example chooses automatic closure; an application
may instead continue its own flow in the popup. Late CCDP traffic becomes inert
after settlement.

To stop a live run, call `connection.close()` or abort the signal passed to
`proveUserIdentity`, which closes the connection too. Either produces a `closed`
lifecycle update and rejects with `CeremonyError.status = closed`; an aborted
signal starts nothing. An application wanting a separate cancellation label
records its own intent. A handoff from an [embedded browser](#embedded-browsers)
has no connection to close: aborting the signal ends it as the person's Cancel
does, and a `handoff.render` calls its view's `close`.

A Ceremony is one-shot. Loss, reload or retry requires fresh OAuth and a new
ceremony ID; there is no resume API, though a pending handoff resumes on
its own after a reload. Discard subscriptions when the consuming
view is removed. Optional opener-independent fallback requires matching popup
adapters in the application and [distribution build](distribution.md#bridge-and-popup-integration).

## Embedded browsers

Wallet in-app browsers cannot run the popup. The popup package tells an Android
WebView, a React Native WebView or an iOS app's WebKit before any window
(`PopupWindow.embedded`), and
opens none there; elsewhere the first run tries the popup, whose connection
fails `popup-unsupported` and records the browser. Either way
`PopupWindow.supported` is then false there (see the popup package's
[connection docs](../../popup/docs/connection.md)). Configure a handoff when
creating the client, and `client.new(...)` in a browser told before any window
hands the ceremony to the system browser from the start, over a connection whose
creation made no window, even one the page chose to try after
`PopupWindow.forget()`, whose blocked anchor's navigation `new` cancels (a window
made there runs as a popup); in one learned from
outcomes, the first run goes on as a handoff on the same page, with no other
tap (its popup's failure never shows, the handoff's link does), and later runs
hand off from the start
([Ceremony handoff](../../../../specs/ceremony-handoff.md)):

```ts
const client = await createCCDPClient({
  oauthBridge: bridgeOrigin,
  handoff: {
    store, // { put, get }, reachable from both browsers: see below
    ledger, // the notary for runs in the system browser
    // Words read from the operation's bytes; throwing refuses an operation you don't know.
    describe: (operationDomain, transactionData) => {
      if (!equalBytes(operationDomain, linkWalletDomain)) throw new Error('Unknown operation')
      return `Link wallet ${toHex(transactionData)} to your account`
    },
    // Optional: how this wallet's browser opens the system browser, where you saw it do so.
    systemBrowser: (url) => (rabbyOnAndroid() ? () => window.open(url, '_blank') : undefined),
  },
})
```

The store is write-once: `put` refuses a key that already holds a value. Once
`put` resolves, `get` returns the value from either browser, so a store whose
reads can lag its writes does not fit. It accepts values of 262144 characters,
keeps each record for an hour after writing it, and should discard it soon
after.

Where it hands off from the start, `client.new(...)` then returns a ceremony whose
`launchUrl` is the link's page (a run that goes on as a handoff keeps its
Prefetch URL), and `proveUserIdentity()` shows the link to
copy, an Open button where `handoff.systemBrowser` gives a way to the system
browser, and a wait. libID knows no wallet's way itself: wallets differ, and a
way that loads the link inside the wallet instead strands the person there.
Where Open loads the link inside the wallet instead, on the requesting page's
origin, as it does in some wallets, the page there closes itself where it can,
and otherwise offers to start again from the requesting page (an `unusable`
view for a `requester` link, with `restart`), since some wallets give no way
back; a link pasted into another tab of the wallet offers the link first
where the wallet's engine tells it (`tryHere` runs it there), and again once a
run there fails, and otherwise runs first, and starts again once a run there
fails recording the browser (another failure shows `ready` again), while one
pasted over the
waiting page itself is dropped there; the waiting page offers only
the link (a `link` view with `stayed`), and, where the link loaded within 30
seconds of a tap on Open, later handoffs from that origin in that wallet offer no
Open.
When the result returns, it shows the account and delivers the result once the
person confirms it, as a popup run would deliver it. An application that shows
the account itself and acts on it only on the person's own deliberate step,
such as a transaction they sign, sets `handoff.confirm: false`; the result is
then delivered at once. The connection passed to
`new` plays no part there: the popup package created no window for it, which
in some wallets would replace the page, and `new` closes it, cancelling a
blocked anchor's navigation, so closing it again cancels nothing (one
constructed independently, handed off wherever `PopupWindow.supported` is
false, stays its creator's to close); Cancel, or aborting the signal, rejects the run with status `closed`. There `new` requires the
`handoff.ledger`, which the system browser runs on. A reloaded page resumes the
pending handoff when it creates a ceremony with the same platform, version,
inputs and page. A Request holds at most about 70 KB of transaction data; a
larger one rejects `proveUserIdentity()`.

The link opens the requesting page, or `handoff.page` when set, in the system
browser. That page's origin must be one the Bridge admits as an application
origin (`allowedAppOrigins`); the requesting page's own origin is recommended.
It must create the client as it loads, without redirecting first: the client clears the link from the address bar before its first
fetch, then shows the `describe` text and runs the ceremony from the person's
tap; in a browser `PopupWindow.embedded` tells, it shows the link to copy first
and runs only at the person's request (`tryHere`). It offers that run in a
browser libID recorded too, since the record may
come from a failure that does not repeat there: starting it clears the record
(`PopupWindow.forget()`), and a run that records the browser again offers the
link to copy instead, or to start again where the requesting page waits in that
browser; where `PopupWindow.embedded` tells the browser, a run that fails, recorded
or not, offers the link first again. Clearing the address does not clear the page's navigation entry: the
link stays readable for the page's life in
`performance.getEntriesByType('navigation')[0].name` and
`navigation.activation.entry.url`, which analytics, monitoring and session
replay scripts read and report whenever they load. A service worker
controlling the page gets the whole link as the navigation request's `url`. When the link opens a tab
already showing the page, the client hides the `hashchange` that carries it from
listeners added after the client, but not the Navigation API's `navigate` and
`currententrychange` events. Point `handoff.page` at a
page that loads no such scripts, outside any service worker that records request
URLs, and keep session replay on the requesting page
from recording the element that shows the link while the person waits
(`libid-dialog` unless `handoff.render` draws it).
The result is sealed to a key that stays in the requesting page's browser (in
its origin's storage while the handoff is pending), so a leaked link does not
reveal the person's identity. Until the ledger accepts its proof,
treat a handed-off identity as unconfirmed.

### Drawing the handoff

libID draws both sides in its own dialog unless `handoff.render` draws them.
It receives each [`HandoffView`](../src/ccdp/handoff/handoff.ts) in turn, to
draw in place of the one before, then `null` once the handoff closes. It draws
in the client's own document, whose window the guards below watch. A page shows
one handoff at a time: a new one ends the one before, as its Close does, and
replaces it at once; but a page waiting on a run it handed off keeps that run
and drops a link it captures, as a wallet page given its own run's link: only
that page opens the run's Result. A `render` that draws later,
as after loading its code, returns a promise that settles once it has. Each call
replaces the one before, even one still drawing: nothing draws after a later
view, or after `null`.

```ts
import { flushSync } from 'react-dom'

handoff: {
  store, ledger, describe,
  // Drawn before `render` returns, when the pause below starts.
  render: (view) => flushSync(() => setHandoffView(view)),
}
```

The client keeps the guards whoever draws: `start` and `accept` ignore an
event other than the person's own click or key press in that window, one before
their view is drawn, and one within half a second of that or of the window regaining focus or
turning visible; `open` does
nothing outside the person's activation; a framed page gets the `embedded`
view and never `ready`; a page Open just loaded inside the wallet gets
`unusable` with reason `requester`, or, where it cannot start again from the
requesting page, the `embedded` view without `tryHere`; otherwise a page in an
embedded browser gets the `embedded` view first, with `tryHere`, which shows
`ready`, and again after a run tried there fails, its `tryHere` showing that
failure on `ready` (without `tryHere` where the store did not answer the page's
read); and elsewhere a run that fails where libID records popups failing
gets it, or, unframed, `unusable` with reason `requester` for a link pending in
its own storage, instead of another `ready`; a replaced view's functions do nothing but
cancel the event they get, and nothing shows once the handoff closes. A `render`
that throws on a view ends the handoff, as Close does, and throws its error on:
a run waiting on it rejects with it as `failed`, and so does creating a client
for a link, which leaves the link to the next client. One whose promise rejects
ends the handoff as Close does, and reports its error with `reportError`. They guard against activations the person
did not mean and events other scripts cause, not against the renderer, which
runs as the application.
What only the renderer can do, since a forwarded link can bind the person's
account to someone else's operation ([Security
Considerations](../../../../specs/ceremony-handoff.md#security-considerations)):

- `ready`: show `description`, and a warning to continue only from a handoff
  the person started, with the control that calls `start`;
- `confirm`: show `account` with the control that calls `accept`;
- focus neither control as its view appears, and call every view's `close` on
  Escape;
- show `url` as text to copy, never as a link the embedded browser follows,
  which would replace the waiting page.

Call `start` with a native click on an `<a>` without `rel=noopener` or
`noreferrer`, its default action left alone, so a blocked popup still opens
through the anchor. Other events,
such as a key press or React's `event.nativeEvent`, open it with
`window.open` and cancel the element's own action. One refused under the
activation records the browser, as the popup package learns, and the view offers
the link to copy instead, or, unframed, to start again from the requesting page
for a link pending in its own storage; only where the browser exposes no activation
(`navigator.userActivation`), so a block cannot be told from a refusal, it shows
`ready` again with a failure asking to allow pop-ups. Where
`PopupWindow.embedded` tells the browser, either offers the link first again,
its `tryHere` showing that failure on `ready`. For Space, pass the
keyup, on which Firefox admits a popup, as a button acts.

### Observing the system browser's run

The requesting page observes its own run through `onEvent` and `connect`'s
`onDiagnostic`; the system browser runs the ceremony itself. For its telemetry,
`handoff.onEvent` gets each event of that run, as `onEvent` does, and
`handoff.onDiagnostic` each diagnostic of its popup connection. A listener that
throws changes nothing. The views `render` receives tell where the handoff is,
and a `ready` view's `failure` why the last run ended.
