# Browser notarization

The [notary module](../src/notary/) adapts the pinned TLSNotary WASM Proxy API.
Platform code owns exact requests, response parsing and disclosure selection;
the adapter owns sessions, transcript bounds, final-frame delivery and correlation.
The [platform specification](https://github.com/libid-org/libid/blob/66096eb1d31ea7007c2749ab1e26d15da5714f4d/specs/platform-ceremonies.md)
owns authoritative request/evidence rules.

## Session lifecycle

[NotaryRuntime](../src/notary/session.ts) owns one WASM runtime/thread pool per
ceremony. Each `prepare(url)` creates a separate TLS session and WebSocket,
with its own channel, phase and pending replies.
Preparation needs a fixed HTTPS target but no bearer, so independent sessions
can prepare concurrently. The notary connects to the target only when `send`
starts TLS; preparation does not establish target reachability, so target
connection failures reject `send`.

| Operation | Available output |
|---|---|
| `prepare(url)` | One prepared session bound to that exact URL. |
| `session.send(request)` | Original sent/received transcript after one request. |
| `session.reveal(ranges)` | Private commitment openings and a pending `attestation` promise. |
| `await result.attestation` | Original signed bytes after final correlation. |

The [OAuth sessions](../src/notary/oauth/sessions.ts) return both sets of private
openings and one promise for the final token and identity attestations. The
[prover](../src/platforms/notarized/prover.ts) uses the openings immediately and
waits for both the proof and that promise before returning. A late failure discards
the speculative result. See [X/GitHub scheduling](provers.md).

The supplied abort signal releases the shared worker, including idle prepared
sessions. Any session failure aborts sibling work. Successful sessions release
their own prover and channel. The OAuth sessions release the shared runtime as
soon as both attestations arrive, even if proving continues. The platform's
`finally` also covers failed or abandoned work. Setup, send, reveal and
finalization take as long as the network needs, because a slow link is not a
failed one. The Application bounds the whole ceremony: closing its connection
closes the popup, and Prover's cleanup aborts this signal. X enforces its own
30-second code deadline by rejecting a token request that arrives late. A prepared
session may wait for its request; it fails as soon as its connection closes. Abort
rejects pending calls and terminates the shared worker without waiting for SDK
completion. The platform retires its proof engine, and Prover reports one failure
and stops its UI. Types and exact method constraints stay beside the implementation.

## Transport and bounds

The adapter receives the client's frozen notary origin. HTTPS maps to WSS
`/notarize-proxy`; allowed loopback HTTP maps to WS. Platform requests remain
HTTPS. There is no session-creation HTTP request, polling endpoint, alternate
notary selection or browser notary-key lookup.

[session.worker.ts](../src/notary/session.worker.ts) opens the first
session's socket while the shared WASM runtime loads. One that closed meanwhile, or
was made 10 s or more before, is closed and replaced, so cold loading does not
consume the notary’s idle-socket deadline. Target-specific TLS setups still run concurrently.
When the identity session sets up after the token session, as for X, the token
session opens the identity session's socket once its own socket is open. Only the
connection overlaps token setup: the socket carries nothing until identity setup
starts on it. On that socket, identity setup's first turns (about 150 bytes up, 4 KB down)
go at once, but its upload, from its first Data frame of 1 KiB or more, waits until the
token session has written its request, its first TLS application-data record (the
pinned Proxy client speaks TLS 1.2 only). The request carries X's code, and on a
slow uplink it would otherwise queue behind the 1.2 MB upload. The wait lasts at
most as long as the token socket took to connect, less any wait for the identity socket, so the
upload starts no later than on a socket of its own connecting as long. The upload
thus starts up to one connect sooner when the token request is written within
identity setup's first turns, as with X near the notary, and no sooner when the
request comes a connect or more after them. Identity setup ends sooner by less than
that when the token session's later uploads share the uplink, and the run ends
sooner only when identity setup ends after the token send. The socket's own
handshake shares the uplink with token setup, a few KB, so token setup ends that much
later, for nothing when the socket is replaced. The notary closes a
socket that carries no session data 15 s after its upgrade (its default setup
deadline, deployed unchanged), so one made 10 s or more before identity setup, or
already closed, is closed and replaced by a fresh connection. A deployed deadline
under about 11 s could close a socket just as identity setup takes it. A socket
still connecting is waited for: behind an upload that queued the uplink it may be a
round trip from open, while a replacement needs every round trip and, as a browser
holds a second handshake to one host until the first ends, its close first. One
stalled by loss holds identity setup until its retransmission.

Each socket is one upgrade against the notary's per-client window (its default: 10
per minute, 60 per 30 minutes, 100 per hour). An X run takes two, as before, unless
its early socket goes unused: three when token setup runs 10 s or more past its
connect, two instead of one when the run fails during token setup. An idle socket
holds no session slot, so a flow still holds at most two sessions at once.

