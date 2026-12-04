# Events and measurements

The [client subscriptions](client.md#events-and-presentation) and popup UI consume
one operation feed. Core event meanings and readiness consequences belong to
[CCDP](https://github.com/libid-org/libid/blob/66096eb1d31ea7007c2749ab1e26d15da5714f4d/specs/ccdp.md#event).
There is no separate metrics-record format or telemetry SDK in the documents.
Application owns export, sampling, consent and retention. Full resource accounting
and export are deferred; this guide preserves their required measurement rules.

## Producers and presentation

[events.ts](../src/events.ts) owns occurrences, subscriptions, terminal status and
monotonic stage projection. [Barretenberg events](../src/barretenberg/events.ts)
and each platform's `events.ts` (X/GitHub share bearer-link's) own additional operations and separate progress
weights. Platform provers use `operation()` or explicit start/finish emission
around concurrent branches. Failed operations need not fabricate a finish.

Popup UI uses that local feed without an Application roundtrip. Its native bar
counts selected completed operations once, including cache hits; nested parent
operations add no duplicate work. Weights are work estimates, not elapsed-time
percentages. [progress.ts](../src/ccdp/documents/progress.ts) owns accounting and
[ui.ts](../src/ccdp/documents/ui.ts) owns presentation and the bounded paint
opportunity before delivery. A full bar/local delivery cannot claim Client
acceptance. The application may close immediately on the accepted result.

## Timing

Events carry producer occurrence timestamps in epoch milliseconds, including
through workers and retrospective forwarding. Repeated overlapping extension
operations use `instrumentation.operationId` for pairing; core operations occur
once. A phase-less observation is not a span. `prover-fallback` is the only
phase-less core event.

- Total duration: `prefetch-dispatch.started` to the terminal client update.
- Post-authorization waiting: `authorization.finished` to the terminal update.
  Callback emits that boundary after capture/clearing and authentication; it
  does not measure the instant the user clicked consent.
- Fallback interval: replacement navigation's `performance.timeOrigin`, reported
  as `prover-fallback`, through `prover.started`. It excludes pre-navigation source
  work and is not a counterfactual extra-cost measurement.
- Interrupted/missing intervals are unavailable, not zero. Never sum overlapping
  preparation, witness and attestation spans as elapsed time. Stages describe
  presentation, not an exclusive execution waterfall.

### Prefetch breakdown

`prefetch-dispatch.finished` carries five durations, two counts and, where the browser
exposes the document's navigation timing, five offsets in `instrumentation.attributes`:

- `document-startup-ms`: navigation start to Prefetch entry execution, including
  document/module loading and evaluation; not the browser's `load` event.
- `connection-ms`: entry execution through authenticated popup readiness.
- `worker-ready-ms`: readiness until the pinned Worker can accept dispatch, including its
  registration, which starts at readiness.
- `dispatch-ms`: request to Worker dispatch acknowledgement, including cache lookups
  and cached metadata validation without reading cached bodies.
- `first-wave-ms`: dispatch acknowledgement until the profile's first wave arrived,
  which authorization waits for (X's notary client); near 0 when cached or absent.
- `downlink-mbps` and `rtt-ms`: Chromium's estimate of the link (`navigator.connection`),
  rounded, with the downlink capped at 10 Mbit/s. Absent in other browsers.
- `assets-cached` and `assets-fetched`: the profile's requests served from Cache Storage,
  and those fetched or joined to a running fetch. Any fetched request marks a cold or
  partly cold start. A fetch can still be answered by the HTTP cache, so this is not a
  download count.
- `navigation-worker-ms`, `navigation-fetch-ms`, `navigation-response-ms`,
  `navigation-response-end-ms` and `navigation-dom-interactive-ms`: the Prefetch
  navigation's `workerStart` (0 when no Service Worker took part), `fetchStart`,
  `responseStart`, `responseEnd` and `domInteractive`, on the same clock as
  `document-startup-ms`. They separate pre-request, server TTFB, response transfer,
  HTML parse, and module evaluation waits.

These consecutive intervals use the Prefetch document's monotonic clock. They
exclude Application work before navigation, and do not measure asset download
completion, beyond the first wave, or proving initialization. The dev app displays them in the existing
Prefetch operation's collapsed details. The durations identify the wait's location
without claiming whether it came from disk, worker startup or network activity; the
counts say only which requests Cache Storage served.

### Root Worker journal

The root Worker keeps its own lifecycle marks in Cache Storage, newest 64, and
Prefetch forwards them as extension events before its `finished` event, removing them.
A document whose load stalls never runs, and a browser restart drops the Worker's
memory, so the next Prefetch reports what the Worker did meanwhile:

- `root-worker-start`: the browser evaluated the Worker script, once per start.
- `root-worker-install` and `root-worker-activate`, `started` and `finished`, paired by
  `operationId`. A start without a finish never settled.
- `root-worker-navigation`: a page load reached the fetch handler, which declines it;
  absent where static routing sends page loads to the network.

Timestamps are the Worker's, in epoch milliseconds. Marks carry no URL, client or
ceremony; they are matched to a stalled run by time. Forwarding is bounded to one
second and never fails a ceremony. Activation and page loads keep the Worker alive until
their marks are written; installation, which Prefetch waits for, never waits on the
journal. A stall inside Cache Storage itself goes unrecorded.

### Platform refusals

When a platform answers a notarized token or identity request with anything but a
200, or with an OAuth `error` beside no bearer (GitHub answers 200), the Prover emits
`platform-refusal` before failing that fetch:

- `operation`: `token-fetch` or `identity-fetch`.
- `status`: the HTTP status the platform sent.
- `error`: its OAuth `error` code, when it sent one.
- `prover-ms`: how long the Prover document had run, a lower bound on how long the
  authorization code waited.
- `reason`: `authorization-expired` when the token request's refusal is the platform's own
  answer to an expired code (its status, `error` and, where declared, description, as
  measured and declared in its `provider.ts`) and `prover-ms` is at least the code's
  measured lifetime. Never from timing alone. Its failure text then says the sign-in
  expired while the connection set up the proof, and the Client's `CeremonyError` carries
  `reason: 'authorization-expired'`.

The failure text keeps the platform's status line and body, with the code, code
verifier, client credential and bearer the request carried removed. It is display
text and stays out of telemetry; the event's attributes are what to export.

The failure text also keeps what the other platform answers say: an authorization
return's `error` and `error_description`, the HTTP status of a public fetch (Google's
signing keys, the Bridge's configuration), and which Google ID token check failed,
its audience or its expiry.

## Resource accounting

Distinguish a resource request, an actual network download and a single-flight
joiner. Several requests can share one retrieval; a cached response is not a
new download. Attribute earlier Service Worker downloads where they occurred,
without counting them again when Prover joins. Missing earlier observations
remain unavailable.

A native fetch call may reuse HTTP cache, so counting calls does not establish
network traffic or transferred bytes. Use observed transfer data where the
browser and resource policy expose it.

The feed reports the Prefetch counts above and one phase-less Prover observation,
`asset-download`. Once proving begins, the Prover asks the root worker about the
profile's retrievals and emits it when the running ones settle:

- `pending`: retrievals still running, and `remaining-ms`, how long they ran on (`0`
  when none were). Proving overlaps them, so it bounds rather than measures the wait
  they caused.
- `download-ms`: how long the root worker took from Prefetch's dispatch until every
  download of the profile settled. Absent when that dispatch fetched nothing, a
  request is missing, or a restarted worker no longer knows.
- `missing`: requests neither running nor stored, such as retrievals lost with a stopped
  worker. WebKit stops a worker's fetches while no CCDP document is open, as during
  OAuth. The Prover fetches these itself, untimed, so `remaining-ms` is absent.

The observation is absent, meaning unavailable, when the document ends first or no
worker answers. Joiner counts, transferred bytes and per-resource latency are not
reported; [traceability](traceability.md) retains those gaps.

## Export boundary

Instrumentation contains bounded scalar attributes, not arbitrary diagnostic
payloads. Exclude credentials, identity data, callback parameters, proofs,
witnesses, attestations, transcripts and raw exceptions. Do not use URLs, origins,
user IDs or error text as metric labels. Export selected fields rather than
copying an entire event.

A failed or closed lifecycle update includes bounded opaque display text and operation
context. Bounding text is not credential redaction; omit `message` and retained
local causes from telemetry. Undeliverable failure reporting uses a fixed local
diagnostic. Logger, UI and observer errors cannot create another protocol failure
or suppress readiness. Only Client acceptance of `IdentityProof` creates the
completed lifecycle update.
