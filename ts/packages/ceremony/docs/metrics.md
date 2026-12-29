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
- `dispatch-ms`: request to Worker dispatch acknowledgement, including one listing of
  the stored assets' keys and the cache lookups of those it lacks.
- `first-wave-ms` measures the wait from dispatch acknowledgement until Prefetch
  can move on. It is near zero for a cached or absent wave. After 10 seconds
  without progress, OAuth can start with the download still running.
- `downlink-mbps` and `rtt-ms`: Chromium's estimate of the link (`navigator.connection`),
  rounded, with the downlink capped at 10 Mbit/s. Absent in other browsers.
- `cpu-cores`: the browser's `navigator.hardwareConcurrency`, which it may cap or round. A
  notary runtime uses at most four threads, and so does the proof backend, whatever the count.
- `assets-cached` and `assets-fetched`: the profile's requests served from Cache Storage,
  and those fetched or joined to a running fetch. Any fetched request marks a cold or
  partly cold start. A fetch can still be answered by the HTTP cache, so this is not a
  download count.
- `navigation-worker-ms`, `navigation-fetch-ms`, `navigation-response-ms`,
  `navigation-response-end-ms` and `navigation-dom-interactive-ms`: the Prefetch
  navigation's `workerStart` (0 when no Service Worker took part, and always 0 in Firefox), `fetchStart`,
  `responseStart`, `responseEnd` and `domInteractive`, on the same clock as
  `document-startup-ms`. They separate pre-request, server TTFB, response transfer,
  HTML parse, and module evaluation waits.

These consecutive intervals use the Prefetch document's monotonic clock. They
exclude Application work before navigation, and do not measure asset download
completion, beyond the first wave, or proving initialization. The dev app displays them in the existing
Prefetch operation's collapsed details. The durations identify the wait's location
without claiming whether it came from disk, worker startup or network activity; the
counts say only which requests Cache Storage served.

### Warm frame

