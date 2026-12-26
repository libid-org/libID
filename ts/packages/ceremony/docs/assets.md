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
active Worker keeps any port a Prover handed it. The Worker serves only allowlisted assets
and both Prover documents, which its script embeds: a Prover load it answers skips the
network and comes from the build whose Prefetch registered it. A miss (no active Worker, a
cache-bypassing reload, a refused route) loads from the network as before. Where the browser supports static routing,
it routes every other page load (`requestMode: 'navigate'`) to the network, so no other
document load waits on this Worker to start or activate. Activation also uses
`clients.claim`, and Prover explicitly joins root-worker control before readiness. Failure
to establish the required registration or control is terminal.

The private Worker message accepts an asset profile, never caller-supplied URLs.
The dispatch acknowledgement means every selected request has a cache hit, a
fetch invocation or, for a request marked later, a queued fetch. One listing of
Cache Storage's keys tells which copies are stored, without opening any: WebKit
would load each whole body to match it. The acknowledgement does not wait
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
after one minute if its release never arrives. The profile's next Prefetch
drops the pauses of closed windows at once. The first wave holds later
requests with the same pause. Another profile's prefetch lifts it for an asset
that profile needs now.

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
A download that begins anew counts as progress, though its byte count drops.
The Worker gives each network attempt **30 seconds** without new
bytes, including the wait for headers. A chunk of any download resets that clock,
since a server can hold one file back until others are sent. A download
can take minutes while bytes keep arriving. Paused time does not count: the
clock starts anew when a pause ends.
A profile without later requests has no first wave.

At the Worker deadline a stalled first-wave attempt releases its place in the
wave. Every stalled download starts one retry, during consent too: an
unencoded CRS file continues from its bytes, any other file starts from
scratch. Waiting and later readers share the retry. A second stall ends it,
and the next request for the file starts a new download. The Worker records each
abandonment in its [journal](metrics.md#root-worker-journal).

## Delivery and lifetime

[AssetCache](../src/assets/cache.ts) schedules one pending fetch per exact URL and
Range. [AssetStorage](../src/assets/storage.ts) looks up and validates stored
responses, evicts invalid entries and handles writes. On a miss,
[Download](../src/assets/download.ts) can resume an unencoded CRS file of known
size after a pause, a silence or a network failure. Its URL holds the hash of
its bytes. A continued file that does not match it is fetched whole once. Every
other file restarts whole. The first response of a
compressed file advertises byte ranges, but a browser asks for a range without
compression, and Cloudflare answers that with the whole file unencoded: 12.6 MB
for X's notary client, against 2.4 MB for a compressed restart.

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
insertion. The Worker's list carries the SHA-256 of every file it serves, and each read
of a stored copy compares the body with it, one file at a time, and the metadata with the
request. A copy that does not match is evicted and refetched.
Byte-count checks prevent another G1 size from masquerading as the requested file.

On an exact miss, the Worker can reuse another profile's stored G1 file. X and
GitHub use the first 4 MiB. Google and Telegram use 8 MiB. After X or GitHub,
the Worker requests only bytes `4194304-8388607` of the 8 MiB file. In the other
direction it reads just the first 4 MiB of a stored 8 MiB file. Both paths check
the resulting bytes against the SHA-256 pin in the requested file's URL before
delivery and save a separate exact entry. A cold Google or Telegram load still
fetches one whole file. Missing or unusable cached bytes
and refused ranges fall back to a whole fetch. Simultaneous cold requests for
different G1 sizes remain independent.

Fetches use `force-cache`, so Cache Storage misses or denial can still reuse the
browser HTTP cache. The Worker fetches without credentials and only intercepts
GETs in the build's exact URL/range allowlist, and Prover page loads. It does not cache OAuth, Bridge
configuration/token exchange, platform HTTP requests or ceremony HTML. Other native
requests remain untouched.

Completed bodies use one shared immutable-asset cache namespace; there is no
per-release cache deletion. Repeated URLs remain reusable across platforms and
rebuilds. The proof worker keeps decompressed BN254 G1 points in IndexedDB under bb.js's
`g1Data` key; Cache Storage keeps only the raw CRS files. What the prover takes from the
browser's store is checked like a download: each CRS file against the SHA-256 in its URL,
the decompressed points against `DECOMPRESSED_G1_SHA256` in
[parameters.ts](../src/barretenberg/parameters.ts). A copy that does not match is dropped
and loaded anew.

Navigation destroys the Prefetch document, not the Worker's pending requests.
If the Worker terminates, later requests reuse completed entries and fetch
missing ones normally. There is no durable completion marker or ceremony resume
state. Fetch, quota and eviction failures change latency, not the selected assets,
isolation or proof requirements. See [testing](testing.md) and the remaining
[cache fault matrix](qualification.md#remaining-qualification).
