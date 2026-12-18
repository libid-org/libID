# Asset prefetch and caching

[Resource declarations](distribution.md#source-declarations) and compiler output
select each platform/version's exact request set. Prefetch warms those bytes
while the user authorizes. It does not initialize WASM, proof backends or TLSN
sessions, and no initialized runtime survives OAuth navigation.

## Worker ownership

[registration.ts](../src/assets/registration.ts) registers the content-addressed
Worker URL pinned by Prefetch at root scope. It dispatches only to that exact
script, without a forced update check or fallback to an older active Worker.
Prefetch registers once its popup handshake authenticates, after the connection's
own registration lookup: a lookup answered while the Worker installs can leave Firefox
showing that Worker as redundant to the document.
An installing replacement has up to 15 seconds to become ready; a waiting Worker
can receive dispatch before activation. Dispatch acknowledgement, rather than
page control, establishes readiness. A stalled or failed replacement is terminal
before OAuth. Prover resolves and claims the canonical root registration.

[worker.entry.ts](../src/assets/worker.entry.ts) is the root Worker script's own entry.
The [Worker](../src/assets/rootWorker.ts) combines popup's port keeper with asset
fetching. Activation reconciles only its managed asset cache against the union
of every supported profile: exact URL/range entries still referenced stay intact;
obsolete entries are deleted. Other origin storage is untouched. Storage denial
or deletion failure never fails a ceremony. Install uses `skipWaiting`, except when it
reinstalls the build already active, which WebKit's update check does; that copy waits so the
active Worker keeps any port a Prover handed it. Where the
browser supports static routing, routes page loads (`requestMode: 'navigate'`) to the
network so no document load waits on this Worker to start or activate; it serves only
allowlisted assets. Activation also uses `clients.claim`, and Prover
explicitly joins root-worker control before readiness. Failure to establish the
required registration or control is terminal.

The private Worker message accepts an asset profile, never caller-supplied URLs.
The dispatch acknowledgement means every selected request has a cache hit, a
fetch invocation or, for a request marked later, a queued fetch. It does not wait
for response bodies or persistence. Only after that acknowledgement and popup
authentication may Prefetch emit `prefetch-dispatch.finished` and Client navigate
to Authorization.

X and GitHub share the same declared assets. The [platform catalog](../src/platforms/index.ts)
uses the [code lifetime](../src/platforms/notarized/profile.ts) to select one
schedule for both the build and the Prover. A lifetime under 60 seconds sets
`tokenFirst`. At 60 seconds or more, or when the lifetime is unknown, downloads
and session setup stay parallel.

X's 25-second code selects `tokenFirst`. The build marks the notary client
first, so the proof engine, circuit and SRS wait until the notary client and
JavaScript arrive. This keeps about 7 MB of proof assets off the link during
the first wave. The Prover also uses `tokenFirst` to pause competing downloads
and stagger [session setup](provers.md#x-and-github). GitHub's 10-minute code
allows all downloads to start together. The Worker tracks each Prover's pause
by browser client ID. The last owner releases the profile. Each pause expires
after one minute if its release never arrives. An independent window's
execution request or an unordered prefetch can lift the hold on the specific
asset it needs. A dedicated worker may belong to the paused Prover, so its
client ID alone cannot establish independent demand.

Prefetch normally waits for the first wave before starting the 25-second clock.
The Worker uses the same reply port for dispatch and first-wave progress.
It ends the exchange at dispatch for a cached or absent
wave. Otherwise it reports received bytes four times a second until the same
downloads that release later requests settle, without another storage lookup.
After 300 ms Prefetch shows the progress bar. Only validated responses count
as arrivals. A failed retrieval drops its partial byte count and counts as
missing, even when a new flight has already started at the same URL.

Two independent clocks handle silence. Prefetch moves on to OAuth after
**10 seconds** without progress, leaving downloads and their ordering intact.
The Worker gives each first-wave network attempt **30 seconds** without new
bytes, including the wait for headers. Each chunk resets that clock. A download
can take minutes while bytes keep arriving. Paused time does not count.
A profile without later requests has no first wave.

At the Worker deadline the stalled attempt releases its place in the first
wave. Waiting readers share one retry. The Worker also retries during consent
if it can keep a partial file. Otherwise a later reader can fetch it from
scratch. A second stall ends the retry. The Worker records each abandonment
in its [journal](metrics.md#root-worker-journal).

## Delivery and lifetime

[AssetCache](../src/assets/cache.ts) schedules one pending fetch per exact URL and
Range. [AssetStorage](../src/assets/storage.ts) looks up and validates stored
responses, evicts invalid entries and handles writes. On a miss,
[Download](../src/assets/download.ts) can resume an unencoded, same-origin
mirror of known size after a pause, network failure or stall. Its URL identifies
the immutable bytes.

For first-wave files the build supplies the decoded SHA-256 digest and a
Brotli size estimate. When the server advertises byte ranges, the Worker
can keep a decoded prefix even if the first response was compressed.
[HTTP ranges](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.1.2)
refer to the selected representation, so the Worker accepts only an unencoded
`206` with the exact remaining range and verifies the assembled file against
the build digest. It uses a full `200` directly if the server ignores the range.
A mismatched suffix is discarded and the Worker fetches a fresh copy.

For a compressed response, the Worker asks for a suffix only if it is smaller
than a compressed restart. For example, with 12 MB decoded and 2 MB compressed,
a stall after 11 MB decoded needs only the final 1 MB. After 5 MB decoded,
restarting costs about 2 MB instead of the 7 MB suffix.

`load` gives each caller an independently readable response, while
`prefetch` joins or starts the same single-flight entry without cloning or
reading the body of an exact hit. Its promises separate dispatch, validated response
delivery and best-effort persistence; Worker `waitUntil` and the pending entry
remain alive through persistence. On a cache hit or when storage is unavailable,
the last reader takes the original response, so a single reader needs no clone.
While a write is pending,
each reader gets a clone so later requests can still join. A failed Cache
Storage write cannot delay or invalidate a valid response.

Bodies are validated and length-tagged (with `Content-Encoding` stripped) before
insertion, so both ordinary and ranged CRS cache hits validate stored metadata
and stream directly without rereading or copying the body. Ranged CRS hits wrap
the stored body stream as a `206` because Cache Storage cannot store `206`
responses directly; invalid cached metadata is evicted and refetched. Range and
byte-count checks prevent a full-file response or another prefix from
masquerading as the requested resource.

On an exact miss, the Worker can reuse a stored G1 prefix from another profile
at the same URL. X and GitHub use the first 4 MiB. Google and Telegram use
8 MiB. After X or GitHub, the Worker requests only bytes `4194304-8388607` from
the 8 MiB mirror. In the other direction it reads just the first 4 MiB from a
stored 8 MiB response. Both paths check the resulting bytes against the
requested mirror's SHA-256 pin before delivery and save a separate exact entry.
A cold Google or Telegram load still fetches one whole mirror. Missing or unusable cached bytes
and refused ranges fall back to a whole fetch. Simultaneous cold requests for
different ranges remain independent.

Fetches use `force-cache`, so Cache Storage misses or denial can still reuse the
browser HTTP cache. The Worker fetches without credentials and only intercepts
GETs in the build's exact URL/range allowlist. It does not cache OAuth, Bridge
configuration/token exchange, platform HTTP requests or ceremony HTML. Native
requests outside that allowlist remain untouched.

Completed bodies use one shared immutable-asset cache namespace; there is no
per-release cache deletion. Repeated URLs remain reusable across platforms and
rebuilds. bb.js independently owns its processed-CRS IndexedDB cache; ceremony
caches the raw declared CRS responses and does not duplicate that processing.

Navigation destroys the Prefetch document, not the Worker's pending requests.
If the Worker terminates, later requests reuse completed entries and fetch
missing ones normally. There is no durable completion marker or ceremony resume
state. Fetch, quota and eviction failures change latency, not the selected assets,
isolation or proof requirements. See [testing](testing.md) and the remaining
[cache fault matrix](qualification.md#remaining-qualification).
