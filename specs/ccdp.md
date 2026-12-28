---
title: Ceremony Cross-Document Protocol (CCDP)
description: libID specification for ceremony browser documents, routes, private navigation inputs, messages, events, and phases over popup transport.
---

# Ceremony Cross-Document Protocol (CCDP)

This document defines the browser protocol across the Application and
the [documents](#documents-and-routes) it uses. It owns ceremony locations,
navigations, messages, ordering, and compatibility. Authorization,
platform-proof, and final-proof semantics are defined by the normative
[common ceremony](ceremony-common.md) and
[platform ceremony](platform-ceremonies.md) specifications.

CCDP uses the authenticated logical connection defined by
[Popup transport](popup-transport.md). That specification owns authentication,
delivery, navigation, isolation fallback, and continuity; CCDP owns the protocol
carried over it. Connection authentication exposes the authenticated peer origin
to each participant, including after a fallback or replacement. Delivery remains
best effort across replacement: CCDP does not turn carrier readiness into a
delivery acknowledgement or replay messages lost during a transition.
[CCDP Distribution](ccdp-distribution.md) owns resource publication and response
policies; the [OAuth Bridge](oauth-bridge.md) owns callback ingress and its API.

## Conventions and boundary

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT",
"SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and
"OPTIONAL" in this document are to be interpreted as described in
BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all
capitals, as shown here.

The actors, tables, and protocol prose below are the CCDP version-1 contract.
Examples and the sequence diagram illustrate it. Package APIs, runtime type
decoders, UI projections, tracing integrations, and proving algorithms are not
part of this contract. The common specification's Canonical Runtime spans the
Application and its browser participants; Callback is its Redirect Runtime and
Prover owns the platform-aware browser evidence checks. A Ledger Verifier means
the downstream verification path defined in the common specification, not a
browser component. CCDP ends at browser proof delivery; construction and
submission of a ledger-specific Submission remain composition-owned.

- ASM-CCDP-01: Browser origin enforcement, authenticated popup transport, and
  the configured Application, Bridge, and Distribution code execute correctly.
  Compromised code on any of those trusted origins is outside the browser
  credential-release guarantee; sharing an origin shares this failure domain.
- ASM-CCDP-02: The OAuth Platform returns the selected profile's response to
  its registered redirect URI. Headers or navigation may sever the opener.
  Authenticated carrier fallback is optional. Without one, a severed opener
  prevents Callback from reconnecting; CCDP does not promise completion when
  no connection can be made.
- SP-CCDP-01 (depends on ASM-CCDP-01, ASM-CCDP-02): Against unrelated documents
  and origins, only the authenticated ceremony and frozen profile may release
  the captured return to Prover or initiate credential use. This does not
  defend against a compromised Application, Bridge, or Distribution, or certify
  user intent. Evidence: checked state/credential-flow invariants and supporting
  conformance tests, not proof of cryptographic soundness.

## Actors and origins

An actor is an operator or external system. An origin is the exact
scheme/host/port authority used by browser security checks. A site is only the
browser's schemeful registrable-domain grouping: same-site actors may remain
cross-origin and do not gain authority over each other.
`Application` denotes both the actor and its top-level browser document when
the distinction is immaterial.
The CCDP participants are Application, Prefetch, Callback, and Prover. A
recipient is the participant receiving a message; a composition is application
logic which uses CCDP alongside other flows.

| Actor | Browser authority | Responsibility |
|---|---|---|
| Application | application origin | hosts the application document, owns the operation and ceremony state, and drives the protocol |
| OAuth Bridge | OAuth bridge origin | publishes ceremony configuration, serves the complete Callback document obtained from the Distribution with bridge-owned inputs, and owns OAuth registrations. For Telegram it also holds the confidential client secret and relays the token swap, so it sees the user's Telegram identity |
| CCDP Distribution | CCDP origin | contains the versioned [resources](#documents-and-routes) and proving assets used by any number of OAuth Bridges; it may be the canonical libID distribution or an operator-selected replacement |
| OAuth Platform | OAuth-platform origin set | hosts authorization/login documents and issues the OAuth return |

The Application and OAuth Bridge may be operated together or independently;
the selected CCDP Distribution may be published by either party or another
one. Their origins may be same-origin, same-site, or cross-site. CCDP assumes
none of those relationships. Browser authority is always established against
an exact origin. A composition which continues the live popup connection after
CCDP has the additional requirements below.

The OAuth redirect URI terminates on the bridge origin. The OAuth Bridge serves
CCDP's self-contained Callback artifact with its deployment inputs already
inserted; artifact retrieval happens server-side, independently of OAuth
requests. Callback captures and clears the OAuth return, then selects its
bundled CCDP implementation without another browser request.

Multiple independently operated OAuth Bridges may select the same CCDP
Distribution through its `ccdpOrigin`. The Distribution keeps no Bridge
registry or reciprocal allowlist and exposes identical public CCDP resources
across that relationship.

## Composition boundary

CCDP does not define documents, messages, or policy outside the ceremony. A
composition may use the same popup and connection before or after CCDP, but
those steps remain outside this protocol.

- REQ-CCDP-01: The Composition MUST obey the popup transport's continuity and
  origin rules when reusing the connection beyond CCDP. Necessity: completion
  does not transfer control to an unauthenticated document.

Carrying the live connection beyond Prover requires the next document to use
the exact CCDP origin; same-site placement is insufficient. All code on that
origin shares one browser authority and must therefore be mutually trusted.

## Documents and Routes

**Resources** collectively means Prefetch, Callback, Prover, and
Worker. Authorization is an external document, not a CCDP resource.

### Prefetch `GET /prefetch`

| Property | Contract |
|---|---|
| Parameters | <table><tr><th>Name</th><td><code>#ceremonyId</code></td><td><code>#platformId</code></td><td><code>#ceremonyVersion</code></td></tr><tr><th>Values</th><td>lowercase UUIDv4</td><td>exact identifier from the selected platform profile</td><td>unsigned 16-bit platform ceremony version</td></tr></table> |
| Location and context | CCDP origin; versioned, top-level, and non-isolated ceremony-popup document |
| Role | Starts the selected profile's fetches before the Application continues through [Prefetch to Authorization](#1-prefetch-to-authorization). It receives no authorization URL, OAuth return, or proof input. Once it has acknowledged dispatch, it notes the opener's authenticated origin for a Callback that returns without its opener ([REQ-CCDP-03C](#popup-and-fragment-model)). |

### Authorization `GET platformAuthorizationUrl`

| Property | Contract |
|---|---|
| Parameters | The complete frozen URL is opaque to CCDP. The selected platform ceremony version owns its parameters. |
| Location and context | Selected OAuth Platform; top-level ceremony-popup document |
| Role | Owns login and consent during [Authorization to Callback](#2-authorization-to-callback). No CCDP participant runs and no CCDP message or popup connection is exposed to this document. |
| External policy | Controlled entirely by the OAuth Platform. CCDP assumes nothing about its markup, scripts, headers, or origin transitions; it may sever the opener or browsing-context group. Callback reconnects without assuming direct window continuity. The selected platform ceremony version owns authorization request and return semantics. |

### Callback `GET redirectUri`

| Property | Contract |
|---|---|
| Location and context | OAuth Bridge origin at the fixed registered callback path `/auth/callback`; top-level, non-isolated document with complete bundled Callback code and bridge-owned deployment inputs |
| Role | Authenticates the Application during [Authorization to Callback](#2-authorization-to-callback), then privately carries the captured OAuth return in popup navigation to Prover during [Callback to Prover](#3-callback-to-prover). The return of a [renewed authorization](#proveidentity) it carries to the [renewal page](#renewal-page-get-proverrenewal) instead, without connecting to an Application. It installs no Service Worker, retains no state across navigation, and does not classify, prefetch, prove, verify, or persist a checkpoint. It requests popup closure only after drawing its own failure ([REQ-CCDP-08A](#terminal-outcomes)), except where it moves to the opener-cause page, which requests closure instead. |
| Failure and cleanup | Failure before connection acceptance is displayed locally and cannot release the return; observable failure after acceptance uses `CeremonyFailed`. A Callback that fails before acceptance because it had no opener, or one that never answered, then replaces itself with the Distribution's [opener-cause page](ccdp-distribution.md#protocol-resources) for that cause, after clearing the return ([REQ-CCDP-03A](#popup-and-fragment-model)); the navigation carries no query or Referer, and at most the ceremony ID as its fragment ([REQ-CCDP-03B](#popup-and-fragment-model)). Terminal cleanup clears retained return bytes and releases listeners and references. |

### Prover `GET /prover`

| Property | Contract |
|---|---|
| Parameters | <table><tr><th>Name</th><td><code>#ceremonyId</code></td><td><code>#applicationOrigin</code></td><td><code>#oauthQuery</code></td><td><code>#oauthFragment</code></td><td><code>#returnedAt</code>, optional</td></tr><tr><th>Values</th><td>lowercase UUIDv4</td><td>exact Application origin authenticated by Callback</td><td>captured OAuth query, including leading <code>?</code> when nonempty</td><td>captured OAuth fragment, including leading <code>#</code> when nonempty</td><td>when the navigation that loaded Callback began, in whole Unix milliseconds, in decimal without leading zeros</td></tr></table> |
| Location and context | CCDP origin; versioned, top-level ceremony-popup participant; cross-origin isolated before protocol readiness |
| Isolation replacement | `/prover/fallback` under the same versioned base path; the same Prover participant, parameters, and protocol, using the popup transport's isolation replacement when the primary response does not isolate |
| Role | Accepts the logical Application connection during [Callback to Prover](#3-callback-to-prover), then validates the retained OAuth return under the Application-selected profile and runs [Prover execution](#4-prover-execution). The selected platform ceremony owns its proof and evidence semantics. |
| Outcome and cleanup | Local proof delivery does not assert Application acceptance. Prover clears transient proving inputs and execution resources without navigating the popup, and requests closure only after sending `IdentityProof` ([REQ-CCDP-08B](#terminal-outcomes)) or drawing its denial or failure ([REQ-CCDP-08A](#terminal-outcomes)). UI is an implementation-owned projection of events. |

### Renewal page `GET /prover/renewal`

| Property | Contract |
|---|---|
| Parameters | <table><tr><th>Name</th><td><code>#oauthQuery</code></td><td><code>#oauthFragment</code></td><td><code>#returnedAt</code></td></tr><tr><th>Values</th><td colspan="3">as Prover's</td></tr></table> |
| Location and context | CCDP origin; versioned, top-level document in a window that Prover opened; not a ceremony participant |
| Role | Hands the return of a [renewed authorization](#proveidentity) to the Prover that asked for it, over a same-origin broadcast channel named by the UUID of `state`. It connects to no Application. |
| Outcome and cleanup | It drops the return once Prover answers, or once the return is 60 seconds old, and then requests closure or says what to do. |

### Worker `GET /ccdp/worker.{hash}.js`

| Property | Contract |
|---|---|
| Location and context | CCDP origin; one content-addressed module Service Worker per release, shared by all included CCDP versions. Its response sets `Service-Worker-Allowed: /`; every Prefetch registers its build-pinned URL with `scope: '/'`, following [Worker selection](ccdp-distribution.md#worker-selection). |
| Role | Supports selected-profile fetches and the popup transport's same-origin continuity mechanism, and answers page loads of both Prover routes with its own release's documents. It remains compatible with every included CCDP version, reconciles its asset cache under the [Distribution contract](ccdp-distribution.md#browser-cache-reconciliation), and does not intercept unrelated origin traffic. |

### Version list `GET /ccdp/versions.json`

| Property | Contract |
|---|---|
| Location and context | CCDP origin; unversioned JSON that the Application fetches cross-origin before Prefetch |
| Role | Names the included CCDP versions and the platform ceremony versions available through each. The [Distribution](ccdp-distribution.md#version-list) owns its grammar and response policy; the [OAuth Bridge contract](oauth-bridge.md#public-configuration) owns how the Application selects a version and client from it. |

### Warm page `GET /ccdp/warm.html`

| Property | Contract |
|---|---|
| Location and context | CCDP origin; unversioned, blank HTML that the Application frames in its own page |
| Role | Not a Participant or Resource: it runs no code, sends no message and joins no connection, and no step of this protocol depends on it. The Application frames it once it has read the version list and removes it at Prefetch readiness. The popup keeps its opener, so a browser that gives each site one process within a browsing context group can then commit Prefetch into a process that has already started. The [Distribution](ccdp-distribution.md#protocol-resources) owns its bytes and response policy. |

### Common

#### Paths and versioning

- REQ-CCDP-02: Each Participant MUST use the frozen locations, state encoding, and
  compatible version selected below without silently selecting a newer version.
  Necessity: independently deployed documents must execute one protocol.

Prefetch and Prover routes are relative to
`{ccdpOrigin}/ccdp/v{CCDPVersion}`. Worker uses the shared content-addressed path
`{ccdpOrigin}/ccdp/worker.{hash}.js`, pinned by the Distribution rather than
selected by the Application. Its hash is independent of `CCDPVersion`.
Callback executes at the frozen `redirectUri`
on the OAuth Bridge origin; the Distribution defines the public artifact the
bridge retrieves to serve it. Authorization is the external frozen
`platformAuthorizationUrl`, not a CCDP route.

Before launch, the Application freezes the CCDP origin, redirect URI, platform
authorization URL, ceremony ID, platform ID, and platform ceremony version.
This document defines `CCDPVersion = 1`. Before opening Prefetch, the Application
checks that the Distribution's version list includes that CCDP version; an
absent version makes that protocol unavailable rather than launching into a
missing route. The Application selects it in the Prefetch path, carries the
same version through OAuth `state`, and uses the
matching Prover path. Callback selects its bundled implementation from that
state; fragments and messages do not repeat the version. Google returns state
in the fragment, so the bridge cannot perform this selection at HTTP ingress.

Compatible implementation changes keep the version. A breaking fragment
grammar, navigation order, message shape, direction, ordering, or validation
rule increments it, publishes new document paths, updates the shared Worker,
and adds that version's implementation to the self-contained Callback artifact.
The Worker supports all included versions, not just the most recently visited
one. The previous version's latest compatible release, including its bundled Callback implementation,
remains available for a compatibility window, which ends when the Publisher
stops including that version.

Once that window ends, a build may omit a retired Callback implementation.
Its version then takes Callback's local unsupported-version error path before
connection setup, rather than requiring an older transport or error protocol.
The popup owns that error display; it never falls forward to a different CCDP
version or reports this failure as OAuth denial.

A later CCDP version substitutes its decimal version in the common path. The
registered callback URL stays fixed: its document includes a closed set of
supported implementations and enters the selected one directly. All browser
documents execute embedded entry code. Internal bundle names are not protocol
surface; obtaining Callback bytes from the Distribution does not change its
OAuth Bridge execution origin.

The Prefetch and Prover paths select both CCDP version and document
role.

[Platform Ceremony Version](ceremony-common.md#2-terminology) is independent
of CCDP version. The Prefetch fragment names it `ceremonyVersion`; the
`ProveIdentity` field names the same value `platformCeremonyVersion`.
Popup connection controls and the OAuth Bridge API are independently versioned
as well.

#### Popup and fragment model

- REQ-CCDP-03 (upholds SP-CCDP-01): Each Participant MUST preserve, validate, clear,
  and restrict the URL inputs according to this section before using them.
- REQ-CCDP-03A (upholds SP-CCDP-01): The Callback that fails before connection
  acceptance with no opener, or with an opener that never answers, MUST clear
  the retained return before it replaces itself with the Distribution's
  [opener-cause page](ccdp-distribution.md#protocol-resources) for that cause.
- REQ-CCDP-03B (upholds SP-CCDP-01): The Callback MUST navigate to the
  opener-cause page with no query or Referer. Its fragment is the ceremony ID
  alone when there was no opener, and empty when the opener never answered.
- REQ-CCDP-03C (upholds SP-CCDP-01): Prefetch MUST take the origin of an opener
  note only from its authenticated connection. The note is stored at the CCDP
  origin and holds that origin and the time, under the ceremony ID. A second
  origin with the same ID MUST NOT replace it. Prover removes the note of its
  ceremony when its run ends. A ceremony continues without a note when storage
  is unavailable.
- REQ-CCDP-03D (upholds SP-CCDP-01): The opener-cause page MUST clear its
  fragment, remove the opener note of that ceremony and request closure of its
  window, in this order. If the browser refuses the closure and the note is
  valid and at most 10 minutes old, the page MUST replace itself with
  `{origin}/#libid-sign-in-interrupted`, where `origin` is the noted origin. It
  sends no Referer and no ceremony ID there. In every other case it stays.

The **ceremony popup** is a reusable browsing context, not an actor or
document. It sequentially contains Prefetch → Authorization → Callback →
Prover. Navigation creates a new JavaScript heap each time; no
participant relies on document-local state surviving it. These origins may all
be cross-site, and same-site placement grants no protocol authority.

Internal fragments use URL-search-parameter encoding after `#`. Producers emit
each named field exactly once in the displayed order; a field marked optional
may be left out. Receivers unwrap at most one outer popup-transport continuity
envelope (`REQ-POPUP-CONT-08`) when present, then require the exact CCDP field
set, allow each optional field to be absent, reject duplicates, and otherwise
do not depend on parameter order.

Prover's `returnedAt` appears at most once. A Callback that sends it MUST also
forward the return of a renewed authorization to the renewal page.

The Prefetch, Prover and renewal routes have no query. Their fragments are never sent
in HTTP requests and are copied and cleared before rendering, storage, or
network use. Prover's `oauthQuery` and `oauthFragment` are the sole internal
credential-bearing navigation fields. They preserve the original two URL
components separately, including empty values, with one outer
URL-search-parameter encoding layer; decoding that layer reproduces the
captured components without normalization or merging. The selected profile's
OAuth parser handles their contents later.

Callback constructs this fragment locally for the frozen CCDP-origin Prover;
the Application receives neither the return nor the navigation target.
The Prover captures and clears it before use. Any internal isolation
replacement preserves the captured fragment and clears it again on arrival.
No participant deliberately includes the captured return in a request query,
connection notification, signaling record, Worker record, telemetry, or error.
Opaque dependency error text follows the
[CeremonyFailed boundary](#ceremonyfailed), which does not promise automatic
redaction. Proofs and other proving inputs never enter
navigation fragments. The OAuth-platform-mandated query on `redirectUri`
remains the sole credential-bearing HTTP-request URL.

CCDP version 1 bounds these URL inputs. Browsers serialize URL components as
ASCII, so each character in the first three rows is one byte.

| Input | Bound | Enforced by |
|---|---|---|
| Captured OAuth return: query and fragment together, `?` and `#` included | 32768 characters | Callback before connecting; the selected profile's OAuth parser |
| Prefetch or Prover caller navigation fragment (after unwrapping at most one `@libid/popup` continuity envelope), `#` included | 65536 characters | the receiving document; Callback before navigating to Prover |
| OAuth return field name | 64 characters | the selected profile's OAuth parser |
| OAuth return field value, once decoded | 8192 UTF-16 code units | the selected profile's OAuth parser |

Each listed participant refuses an input beyond its bound.

CCDP is connection-neutral. It defines which document runs at each location,
which participant initiates each navigation, what each message means, and their
order. Each recipient validates its permitted inbound messages and enforces
direction and state before acting.

#### Origin policy

- REQ-CCDP-04 (upholds SP-CCDP-01): The CCDP participants MUST enforce the connection
  ID and origin restrictions below before accepting a protocol gate, releasing
  the OAuth return, or accepting proof work.

Origins use the canonical-origin and loopback rules owned by
[Popup transport](popup-transport.md#6-origin-allowlists-and-binding), including
its HTTP exception for exact `localhost` and `127.0.0.1` hosts at any valid port.
Different ports, schemes, or those two hostnames remain different origins.
URL-bearing fields retain their own path/query/fragment contract. The exception
does not relax OAuth-platform TLS, external-resource policy, or browser secure
context and isolation requirements.

The Application uses the ceremony ID as the popup connection's Connection ID.
Its popup-origin allowlist contains the exact OAuth Bridge origin of the frozen
`redirectUri` and the exact configured CCDP origin, deduplicated when equal.
It accepts `prefetch-dispatch.finished`, `prover.started`, `IdentityProof`, and
`UserDenied` only from the authenticated CCDP origin; admission of the Bridge
origin does not authorize those messages.

One CCDP Distribution serves Applications admitted by any number of independent
OAuth Bridges without a Distribution-wide allowlist. Prefetch admits `*` for
public asset fetching while still authenticating its exact Application peer.

Callback exact-authenticates the Application against its containing OAuth
Bridge's deployment allowlist under REQ-POPUP-ALLOW-01 and REQ-POPUP-ALLOW-02,
before navigating with the captured return to the configured CCDP origin.
The popup endpoint owns member validation and admission; Callback checks the
input list's structure and that the configured CCDP origin is a literal member.
It sets
`applicationOrigin` in the Prover fragment from that connection's
authenticated peer origin, never from OAuth parameters, request headers, a
pattern member's spelling, or an Application-supplied value. Prover requires
that field to satisfy the canonical origin rule above and to contain no `*`,
and admits only that exact `applicationOrigin`. Every
document reading the field back applies the same two checks. Its connection
authenticates the peer against that exact origin before readiness or proof
requests, including after an isolation replacement or fallback-carrier
selection. Missing or invalid origin input, an unavailable authenticated peer
origin, or an origin mismatch fails locally before protocol readiness; it
never falls back to open admission.

This is defense in depth against the opener navigating to another origin
between Callback authentication and Prover's fresh handshake: a retained window
reference alone does not preserve its document's origin. The fragment carries
Callback's restriction, not proof of the peer's origin; connection authentication
still establishes that. No additional handshake or configuration fetch is needed.
This check does not protect against compromised code on an already trusted origin
or change downstream proof verification.

Authenticated carrier fallback is optional and follows the popup transport's
authentication rules when configured at both endpoints. CCDP defines no
signaling-service contract or mandatory fallback configuration. Without an
available fallback, loss of the opener prevents Callback connection acceptance:
it fails locally, releases no return, and sends neither `CeremonyFailed` nor
`UserDenied` over a nonexistent connection. Prover's same-origin isolation
replacement does not repair this earlier failure.

The public Callback artifact contains no Bridge policy; the serving Bridge
inserts its trusted configuration. Server-side artifact retrieval does not
replace Callback's credential-release check. Asset caching and popup-connection
construction are outside CCDP.

## Messages

- REQ-CCDP-05 (upholds SP-CCDP-01): The Recipient MUST enforce the message
  shapes, permitted directions, state guards, and cardinalities in this section.

The following table is the complete CCDP version-1 message set.

| Message | Direction | Accepted after | Cardinality and effect |
|---|---|---|---|
| [`ProveIdentity`](#proveidentity) | Application → Prover | `Event(prover, started)` | exactly once; selects the profile for OAuth validation and proof execution |
| [`IdentityProof`](#identityproof) | Prover → Application | `ProveIdentity` and valid OAuth acceptance | at most once; ends the Prover run |
| [`UserDenied`](#userdenied) | Prover → Application | `ProveIdentity` and valid OAuth denial | at most once; reports platform denial without a technical error |
| [`CeremonyFailed`](#ceremonyfailed) | Prefetch, Callback, or Prover → Application | connection acceptance | at most once; reports technical failure and ends the run |
| [`Event`](#event) | Prefetch, Callback, or Prover → Application | connection acceptance and the event's documented emission point | core occurrences follow the [event catalog](#core-events); additional observations do not advance the protocol |

Every recipient requires a plain record with the exact fields, types, and bounds
defined below. Unknown fields, coercion, normalization, defaults, and
unrecognized discriminators are invalid. Messages outside the listed direction,
predecessor, and cardinality are invalid. Unknown discriminators and decoder
rejections fail the logical connection under REQ-POPUP-MSG-04; they are not
silently ignored. A structurally valid message violating direction, predecessor,
or cardinality fails an active ceremony without performing the invalid action.
Denial, proof delivery, failure, and Application-local cancellation
make later valid CCDP messages inert even when they race in transit; transport
validation still applies.

### Wire limits

These bounds are part of CCDP version 1, not deployment choices. Producers and
recipients use the same bounds, including for otherwise unknown extension
events. Text lengths count UTF-8 bytes; bounded text is nonempty and contains
no Unicode `Cc` control characters. The selected platform may impose stricter
semantic constraints on its own fields and proof.

| Field | Accepted values |
|---|---|
| Platform IDs, event names, and attribute names | ASCII matching `^[a-z][a-z0-9-]{0,63}$` |
| `ProveIdentity.platformCeremonyVersion` | Integer from 0 through 65535 |
| `ProveIdentity.clientId`, `IdentityProof.identity.oauthClientId` | Bounded text, at most 512 bytes |
| `ProveIdentity.clientCredential`, when present | 1–512 ASCII bytes in `0x21`–`0x7e` |
| `ProveIdentity.redirectUri` | Bounded text, at most 2048 bytes; also satisfies the URI contract below |
| `IdentityProof.identity.userId`, `IdentityProof.identity.userName` | Bounded text, at most 255 bytes; also satisfies the selected profile's identity encodings |
| `CeremonyFailed.message` | Bounded text, at most 2048 bytes |
| `Event.instrumentation.operationId`, when present | Bounded text, at most 64 bytes; absent on core events |
| `Event.instrumentation.attributes`, when present | Plain record with at most 16 entries |
| String attribute values | Bounded text, at most 128 bytes |
| Numeric attribute values | Finite numbers |

`Event.timestamp` is finite and nonnegative. Boolean attribute values are also
accepted. Empty instrumentation and attribute records are valid; empty text
values are not. Other encodings, including nullable fields, follow their
message and profile definitions. A malformed or over-bound extension is not
an ignorable unknown event: it fails decoding under REQ-POPUP-MSG-04. Producers
bound observations and failure text before sending them.

### ProveIdentity

```ts
interface ProveIdentity {
  type: 'prove-identity'
  platformId: string
  platformCeremonyVersion: number
  clientId: string
  redirectUri: string
  codeVerifier: string | null
  notaryAddress: string | null
  clientCredential?: string
}
```

The Application sends the exact `platformId` and `platformCeremonyVersion`
selected at launch. Prover requires that pair to be supported by its loaded
implementation; this message selects its profile. The message is valid only after
`Event(prover, started)`. The remaining fields are the frozen client
identifier and redirect, derived code verifier, resolved notary address, and
optional public token-exchange credential.
`redirectUri` is the canonical OAuth Bridge origin with the fixed
`/auth/callback` path and no
query or fragment. The Application derives it before OAuth; public bridge
configuration carries no redirect field. The OAuth return is already retained
by Prover and is not repeated in the message.
Starting Prover initiates OAuth validation; it does not assert acceptance or
mean that proof generation has already begun.

`codeVerifier` is null for a profile without PKCE; otherwise it is the canonical
verifier derived under [common §7](ceremony-common.md#7-pkce-construction).

`notaryAddress` may be supplied for any platform; a non-null value follows the
[origin policy](#origin-policy). The Application can pass its resolved address
uniformly without knowing which platforms use notarization. The selected
platform ignores it when unused and requires a non-null address before starting
work that needs notarization. The local HTTP exception needs no client option or
environment override. A remote HTTP address is rejected, never upgraded or used
as a downgrade fallback.
The Application selects and freezes a supplied address before OAuth. Prover
validates it before credential use and, when needed, derives the profile's
transport URLs from that same origin for all sessions, including the GitHub
token request. Scheme conversion and endpoint paths do not select a different
notary authority. It neither selects defaults nor
accepts a separate profile, ledger identifier, hash, or testnet flag. The address
changes network routing, not the proof statement or trusted signing keys.

When present, `clientCredential` is the nonempty printable ASCII value
without whitespace frozen from the selected public platform configuration.
Application forwards it unchanged; null, empty, wrongly typed, or
whitespace/control-bearing values are invalid. The selected platform requires
it before an exchange that needs it, and otherwise does not use it. GitHub
uses it as `client_secret`. It is public application configuration, not a user
access token, a signing key, or proof of the caller's authority. Prover performs
no configuration fetch.

The Application origin is trusted for this transient input because it already
supplies the operation being authorized. It retains the authorization nonce;
only the derived code verifier crosses this boundary. The message contains no
authorization digest or operation data.

Prover exact-validates the CCDP record and selected platform/version before
credential use. That profile parses the retained query/fragment pair, enforcing exact
transport, fields, client/redirect checks applicable to the response, and
success/denial grammar. It matches OAuth `state` to
`v<CCDPVersion>.<ceremonyId>` using the versioned resource and the ID of the
authenticated logical connection, not a second caller-selected expected state.
Each return is consumed once, and no second `ProveIdentity` can restart the
run.

Where the profile allows a renewed authorization, Prover MAY replace a
credential that it has not sent and whose measured lifetime has passed. It MUST:

- discard that credential first;
- open the authorization only on a user action;
- use a fresh unpredictable `state`, `v<CCDPVersion>.renew.<lowercase UUIDv4>`,
  that it sends in no message to an Application;
- accept one credential, from the
  [renewal page](#renewal-page-get-proverrenewal) of its own origin and for such a
  `state`. A denial or a malformed return ends the run only for the latest one.

The request is otherwise unchanged. Once any byte of a token request is sent,
Prover MUST NOT accept another return. Prover offers a renewed authorization
only when its fragment carries `returnedAt`.

### IdentityProof

```ts
interface IdentityProof {
  type: 'identity-proof'
  identity: {
    platformId: string
    oauthClientId: string
    userId: string
    userName: string
  }
  proof: unknown
}
```

`identity` is a separate, exact-shaped record of prover-extracted strings:
platform identifier, OAuth client identifier, user identifier, and `userName`.
`userId` is the profile's raw id (the signed `sub` for Google), and `userName`
its raw handle string (the signed email for Google),
not a folded handle or display label. The rules and the fold belong to the
Proving Circuit, which outputs the handle node, under platform REQ-PLAT-08A
through REQ-PLAT-08C.
The selected platform validator checks their
encodings and the platform/client binding to `ProveIdentity`.
`proof` is the exact value defined by that platform ceremony version, without
a nested identity copy. CCDP treats the proof as opaque; adding a platform does
not change this message. Neither browser endpoint cryptographically verifies
the delivered result; identity is non-authoritative until ledger verification.
This browser delivery is not the common specification's ledger-specific
Submission. The composition adds its retained authorization and dispatch inputs
without changing the delivered evidence.

### UserDenied

```ts
interface UserDenied {
  type: 'user-denied'
}
```

`UserDenied` reports only a valid, ceremony-bound OAuth-platform denial discovered
by Prover while validating `ProveIdentity`. The Application resolves
`{ status: 'denied' }`. Prover sends it before token exchange, proof execution,
or proving-operation events, never as a substitute for a failure.

Malformed, mismatched, or otherwise invalid OAuth returns use `CeremonyFailed`, not
`UserDenied`. Denial has no acknowledgement and does not navigate the popup;
Prover requests closure once the denial is drawn, as for a failure
([REQ-CCDP-08A](#terminal-outcomes)). Application cancellation is local, not a CCDP message; see
[Terminal outcomes](#terminal-outcomes).

### CeremonyFailed

```ts
interface CeremonyFailed {
  type: 'ceremony-failed'
  event: string
  message: string
}
```

`CeremonyFailed` reports an observable technical failure after connection
acceptance from whichever of Prefetch, Callback, or Prover is active. `event`
is the nonempty, bounded, code-owned name of the failing core or
implementation-defined operation; it is not a UI
stage and need not have an earlier notification when failure preceded emission.
`message` is bounded, opaque display text. Producers may preserve a caught
error's message or a thrown string, removing control characters and bounding
its length. They do not serialize exception objects, stacks, nested causes, or
arbitrary objects. There is no required code, reason enum, code-to-text mapping,
or automatic credential-redaction guarantee: dependency error text may contain
sensitive details. Recipients render it as text, never markup or control data,
and exclude it from telemetry exports. The Application rejects the live ceremony.

`CeremonyFailed` itself never carries a reason. The one reason a Client may
expose is `authorization-expired`: the Prover reports it in the `platform-refusal`
extension event's `reason` attribute before failing the same operation, when the
platform refused the token request with its measured answer to an expired
authorization code after that code's measured lifetime. A Client that understands
it sets it on the failure it raises for that operation; one that does not ignores
the event as any unknown extension.

Failure before connection acceptance has no CCDP path. Its display text may be
rendered locally; an undeliverable report records a fixed local diagnostic,
not the opaque error text. Reporting failure changes neither cleanup nor the
ceremony outcome.

### Event

```ts
interface Event {
  type: 'event'
  event: string
  phase?: 'started' | 'finished'
  timestamp: number
  instrumentation?: {
    operationId?: string
    attributes?: Record<string, string | number | boolean>
  }
}
```

- REQ-CCDP-06: Each Participant MUST emit and interpret the core events, extension
  boundary, and timestamps defined below. Necessity: readiness gates and
  observations must have the same meaning at independently deployed endpoints.

One event stream carries protocol readiness, operation timing, and additional
platform observations. The same observations can drive UI or tracing; they do
not require separate wire protocols. `Event(name, phase)` below abbreviates
this record, not a distinct message type.

`event` is a nonempty core or implementation-defined operation name. `phase`
marks an operation's start or finish and is omitted for a single-shot
observation. `timestamp` is a finite, nonnegative
occurrence time in milliseconds on the browser's epoch-relative performance
timeline.

`instrumentation` is an optional plain record containing only the optional
fields shown above. Its `operationId` is a nonempty identifier pairing repeated
concurrent instances of the same operation. Its `attributes` is a bounded plain
record of event-defined scalar measurements or facts; numeric values are finite.

Optional fields are absent when unused, not null. Event names, attribute names,
string values, and record sizes follow the [wire limits](#wire-limits). Names and
attribute meanings are code-owned, not supplied by OAuth returns or callers.
No event contains a UI stage, display label, progress percentage, overall
ceremony status, or error text. Technical failure uses `CeremonyFailed`.

#### Core events

The catalog includes Application-local observations so a complete timeline has
one vocabulary. A **local** occurrence is not sent over CCDP. All other listed
occurrences are required `Event` messages from the indicated document when
their conditions are reached. Interrupted operations need not finish, and an
inapplicable operation emits nothing.

| Event | Start | Finish or observation |
|---|---|---|
| `prefetch-dispatch` | Application, locally before the first Prefetch navigation | Prefetch, after authenticating the connection, registering the Worker, and dispatching selected-profile fetches. Permits Authorization navigation; downloads need not be complete, apart from the profile's first wave. |
| `authorization` | Application, locally when initiating Authorization navigation | Callback, after capturing the OAuth return and authenticating the Application, before navigating to Prover. Includes the return and connection setup; asserts neither approval nor pure user-consent duration. |
| `prover` | Prover, after isolated connection readiness and installation of its CCDP handlers. Permits `ProveIdentity`; does not assert OAuth acceptance or ZK execution. | Application, locally after accepting `IdentityProof` under the selected profile's browser checks and assembling its result. Prover never sends this finish over CCDP. |
| `prover-fallback` | — | Prover, once after an isolation replacement, with the replacement navigation's start timestamp and no `phase`. See [Fallback timing](#fallback-timing). |
| `token-fetch` | Prover, when starting to obtain a usable access token | Prover, when that token is available, without waiting for its final attestation |
| `token-attestation` | Prover, when starting work to obtain the token attestation | Prover, when the complete attestation passes its required structural, request-binding, and commitment/opening checks |
| `identity-fetch` | Prover, when starting the platform identity request | Prover, when its response has been received and parsed |
| `identity-attestation` | Prover, when starting work to obtain the identity attestation | Prover, when the complete attestation passes its required structural, request-binding, and commitment/opening checks |
| `zk-proof-preparation` | Prover, when starting input and proving-backend preparation | Prover, when both inputs and backend are ready |
| `zk-proof-generation` | Prover, when starting witness execution | Prover, when the ZK proof has been generated |

`prover-fallback` is the only single-shot core event. Each core operation has
one start and, on success, one finish per ceremony; these occurrences omit
`instrumentation.operationId`. X and GitHub use all six proving operations;
their token can become available before its attestation finishes. Google uses
only the two ZK operations.

The six proving operations start only after `ProveIdentity` and valid OAuth
acceptance. They may overlap according to the selected profile's dependencies.
Backend and input preparation need not wait for final attestations; proof
delivery still waits for all required evidence. Events describe logical work,
not a required scheduling algorithm or mutually exclusive execution intervals.
No event adds browser cryptographic verification of proofs or attestations.

`prefetch-dispatch.finished` and `prover.started` are protocol gates, each
accepted exactly once from its designated document at the matching phase.
`authorization.finished` is emitted once before Callback departs, but does not
require acknowledgement or introduce another gate before Prover readiness.
Instrumentation or extension events cannot satisfy, duplicate, or bypass a gate.

#### Extensions and observation

Implementations and platform-version modules may add operation pairs or
single-shot events without changing the message shape or core meanings.
Extensions cannot reuse a core name for a different operation. Receivers
validate the envelope and may ignore unknown extension names or attributes;
they never treat those as readiness, cancellation, or success. Core names with
wrong phase, sender, order, or cardinality are invalid, not extensions.

Repeated overlapping extension operations use `instrumentation.operationId`
to pair starts and finishes; the identifier has no routing or authorization role and must not
reuse ceremony IDs, OAuth state, credentials, or identity values. Observations
and attributes contain no OAuth parameters, URLs or origins, identity data,
proofs, witnesses, attestations, or raw exceptions.

The producing document may expose the same event locally before forwarding it
to Application. Local observers require no Application roundtrip. Required
events are emitted regardless of subscriptions; internal protocol handling
precedes observer filtering, and observer/exporter failure cannot interrupt it.
Application may merge local and remote events and derive UI stages, terminal
status, or tracing spans. Such projections and telemetry export policy are
outside CCDP, not additional messages or authorities.

#### Timing

Record the occurrence time as `performance.timeOrigin + performance.now()`
when an operation starts or finishes. Preserve that timestamp across forwarding
and delayed delivery; receipt time is not operation time. Independently running
operations may overlap, and retrospective observations may arrive after later
timestamps. Protocol ordering follows authenticated state and messages, never
timestamp sorting.
These browser observations are not the authenticated evidence timestamps of
common §10 and never supply proof validity or metadata ordering.

Start/finish differences measure operation intervals. Do not sum overlapping
intervals as total elapsed time, fabricate a finish after context loss, or turn
missing observations into zero-duration work. Resource observations distinguish
requests, shared-flight joiners, and actual network retrievals; a joiner or
cache hit is not another download. The event model adds no separate collector,
network export, or measurement acknowledgement.

#### Fallback timing

The isolation replacement occurs during connection establishment, before
ordinary CCDP delivery is available. The fallback document therefore records
its [navigation time origin](https://www.w3.org/TR/hr-time-3/#sec-time-origin)
as the occurrence timestamp of `prover-fallback`. Once its connection is ready,
it sends that observation retrospectively, before `Event(prover, started)`.
The successful non-replacement path emits no `prover-fallback`.

`prover.started.timestamp - prover-fallback.timestamp` measures replacement
navigation, document loading, and work up to Prover readiness. It excludes
source-document work before navigation, such as preserving a port, and is not
the exact additional cost against a hypothetical successful DIP path. This
requires no stored timestamp, pre-authentication message, extra handshake, or
new CCDP phase. If connection establishment fails, the observation stays local;
it does not invent readiness or a completed interval.

## Security Considerations

CCDP upholds SP-CCDP-01 under ASM-CCDP-01 and ASM-CCDP-02. Authentication
protects against other origins, not malicious scripts already served by a
trusted origin. Callback's carried `applicationOrigin` is a restriction that
Prover authenticates against, not independently authenticated evidence.

A compromised Application can supply an operation the user did not intend.
A compromised Bridge or Distribution can replace browser code and observe or
withhold credentials. Browser isolation enables proving; it does not remove
those code-supply-chain trusts. OAuth state binds a live ceremony, not human
understanding of consent.

CCDP supplies no durable OAuth/proof recovery or guaranteed cancellation of
already dispatched work. Background suspension, lost connections, and document
replacement can prevent progress. A missing event or closed popup is never
success or valid denial. Error text is deliberately useful for local debugging
and is not guaranteed to be credential-free; the `CeremonyFailed` and `Event`
contracts separate it from exported observations.

The selected platform and common ceremony rules own proof soundness, identity
extraction, replay, freshness, and trust-root lifecycle. Browser structural checks
do not authenticate notary signatures or verify generated proofs. Omitting
those early checks delays some forgery/mismatch rejection to the Ledger
Verifier; it changes neither its checks nor accepted proof statements.

## Protocol

- REQ-CCDP-07 (upholds SP-CCDP-01): Each Participant MUST follow the phase guards,
  navigation ownership, and invariants in this section.

The protocol advances one named ceremony popup through
[Prefetch](#prefetch-get-prefetch),
[Authorization](#authorization-get-platformauthorizationurl),
[Callback](#callback-get-redirecturi), and
[Prover](#prover-get-prover). Those route sections own each participant's
inputs, context, and role; [Messages](#messages) owns the records crossing the
popup connection. The phases below own their sequencing, entry conditions, and
exit conditions. Navigation retires the source document, and no later message
can reactivate an earlier phase.

### Invariants

- One live ceremony owns one authenticated popup connection. Connection
  ownership supplies message correlation and its private version; loaded
  resources supply the CCDP version. CCDP messages repeat neither.
- Each participant accepts only exact records permitted by its direction,
  current state, and cardinality. Invalid sequencing fails an active ceremony;
  late valid traffic cannot change its terminal outcome. Malformed or
  unregistered records still fail transport under REQ-POPUP-MSG-04.
  Valid event extensions may be observed but never advance the protocol.
- Browser-observed exact origins establish authority. Navigation history,
  request headers, and message fields do not substitute for connection
  authentication. Every accepted peer is bound to the one exact origin the
  browser reports, whether an exact allowlist member, an origin pattern, or `*`
  admitted it. A pattern member places every host under its suffix at any depth,
  and `*` places every origin, inside the trust boundary the
  [transport assumes](popup-transport.md#3-assumptions) the operator controls.
- Documents use only the frozen locations and fragments defined here. Messages
  select no document implementation or popup navigation destination.
  `ProveIdentity` carries the frozen platform selection and service-routing
  inputs used by that platform, not a navigation command.
- Raw OAuth returns pass only from the cleared Callback capture to Prover's
  private fragment, including any isolation replacement. Every arrival clears
  its URL before use; participants do not deliberately copy the return into an
  intermediate store, notification, or diagnostic. Opaque error text has the
  separate [CeremonyFailed boundary](#ceremonyfailed). The platform-mandated
  callback query is the sole HTTP-request ingress exception.
- Callback carries the return onward only after authenticating the Application.
  Prover validates it against the authenticated ceremony and selected profile
  before any credential-bearing request. Application receives only protocol
  outcomes and the final proof, whose evidence may contain profile-required
  disclosed fields. Authorization receives no CCDP message or connection.
- Events report only their defined conditions. Required readiness events permit
  the next protocol action, but neither they nor other observations, carrier
  state, navigation, popup closure, or unvalidated proof delivery constitute
  ceremony success. Operation completion is not ceremony completion.
- The Application owns its endpoint. Documents request local closure under
  [REQ-CCDP-08A and REQ-CCDP-08B](#terminal-outcomes) and honor authenticated
  closure control while connected. A close request alone establishes neither
  window loss nor delivery of an outcome.
- Cancellation and context-loss cleanup are best effort. CCDP has no durable
  checkpoint, ceremony recovery, or migration to another popup connection.

### Phases

#### 1. Prefetch to Authorization

The protocol enters this phase on user activation. The Application records
`prefetch-dispatch.started` locally, then initiates one named popup's first
navigation to [Prefetch](#prefetch-get-prefetch) and
establishes its connection there. A scripted opener may first reserve the
popup at `about:blank`; if that fails, the same activation's real anchor
navigates it directly to Prefetch.

Prefetch clears and validates its fragment, accepts the connection, registers
its build-pinned [Worker](ccdp-distribution.md#worker-selection), and awaits that
Worker's acknowledgement of selected-profile dispatch. When the profile has a
[first wave](ccdp-distribution.md#worker-selection), Prefetch also waits for it to
arrive, showing its progress. It then sends
[`Event(prefetch-dispatch, finished)`](#event). Only after accepting that event
from Prefetch, the Application records `authorization.started` locally and
navigates the retained popup to
[Authorization](#authorization-get-platformauthorizationurl) at the frozen
`platformAuthorizationUrl`. The Application owns this transition because it
alone retains that URL; neither the URL nor a navigation command crosses the
carrier. Authorization is not a participating document, so the navigation
retires the Prefetch carrier while leaving the Application endpoint available
for Callback.

Worker registration, activation, or selected-profile dispatch failure after
connection acceptance sends `CeremonyFailed` for `prefetch-dispatch` instead of its
finish event; Application rejects without navigating to Authorization. Download
failure after successful dispatch remains an asset-cache concern and uses the normal
cold-fetch path, not a late Prefetch failure. Failures before connection acceptance
are reported locally and release no protocol message.

#### 2. Authorization to Callback

This phase begins when the Application initiates navigation to
[Authorization](#authorization-get-platformauthorizationurl); CCDP cannot
observe when the platform page loads. The OAuth Platform owns the popup and
initiates browser navigation to the frozen `redirectUri` after approval or
denial; neither CCDP endpoint
initiates that transition. The Bridge serves the complete
[Callback](#callback-get-redirecturi), which captures and clears the return and
enters its bundled CCDP implementation selected by `state`. The
[OAuth Bridge contract](oauth-bridge.md#callback-document) exclusively defines
ingress.

Callback accepts the Application connection using the ceremony ID extracted
from the captured `state`. This authenticates the Application against the
Bridge's deployment allowlist before the return can leave Callback. It sends
`Event(authorization, finished)` before navigating onward. This reports return
and connection readiness, not permission granted, and carries no OAuth-return
data. Callback need not wait for an acknowledgement or Application scheduling
before the Prover transition.

#### 3. Callback to Prover

The popup-side [Callback](#callback-get-redirecturi) endpoint asks its connection
to navigate to the frozen [Prover](#prover-get-prover) location, supplying the
ceremony ID, authenticated Application origin, and captured query/fragment as
that route's structured fragment.
Callback owns this transition to keep the return private from Application and
because the OAuth Platform may have severed Application's direct popup handle.

Prover captures and clears the fragment, then accepts the same logical
Application connection restricted to the carried origin under the
[origin policy](#origin-policy). It sends [`Event(prover, started)`](#event) only after
cross-origin isolation is established and its CCDP handlers are installed.
Connection establishment and any internal isolation transition are below CCDP:
neither introduces another participant, message type, or phase. On the
replacement path, the connected Prover first reports `prover-fallback` as
specified in [Fallback timing](#fallback-timing). The captured parameters
survive that transition without passing through Application.

Application accepts one `Event(prover, started)` and sends one
[`ProveIdentity`](#proveidentity) using its frozen configuration and code
verifier. It does not receive or parse the OAuth return. On receiving
`ProveIdentity`, the selected platform/version validates the retained return
before credential use. A valid denial sends
[`UserDenied`](#userdenied); malformed or mismatched input sends
[`CeremonyFailed`](#ceremonyfailed). Both end the run in this phase, as does
context loss. Only valid OAuth acceptance enters Phase 4.

#### 4. Prover execution

This phase begins only after [Prover](#prover-get-prover) has validated and
accepted the OAuth return in Phase 3. It runs the selected profile's token
exchange, notarization, and proof-generation steps as applicable. The profile
determines which work runs in Prover and which, if any, uses a Bridge service.
It sends the applicable [core operation events](#core-events) and may add
implementation or platform events. Each operation's `finished` reports only that operation;
events from overlapping operations are not forced into a global order.
After all required proof and evidence work completes, Prover sends one
[`IdentityProof`](#identityproof), unless failure or context loss ends its work.
Observable failure sends [`CeremonyFailed`](#ceremonyfailed). Prover accepts no
second proof request; Application-local cancellation makes any later delivery inert.

### Terminal outcomes

- REQ-CCDP-08 (upholds SP-CCDP-01): Each Participant MUST treat the first valid
  terminal outcome as final and perform the cleanup described below without
  fabricating a successful operation finish, and without initiating popup
  closure except as REQ-CCDP-08A and REQ-CCDP-08B state.
- REQ-CCDP-08A: The Participant that draws a denial or failure page MUST request
  closure of its own window once that page is drawn, after sending any
  `UserDenied` or `CeremonyFailed` it reports, unless it moves to the
  opener-cause page under REQ-CCDP-03A, which then closes the window. Necessity: the person returns to
  the Application without acting on a page that can no longer advance the
  ceremony.
- REQ-CCDP-08B: The Prover MUST request closure of its own window after sending
  `IdentityProof`. Necessity: an Application that reads the proof only once its
  tab is shown again stays hidden behind the popup otherwise.

A browser may refuse a requested closure. The page then stays, and how it
offers the person a way back is presentation outside CCDP.

Each Participant releases its ceremony resources. After sending a proof,
Prover closes through the popup transport. Its endpoint retires even if
the browser leaves the window visible. A denial or failure page requests
window closure locally. If refused, a still-connected document can accept
authenticated navigation or closure controls, including after isolation.
Direct navigation to Authorization separately requires the Application's
usable window handle. A retained carrier alone cannot perform that navigation.

Prover's `UserDenied` reports valid OAuth denial; an active document's
`CeremonyFailed` reports failure; and `IdentityProof` delivers a proof. These outcomes are
mutually terminal even when they race in transit. Denial resolves denied;
an observable failure rejects the live ceremony. A failure before connection
acceptance is reported locally. Application validates the delivered identity and
selected platform/version proof under that profile's browser checks and
assembles its result before recording `prover.finished` locally. Neither endpoint adds local cryptographic proof or
attestation verification; ledger verification remains authoritative.

The Application may cancel locally at any point, settling its run and ignoring
late events or results before the composition navigates or closes the popup
through popup transport. It sends no CCDP message and waits for no
acknowledgement. Navigation or closure retires the current document; local
cancellation alone does not stop remote proving. Neither path guarantees
cancellation of already-dispatched server work.

Early failure, denial, and cancellation do not fabricate `prover.finished`;
late traffic cannot reactivate the ceremony. Application-local event/status APIs
are outside this protocol.

CCDP initiates no further navigation beyond Callback's move to the
opener-cause page and that page's return to the Application. The fragment
`#libid-sign-in-interrupted` tells the Application that one of its ceremonies
lost its opener. Anyone can open that address, so the Application MUST NOT
start a ceremony because of it alone. Subsequent use of a surviving connection
belongs to the Application composition and follows the popup transport contract.
Terminal cleanup follows the [invariants](#invariants).

### Sequence (informative)

The popup lifeline is one browsing context whose current document is replaced
at every navigation; it does not imply shared document state.

```mermaid
sequenceDiagram
    participant A as Application
    participant P as Ceremony popup

    Note over A,P: Phase 1 - Prefetch to Authorization
    Note over A: Local prefetch-dispatch.started
    A->>P: Navigate to Prefetch
    P->>P: Prefetch accepts connection
    P->>P: Prefetch registers Worker and dispatches selected-profile fetches
    break Prefetch setup fails
        P-->>A: CeremonyFailed
    end
    P-->>A: Event(prefetch-dispatch, finished)
    Note over A: Local authorization.started
    A->>P: Navigate away to Authorization

    Note over A,P: Phase 2 - Authorization to Callback
    Note over P: User completes login and consent in Authorization
    P->>P: OAuth Platform redirects to redirectUri
    P->>P: Callback starts and selects its bundled version
    P->>P: Callback accepts authenticated connection
    break Callback fails after connection acceptance
        P-->>A: CeremonyFailed
    end
    P-->>A: Event(authorization, finished)

    Note over A,P: Phase 3 - Callback to Prover
    P->>P: Callback navigates to Prover with private return fragment
    P->>P: Prover accepts connection with isolation established
    opt Isolation replacement occurred
        P-->>A: Event(prover-fallback), replacement navigation timestamp
    end
    P-->>A: Event(prover, started)
    A-->>P: ProveIdentity

    P->>P: Validate retained OAuth return
    break Valid OAuth denial
        P-->>A: UserDenied
    end
    break Invalid OAuth return
        P-->>A: CeremonyFailed
    end
    Note over A,P: Phase 4 - Prover execution after OAuth acceptance
    loop Applicable operations, possibly overlapping
        P-->>A: Event(operation, started or finished)
    end
    break Prover fails
        P-->>A: CeremonyFailed
    end
    P-->>A: IdentityProof
    Note over A: Validate structure and assemble result
    Note over A: Local prover.finished, completed
```

Terminal exits are shown without their cleanup details, which follow
[Terminal outcomes](#terminal-outcomes) and the [message contracts](#messages).
Carrier mechanics and proof-generation internals are omitted.

## Conformance

Application, Prefetch, Callback, and Prover implementations conform to their
roles together with the resource policies and popup transport they use. Required
events remain required even when no UI or tracing subscriber is installed.
Conformance tests support the browser guarantees; they do not prove the
cryptographic properties delegated to the common and platform specifications.

- TEST-CCDP-01 (exercises REQ-CCDP-01, REQ-CCDP-08):
  Proof delivery leaves the popup available for a same-origin composition; terminal traffic cannot restart CCDP.
- TEST-CCDP-02 (exercises REQ-CCDP-02):
  Frozen version/path/state agree; unsupported or retired Callback versions fail locally rather than falling forward.
  An Application whose CCDP version is absent from the version list refuses
  before Prefetch navigation. Switching between included versions of one
  release uses the same Worker script URL and root registration; a changed
  Worker hash updates that registration rather than creating another scope.
- TEST-CCDP-03 (exercises REQ-CCDP-03):
  Separate query/fragment bytes survive private navigation and isolation replacement, are cleared before use, and never appear in Application/control/signaling records. Duplicate or malformed fields fail.
  Each fragment-model bound passes at its value and fails one past it:
  Callback captures a 32768-character return and refuses 32769; Prefetch and
  Prover read a 65536-character caller fragment (with or without one outer
  `@libid/popup` continuity envelope) and refuse 65537; the OAuth parser
  accepts a 64-character field name and an 8192-unit decoded value and
  refuses 65 and 8193.
- TEST-CCDP-03A (exercises REQ-CCDP-03A, REQ-CCDP-03B):
  A Callback with no opener, and one whose opener never answers, replaces
  itself with the opener-cause page for that cause after clearing the return.
  The request for that page carries no query or Referer and nothing from the
  return. The fragment is the ceremony ID with no opener, and empty otherwise.
  Every other Callback failure stays on Callback.
- TEST-CCDP-03C (exercises REQ-CCDP-03C, REQ-CCDP-03D):
  Prefetch notes the authenticated opener after acknowledging dispatch, and
  completes when storage throws. Prover removes the note when its run ends. A
  second origin with the same ceremony ID leaves the note.
  When the window closes, the opener-cause page navigates nowhere and the note
  is gone. When the browser refuses the closure, the page opens the noted
  origin with the fixed fragment. An unknown ID, the same ID a second time, a
  malformed note and one older than 10 minutes navigate nowhere.
- TEST-CCDP-04 (exercises REQ-CCDP-04):
  Application admits the exact Bridge and CCDP origins and uses the ceremony ID
  as Connection ID. A different ID cannot bind that ceremony. When the Bridge
  and CCDP origins differ, Bridge-origin delivery cannot satisfy the Prefetch
  or Prover gate, deliver an identity proof, or report user denial, even though
  that origin is admitted.
  Public Prefetch authenticates its exact peer; Callback rejects an unadmitted Application; Prover rejects a different origin, including one occupying the same retained window after navigation. Callback rejects a peer claiming a pattern member's own spelling, and Prover rejects a fragment carrying one. An exact member authenticates a peer observed at exactly that origin, and Prover receives that origin as `applicationOrigin`. Canonical HTTP loopback works at arbitrary ports.
- TEST-CCDP-05 (exercises REQ-CCDP-05):
  Malformed, duplicated, wrong-direction, out-of-state, and post-terminal records cause no authorized action. Application-sent `UserDenied` is invalid. Proof payloads pass the selected platform version's structural and result-consistency checks; `userName` preserves the profile's raw handle string.
  An unknown discriminator or rejected decoder fails the logical connection;
  a structurally valid but out-of-sequence message fails an active ceremony
  without executing that transition. Late valid CCDP
  messages cannot change a settled ceremony outcome.
  A valid notary address is accepted for any platform, including one that does
  not notarize; null is accepted when unused but rejected before work requiring
  notarization. Malformed non-null addresses are rejected under the origin policy.
  A PKCE profile rejects a missing or malformed code verifier; a non-PKCE
  profile uses null.
  An optional public token-exchange credential is delivered unchanged; null,
  empty, wrong-type, or whitespace/control-bearing values reject. A platform
  requiring it rejects omission before exchange. No configuration fetch is made
  by Prover.
- TEST-CCDP-06 (exercises REQ-CCDP-05, REQ-CCDP-06):
  X and GitHub each emit token-fetch and token-attestation independently;
  token availability does not imply attestation completion, and proof delivery
  waits for both attestations and the ZK proof.
  Only the designated core occurrences open gates; extensions cannot do so. Omitted instrumentation and either or both nested fields are accepted when valid; null, unknown instrumentation members, nonfinite attribute numbers, and top-level operationId/attributes are rejected. Overlap, occurrence timestamps, and retrospective fallback timing are preserved.
  Core and extension names and attribute keys accept a 64-character valid slug
  and reject 65 characters or invalid syntax. Failure text accepts 2048 UTF-8
  bytes and rejects 2049; operation IDs and attribute text likewise test 64/65
  and 128/129 bytes, including multibyte characters. Sixteen attributes pass;
  seventeen fail. Empty text and control characters fail. A valid unknown
  extension may be ignored; an over-bound one fails decoding regardless of
  subscriptions.
- TEST-CCDP-07 (exercises REQ-CCDP-07):
  The four phases preserve navigation ownership and credential privacy; approval enters execution, bound denial exits before proving, and malformed returns abort.
  A stale active Worker cannot satisfy the prefetch-dispatch gate. Failure to
  establish or dispatch to the build-pinned Worker reports CeremonyFailed
  without Authorization navigation; successful dispatch does not wait for downloads.
  With no carrier fallback configured, an OAuth-severed opener leaves Callback
  in local failure without credential release or a fabricated denial. A
  configured fallback continues only after authenticating the same ceremony
  and admitted exact peer origins.
- TEST-CCDP-08 (exercises REQ-CCDP-08):
  UserDenied/CeremonyFailed/IdentityProof and local-cancellation races settle once. Local cancellation sends no CCDP message; subsequent composition-owned navigation or closure cannot let late traffic revive the run. Errors are text-only, excluded from exported events, and undeliverable failures have a fixed local diagnostic.
  A refused local close after denial leaves an otherwise live carrier usable
  for authenticated navigation or closure. Without Direct Control, another
  Application-initiated OAuth run cannot proceed over that carrier.
- TEST-CCDP-08A (exercises REQ-CCDP-08A):
  A denial or failure page requests closure of its own window once drawn, with
  no input from the person, after any `UserDenied` or `CeremonyFailed` it sends.
  A running run requests no closure under REQ-CCDP-08A, nor does a run that
  delivered a proof; its closure is REQ-CCDP-08B's.
- TEST-CCDP-08B (exercises REQ-CCDP-08B):
  Prover requests closure of its window after sending `IdentityProof`, the
  request following the send. The Prover endpoint retires even when the browser
  refuses closure. Denial and failure follow REQ-CCDP-08A.