`prefetch-dispatch.started`, which the client emits itself, carries `warm-frame-ms`
when the [warm frame](client.md#the-warm-frame) is in the page: milliseconds since it
was added, rounded. Present means an element is in the page, not that the page
loaded: a frame the page's CSP, COEP or an older Distribution refused counts, and
an age of a few milliseconds means it had not loaded yet. Absent means no frame:
none yet (the page had not loaded), one removed after five minutes or by page
code, WebKit, a browser built into another app, or a run after an earlier one's
Prefetch was ready. Join it to the same run's
`prefetch-dispatch.finished` to compare `navigation-dom-interactive-ms` minus
`navigation-response-end-ms` with and without the frame, and by its age. It never
crosses the connection.

### Prover load

`prover.started` carries `connection-ms`, `document-startup-ms` and the
`navigation-*` offsets above, measured the same way in the document that emits it:
the replacement where one was needed. The first document of such a run reports no
timing of its own; `authorization.finished` through `prover-fallback` spans it.
In Chromium, `navigation-worker-ms` above 0 marks a Prover the root Worker answered; its
response offsets then time the Worker, not the server. Firefox and WebKit can't tell the two
apart this way.

### Root Worker journal

The root Worker keeps the newest 64 marks in Cache Storage. Prefetch forwards
them as extension events before its `finished` event, removing them. An active
Prover can also forward the journal when it observes missing downloads.
A document whose load stalls never runs, and a browser restart drops the Worker's
memory, so the next Prefetch reports what the Worker did meanwhile:

- `root-worker-start`: the browser evaluated the Worker script, once per start.
- `root-worker-install` and `root-worker-activate`, `started` and `finished`, paired by
  `operationId`. A start without a finish never settled.
- `root-worker-navigation`: a page load reached the fetch handler, which declines it
  unless it serves a Prover document; static routing sends only Prover loads there.
  Where the application is same-site with the CCDP and static routing is
  missing, the warm frame's loads count too and may start the Worker.
- `asset-download-stall` records each download attempt abandoned after 30
  seconds in which no download received bytes, including a retry that also stalls. It has no phase.
  Its timestamp and optional browser estimates `downlink-mbps` and `rtt-ms`
  are captured at abandonment. The Worker records the event once its one retry
  settles; the retry's own stall is recorded at once.

For each stall, `file` is the asset filename alone, `bytes-held` counts decoded
bytes already in memory and `silent-ms` measures the final quiet interval.
`retry` is `succeeded`, `failed`, `stalled` or, for the retry's own stall, `none`.
If the Worker stops before it records a result, that observation can be lost.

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
- `prover-ms`: how long the Prover document had run.
- `reason`: `authorization-expired` when the token request's refusal is the platform's own
  answer to an expired code (its status, `error` and, where declared, description, as
  measured and declared in its `provider.ts`) and the code it answers, first or renewed,
  is at least as old as its measured lifetime. Never from timing alone. Its failure
  text then says the sign-in expired while the connection set up the proof, and the
  Client's `CeremonyError` carries `reason: 'authorization-expired'`.

The failure text keeps the platform's status line and body, with the code, code
verifier, client credential and bearer the request carried removed. It is display
text and stays out of telemetry; the event's attributes are what to export.

### Token requests

`token-request` marks the moment the Prover sends its one token request:

- `code-age-ms`: the age of the code it carries. It counts from the Callback's start where the
  Callback said when that was, else from the Prover document's, a lower bound.
- `renewed`: whether the code came from a renewed authorization.

### Renewed authorizations

`authorization-renewal` `started` says that the Prover dropped a code that ran out unsent
and asks the person to confirm again. `finished` says that the new code arrived. An
Application that bounds the token setup or the proof leaves the time between them out.

The failure text also keeps what the other platform answers say: an authorization
return's `error` and `error_description`, the HTTP status of a public fetch (Google's
signing keys, the Bridge's configuration), and which Google ID token check failed,
its audience or its expiry.

### Proof backend memory

`proof-backend-initialization.finished` carries `error` when bb's first creation
fell short of memory and its one retry, at the 1 GiB maximum bb.js gives iOS,
succeeded: `RangeError` where the browser refused the reservation (WebKit),
`RuntimeError` where it reserved less and bb's first allocation trapped (Chrome
on Android). `-deferred` follows the name when only the notarized prover's last
attempt, after the notary's WASM ended, succeeded. A last attempt that fails
too ends the operation with its own error.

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
- `missing` counts requests neither running nor stored and observed attempts
  that failed or stalled, even if a replacement later succeeded. WebKit can stop
  a Worker's fetches while no CCDP document is open during OAuth. The Prover can
  fetch lost assets itself. When any are missing, `remaining-ms` is absent.

The observation is absent, meaning unavailable, when the document ends first or no
worker answers.

### G1 CRS reuse

When the worker can still observe the profile's most recent Prefetch, the same
`asset-download` event includes a G1 observation. A shared retrieval is counted
once, on the first report that consumes it. A worker restart or an overlapping
dispatch can lose observations. These measure Prefetch work, excluding later
independent Prover requests.

- `crs-source` is `exact` for the requested Cache Storage entry, `prefix` for
  the verified start of a larger entry, or `suffix` for a shorter cached entry
  extended with a range request. A cold fetch is `full`. A rejected candidate
  or unusable suffix followed by a whole fetch is `fallback`. An unsuccessful
  retrieval is `failed`.
- `crs-size` is the requested G1 length. `crs-reused-bytes` counts bytes of the
  accepted result supplied by Cache Storage. Only `prefix` and `suffix`
  represent cross-size reuse.
- `crs-attempts` counts fetch calls. `crs-fetch-bytes` sums decoded body bytes
  read across attempts, including discarded data. A download that fell silent and
  its retry are one retrieval, with the retry's outcome. HTTP cache hits can supply
  these bytes too.
- `crs-transfer-bytes` sums browser Resource Timing transfer sizes, including
  the browser's overhead allowance. Cache Storage alone transfers zero. With
  fetches, this field is absent unless timing entries match the attempts and
  body bytes. Keep missing readings separate from measured zeroes.

Joiner counts, transfer sizes for other assets and per-resource latency remain
unreported. See [traceability](traceability.md).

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