While any SDK call runs, a 10 ms no-op timer keeps the worker's event loop turning:
WebKit can leave a cross-thread `Atomics.waitAsync` wake undelivered until something
else wakes the worker ([WebKit bug 325822](https://bugs.webkit.org/show_bug.cgi?id=325822)),
and the SDK waits on such wakes during its PRF step, where no network traffic arrives
to wake it. The timer can go once that bug is fixed in the supported engines.
After TLSNotary finishes, it reclaims the same channel for one length-prefixed
JSON attestation frame and requires EOF. [transport.ts](../src/notary/transport.ts)
owns frame bounds and exact decoding. An unfinished final frame or missing EOF
waits like any other stall, until the Application closes the connection.

The adapter admits at most 4 KiB sent and 32 KiB received transcript bytes before
exposing them to parsing/reveal. These are post-receive acceptance limits: the
pinned Proxy runtime does not enforce the supplied setup limits as reception
memory/network caps. Keep that limitation explicit when qualifying resource use.

## Evidence handling

[notarize.ts](../src/notary/notarize.ts) validates selected ranges, merges adjacent
reveals as TLSNotary does, and commits the complement. It correlates private
openings with planned commitments once, then verifies transcript lengths, reveals
and those correlated hashes against the final attested bytes, including the
authority identifier for the prepared HTTPS host.
Missing coverage, wrong framing or correlation failure rejects completion.

[decode.ts](../src/notary/decode.ts) reads the canonical signed serialization once
inside the worker, preserving full-width timestamps. Correlation and diagnostic
sizes use that internal record. The delivered `NotaryAttestation` contains only
original `attestedData` and `signature` bytes. Signed bytes are never re-encoded;
the cross-language fixture and digest live beside the decoder tests.

Client bounds delivered bytes and decodes the token attestation to derive
[retention expiry](client.md#results-and-errors). Applications forward the original
opaque evidence to their ledger adapter/verifier; the separate `Identity` is for
local presentation. The decoder remains a private package API. Neither endpoint verifies
notary signatures locally. The ledger verifier authenticates the original bytes
and derives authoritative identity and proof inputs from them.

## HTTP and platform policy

[http.ts](../src/notary/http.ts) tokenizes HTTP heads on wire bytes for both
directions and UTF-8-decodes a response body only after removing chunked framing.
Each caller keeps its own field policy: [transcript.ts](../src/notary/transcript.ts)
selects JSON fields from raw bytes, and the X/GitHub
[token](../src/notary/oauth/token.ts) and [identity](../src/notary/oauth/identity.ts)
requests own their checks. They consume the fixed
layouts each platform's `provider.ts` imports, plus the platform's identity grammar and
the input and bearer rules `platforms/notarized` supplies. JSON whitespace and header
order do not establish identity: selectors work from actual wire offsets, and numeric GitHub IDs are
preserved losslessly. Additional headers are admitted subject to the layout's
required fields and forbidden-header rules; duplicate required headers and
alternate Authorization framing reject.

JSON decoding uses `JSON.parse`; HTTP framing, response bounds and output shapes
are checked separately. Authoritative field uniqueness and location rely on
ASM-PROV-06. Delivered IDs come from selected transcript bytes, never rounded JSON
numbers. Byte selectors still reject duplicate disclosure delimiters.

Both X and GitHub obtain token and identity through browser Proxy sessions.
GitHub's [token selector](../src/notary/oauth/token.ts) checks the complete
request against the frozen canonical form before using the returned bearer.
GitHub's identity request uses a fixed, generic User-Agent without browser or OS details. Exact header values and forbidden
names are owned by code and the specification, not copied here.

The browser bundle release is pinned in [notary.assets.ts](../src/notary/notary.assets.ts).
Use a matched service/TLSN/MPZ set. Mocked concurrency cannot detect WASM runtime
deadlocks; [runtime browser tests](../e2e/runtime.spec.ts) use real sessions, while
[qualification](qualification.md) retains the live authenticated/device gaps.

## Setup measurements

`token-setup` and `identity-setup` start once the SDK runtime has loaded and
finish when the session is prepared: the notary WebSocket is open and TLSNotary
setup with the notary is done. Their `finished` events carry `connect-ms`, the
worker-measured time setup waited for its WebSocket to open; the rest of the
interval is setup, which needs many round trips to the notary. The first
session's socket opens while the runtime loads, so its `connect-ms` is what was
left of the connect when the runtime was ready. For an X identity
session, `connect-ms` is about 0 on the socket the token session opened for it,
the rest of that socket's connect when it was still connecting, and a full
connection when there was none or it was replaced. A replaced socket and one that
connected that slowly read alike; the token session's own setup tells them apart,
as its socket is replaced when token setup ran 10 s or more past its `connect-ms`.
On a socket opened early, identity setup's interval also covers its upload's wait
for the token request, which no turn includes. Setup's turns are timed from
the mux frames on the socket: a turn runs from the prover's first Data frame to
the notary's next Data frame, and WindowUpdate and Ping frames never end one.
`commit-rtt-ms` is the first turn, the commit request and its acceptance;
`up-turn-ms` and `up-turn-bytes` are the turn that wrote the most bytes, the
oblivious-transfer upload; `notary-turn-ms` is the slowest turn under 1 KiB
each way. A field with no such turn is absent. Both sessions set up at
once, unless the authorization code expires within a minute, as X's does: each
setup uploads a fixed ~1.25 MB, so on a slow uplink two at once would each take
about twice as long, and the identity session sets up once the token session is
set up. A failed setup leaves its operation unfinished and fails as the session's
fetch.

## Attestation measurements

`token-attestation` and `identity-attestation` start after the response is fetched
and selected, when TLSNotary reveal begins. Their `finished` events carry numeric
`instrumentation.attributes`: transcript/committed byte counts, commitment count,
`openings-ms` from reveal dispatch until openings arrive, and `finalization-ms`
from openings until the final correlated attestation arrives. The former includes
TLSNotary proof work; the latter is the remaining completion wait. These are
parent-observed intervals including worker delivery, not isolated computation
timings. Fetching identity can overlap token attestation.

`response-header-bytes` and `response-body-bytes` split the raw response at its
first CRLF/CRLF: headers include the status line and separator; body includes any
chunk framing. A missing boundary leaves those attributes absent. The worker
computes every count; the parent adds only its two intervals. Transcript contents
are never forwarded as instrumentation.

The notary session owns both event occurrences, using the operation name supplied
by its platform. Failure leaves the operation unfinished. The dev history keeps
operation timings visible and collapses their attributes beneath each operation.
