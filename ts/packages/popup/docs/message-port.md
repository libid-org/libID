# MessagePort carrier

This document defines the preferred browser-local carrier used by the
[popup connection](connection.md) while the returned popup retains its
application opener.

`MessagePort` is the simplest carrier for this job. One `window.postMessage`
exchange authenticates browser-stamped source and origin and transfers one end
of a `MessageChannel`; the entangled ports then provide ordered structured-clone
delivery without framing, signaling, or a server. These are standard browser
primitives defined by the HTML Standard's [cross-document messaging](https://html.spec.whatwg.org/multipage/web-messaging.html#crossDocumentMessages)
and [message-channel](https://html.spec.whatwg.org/multipage/web-messaging.html#message-channels)
sections.

Its limitation is establishment under isolation. `window.postMessage` requires
a live `WindowProxy`, while Cross-Origin-Opener-Policy can cause a
[browsing-context-group switch](https://html.spec.whatwg.org/multipage/browsers.html#coop-bcg-switch)
which severs the opener relationship. If that happens before a returned popup
document binds its channel, this carrier is unavailable for that document. Each
participating popup document either claims a preserved port or establishes a
fresh one. Connection retains a usable port for as long as possible and may
preserve it across repeated participating-document replacements. If the port
cannot continue across a document change, connection transparently establishes
another carrier or fails closed.

The controls below are package-private carrier mechanics, not caller messages,
public APIs, extension points, or durable state.

## Boundary

The carrier begins with connection-supplied browser handles, expected origins,
connection version, the already-validated
[connection ID](connection.md#connection-id), and internal cancellation signal.
It ends with one authenticated local `MessagePort` at each endpoint.

Within that boundary it owns:

- validation of browser-stamped `MessageEvent.source` and
  `MessageEvent.origin`;
- one `MessageChannel`, one transfer of its popup endpoint, and the lifetime
  of both local endpoints;
- preservation of an authenticated port across immediate participating-document
  replacement; and
- adaptation of an accepted port to the connection's typed delivery API.

The connection owns carrier selection, the decision to navigate, and the
logical connection. The caller owns every transported value and its meaning.
The carrier neither interprets those values nor persists or recovers them.

## Failure and security invariants

- An event is a handshake attempt only when its data is a plain record whose
  `type` is `message-port` and whose `connectionId` equals this connection's.
  Every other event is ignored, including a valid handshake for another
  connection ID and unrelated traffic from the bound `WindowProxy` while it
  shows a non-participating document, so concurrent connections never reject
  each other and a provider page cannot terminate the connection. An attempt
  must then admit its browser-stamped origin and exact-match its source (the bound
  `WindowProxy` after binding), record shape, direction, and connection
  version. The popup additionally requires exactly one transferred port.
- The wildcard-targeted request contains no capability or application-level
  value. The response targets the request's exact browser-stamped allowed popup
  origin, transfers only the new popup endpoint, and never exposes the
  application's retained endpoint. After
  validating that response, the popup echoes the same handshake record over the
  transferred port; the application does not select the port before that echo.
- An attempt from any window other than the expected peer, or from an origin
  outside the allowlist, is not an attempt on this connection and is ignored
  without state change. Before native-anchor binding every window at an allowed
  origin is a candidate peer, so there a malformed attempt from any of them
  ends the connection; once a handle is known, only the bound window can. An
  attempt from the expected peer which fails the remaining checks rejects the
  binding and closes every reachable port. The
  application's window listener lives for the connection; an accepted
  handshake discards only that attempt's state, and a later handshake from the
  bound source starts a new attempt. The popup removes its own window listener
  after acceptance; later window traffic there is inert.
- After binding, possession of the entangled port authenticates the peer.
  Application-level values travel only over that port; the carrier preserves
  their order and shape without interpreting them.
- Abort, timeout, `messageerror`, port closure, or browser-context destruction
  closes reachable resources and releases no later value. There is no
  reconnect, resend, or recovery inside this carrier.
- Port loss may be silent. It is a connection failure, never delivery, success,
  denial, cancellation, or any other caller outcome.

## Authentication

Both directions use one carrier-local record:

```ts
interface MessagePortHandshake {
  type: 'message-port'
  connectionVersion: ConnectionVersion
  connectionId: string
}
```

The returned popup sends the record with its connection ID and no transferable.
The ID is public correlation, not a capability or caller-level value. The
application accepts it only from its retained popup source, or binds the
browser-stamped source once in native-anchor binding, and only when the
browser-stamped origin is in its immutable allowed popup-origin set and the
connection version and connection ID exact-match.

The application creates one `MessageChannel`, retains one endpoint, and sends
the same record back with the live connection ID and the other endpoint as its
only transferable. The popup accepts it only from its exact opener and a
browser-stamped origin in its immutable allowed-origin set, and only when the
connection version and connection ID match its current binding. It rejects a
missing or additional port.

After accepting the response, the popup sends the same `MessagePortHandshake`
record over the transferred port, without starting it, as the final
establishment acknowledgement. The application exact-checks that record on its retained port
before resolving its pending operation. This reuses the carrier-local handshake
shape; it is not a caller message or an additional protocol control. A missing,
malformed, duplicate, or mismatched acknowledgement closes both reachable
endpoints and selects no carrier. A popup that refuses the response, for an
application origin outside its allowlist or a malformed record, answers on the
transferred port with the same record plus `refused: true` before closing it, so
the application fails with `handshake-rejected` at once. An acknowledgement that
never comes lapses after the 30-second opener deadline. A handle that reads unusable
while the attempt is pending is held only for `RENAVIGATE_MS` from the later of its first
unusable reading and the handshake's answer, so the application's window check fails a popup
that closed mid-handshake within
that time ([Connection](connection.md)).

The request may use an unrestricted target origin because it contains no
capability or application value. The response targets the exact observed popup
origin after admission.
Application-level delivery starts only after the final acknowledgement; its
position on the ordered port keeps every later caller value behind it.

## Message delivery

`PortCarrier` passes each logical value directly to
`MessagePort.postMessage`. Native structured clone preserves arrays, plain
records, and `Uint8Array`; this carrier adds no JSON encoding, byte tag,
normalization, or additional copy. Received `MessageEvent.data` remains
`unknown` until the connection selects and applies its registered `MessageType`.
A successful decode returns that same received object rather than allocating a
replacement. A `DataCloneError` closes the carrier. A `messageerror` reaches the
connection as an undecodable value, and a failed decode makes the connection
close it. None releases a value.

## Continuity across navigations

Replacing a popup document normally destroys its side of the communication
channel together with its JavaScript heap. A live `MessagePort` owned only by
that document becomes unreachable, while the destination document does not yet
exist and cannot receive it directly. The carrier gives the port a temporary
same-origin Service Worker owner across that gap:

```text
source document          Service Worker          destination document
      |                         |                           |
      |--- keep(port) --------->|                           |
      |<-- ownership accepted --|                           |
      |--- navigate --------------------------------------->|
      |                         |<-------- claim(port) ------|
      |                         |-------- port ------------->|
```

The source navigates only after the worker acknowledges ownership. The
destination claims before loading caller code or using the network. This
preserves the already authenticated port without repeating its handshake.
`PortKeeper` never receives an RTC resource or substitute carrier. Caller
values reach it only as the port's backlog, described below, which it holds
unread.

This path is strictly same-origin. The host must make the worker holding the
port reachable from the destination. By default, keep uses the registration
controlling the destination URL and claim asks every registration on the
origin. With an explicit scope, both use only that registration. A mismatched
scope or inaccessible owner claims no port and selection proceeds normally. Before
cross-origin navigation, including navigation to another site, connection does
not call `keep`; it releases the old popup endpoint and the allowed destination
likewise establishes a fresh carrier.

This is a short in-memory continuity bridge, not persistence or recovery.
Worker loss breaks continuity; no later document can reconstruct or resume the
channel.

### Timing assumptions and browser limits

For every participating-document replacement, the bridge must complete within
its bounded interval. The same logical connection may use it repeatedly. After
the worker acknowledges preservation, the source starts navigation immediately
and the destination calls `PopupConnection.accept` before any other network
use; the claim is its first step, so the deadline includes document load and
package import. The deadline counts from when the keeping document was last
present, which the worker checks every `PRESENCE_CHECK_MS = 1_000`: a source
whose navigation stalls stays, replaces itself again (see
[Control](control.md)), and keeps its port until the destination claims it. It
never holds a port while an unrelated document, user interaction, or
intentional background wait owns the popup; a later participating document
establishes a replacement carrier.

The `keep` handler uses `event.waitUntil()` to keep its message event active
until the port is claimed or its short deadline expires. Its acknowledgement
therefore confirms worker ownership but does not end the event. `claim`
atomically transfers the port and settles that event. The Service Worker
lifetime model remains event-based: registrations persist, but a worker heap
may be terminated when no event is pending or under abnormal resource pressure.

There is no portable browser-specific minimum lifetime. The PoC observed:

| Browser engine | Empirical hold result |
|---|---|
| Chromium | More than 60 seconds; the upper boundary was not found. |
| Firefox | Approximately 60 seconds. |
| Playwright WebKit | Seven seconds succeeded and eight seconds lost the port. |

These are observations, not guaranteed browser contracts. The carrier uses one
conservative `CARRIER_CLAIM_TIMEOUT_MS = 5_000` across engines, below the
observed WebKit boundary. It does not sniff the user agent or select a
browser-specific deadline. Suspension, process loss, memory pressure, or expiry
may still lose the preserved port. The next document then follows normal
carrier selection; an authentication failure remains terminal rather than
selecting a weaker path.

### Internal PortKeeper API

`PortKeeper` is the carrier's package-private continuity component. It
encapsulates Service Worker communication, temporary ownership, event lifetime,
the claim deadline, one-use transfer, and cleanup. It reads neither the port
nor its backlog. A duplicate keep for the exact same `(connectionId, claimToken)`
sends `document-departed` on both ports before closing them, while distinct
`claimToken` entries for the same `connectionId` remain isolated; an expired
port closes silently, so the application keeps waiting and a later document can
re-establish.

The worker itself is host-owned. The host is the deployment serving the popup
documents. A Service Worker script must be served from that origin, so the host
registers one for its popup documents and calls `installPortKeeper()` from
that script. The handler acts only on its own keep and claim records (failing fast on
pre-token v1 keep/claim records without honoring them during a rolling worker
update) and leaves every other message and its ports to the host; installation,
update, and claiming policy stay the host's. The handler is exported from the `@libid/popup/worker` subpath
only, so worker-global types never enter the main package declaration. The
package registers nothing. `PopupWindow.current()` resolves registrations
as described above; control of the document is not required to message the
selected worker.

```ts
// @libid/popup/worker
declare function installPortKeeper(): void

declare class PortKeeper {
  constructor(worker: Pick<ServiceWorker, 'postMessage'>)

  keep(
    connectionId: string,
    port: MessagePort,
    peerOrigin: string,
    claimToken: string,
    backlog?: unknown[],
  ): Promise<void>
  claim(
    connectionId: string,
    claimToken: string,
  ): Promise<{ port: MessagePort; peerOrigin: string; backlog: unknown[] } | null>
}
```

The constructor fixes the active worker for both operations; the connection
version is the package constant. Each `keep` generates a fresh 256-bit
random `claimToken`, carried to the same-origin replacement in its transient
URL fragment envelope (using the reserved prefix
`!libid-popup-claim=<64hex>[&<caller>]`) and stripped by
`PopupWindow.current()` before exposing the caller's fragment.
`PopupWindow.current()` strips the envelope only from `window.fragment` and
does not mutate `location.hash`, so a host using `@libid/popup` directly
should clear the launch URL with `history.replaceState` if it does not want
the already-spent token left in the address bar (the token is single-use and
grants nothing once claimed or expired). `keep` resolves
only after the worker owns the exact port, after which connection replaces the
source document with the wrapped URL. `claim` atomically returns and removes
the unchanged port with its backlog only when both `connectionId` and
`claimToken` match (using constant-time comparison), or returns `null` when no
matching entry exists without disturbing any entry held under another
`claimToken`. A worker that does not answer within the reply deadline is
treated as holding nothing, so an unrelated worker on the origin never blocks a
fresh handshake; a malformed answer is a failure. `null` authenticates and
selects nothing; popup construction continues with its available browser
resources. A returned port is the selected carrier endpoint.

The two acknowledged calls are necessary because the worker must own the port
before the source document destroys itself and the destination document does
not yet exist. The Service Worker record and control-message encoding are
implementation details. Connection version, connection ID, transferable
count, duplicate ownership, and one-use claim are checked before ownership
changes. A record the worker cannot decode, one with another connection
version included, is not its own: it and its ports pass untouched, as the
host's traffic does, except that pre-token v1 keep/claim records (missing
`claimToken`) fail fast without honoring them (sending `document-departed` and
`{ ok: false }` on legacy keep, and `{ port: false }` on legacy claim without
evicting held entries) so a rolling worker update does not hang a departing
document or leak its port. A keep or claim with the wrong transferable count, or from
a client on another origin, closes its ports silently. A duplicate keep for the same `(connectionId, claimToken)` rejects both and
first tells each held port's application that its document departed; a keep
under a distinct `claimToken` never evicts another hop's entry.
Expiry deletes the entry and closes its port; an expired or
already-claimed entry is absent and yields `null`, the worker keeps no record
of it. Worker loss or a failed `keep` acknowledgement prevents navigation with
live state; a port the worker never took carries `document-departed` from the
page before it closes. Popup documents and the continuity worker must be
deployed from matching `@libid/popup` releases (`claimToken` is required on
both sides while `CONNECTION_VERSION` remains `1` for opener handshake
compatibility). No `BroadcastChannel`, cookie, IndexedDB record, request, or URL
carries the port.

A started port cannot be stopped, and an engine may drop values it has already
taken from the channel when the port is transferred; WebKit does. So from the
moment the source chooses to leave until the transfer, values the port still
dispatches are collected in order as its backlog and travel in the keep record.
The worker returns them with the claim, and the destination delivers them
before anything still queued in the port. A value the engine has taken but not
yet dispatched at the transfer escapes the backlog: Firefox dispatches it to the
departing document afterwards and WebKit drops it, so a value the application
sends right after `Navigate` can be lost. Either record spells the backlog only
when it is nonempty.

Preservation also serves the isolation fallback: a document that must be
isolated and is not keeps the port it just selected, before starting it, and
the isolated same-origin replacement claims it. Because the port was never
started, values the application sent after the handshake are still inside it
and arrive in the replacement in order.

Each operation carries its own reply `MessagePort` and waits at most
`KEEPER_REPLY_TIMEOUT_MS = 2_000` for the worker's answer. The popup resolves
the matching registration when it needs it rather than once at construction:
the host may register the worker in the same document after `accept` has
started, so preservation waits up to the reply deadline for a worker that is
still installing and fails closed if none activates. A claim only ever asks
an already active worker, since only that worker can hold a port.

## API

The application starts listening before the popup endpoint is ready:

```ts
// View: the addEventListener/removeEventListener surface of a Window.
declare function listenForPopupPorts(
  options: {
    view: View
    source: WindowProxy | null // retained handle, or null until native-anchor binding
    onBind: (source: WindowProxy) => void
    allowedPopupOrigins: readonly string[] | '*'
    connectionId: string
  },
  handlers: {
    onPort: (port: MessagePort, peerOrigin: string) => void
    onFail: () => void // the expected peer sent a malformed record
    onPending?: (pending: boolean) => void // an accepted handshake awaits its echo
  },
): () => void

declare function requestApplicationPort(options: {
  view: View
  opener: WindowProxy
  allowedOrigins: readonly string[] | '*'
  connectionId: string
  signal: AbortSignal
  timeoutMs?: number
}): Promise<PortCarrier | null> // null when the opener stays silent

declare class PortCarrier implements Carrier {
  // backlog: values a predecessor received after it chose to leave, delivered first
  constructor(port: MessagePort, readonly peerOrigin: string, backlog?: unknown[])
  /** Surrenders the port and backlog for `PortKeeper.keep`; this carrier is closed afterwards. */
  detach(): { port: MessagePort; backlog: unknown[] }
}
```

`listenForPopupPorts` installs one window listener synchronously for the
connection lifetime and sends nothing. When `PopupWindow` retained a handle it
requires that exact source; otherwise it binds `PopupWindow` to the source of
the first handshake whose observed origin is allowed and which exact-matches
the connection version and connection ID, and requires that source afterwards.
Each accepted handshake creates one channel, responds with the popup endpoint,
awaits the echo, and then reports the retained endpoint through `onPort`; the
connection installs it and closes the previous carrier. A newer accepted handshake
supersedes one still awaiting its echo. This replacement is private connection
machinery; callers continue using the same `PopupConnection`.

When the popup endpoint is ready, it calls and awaits
`requestApplicationPort`. It sends the handshake request; the listening
application validates it, creates the channel, and sends the response with the
popup endpoint. The popup validates that response, sends the same handshake
record over the transferred port, and resolves with that endpoint. A handshake
attempt from the opener that fails authentication rejects immediately; abort
rejects; the `OPENER_HANDSHAKE_TIMEOUT_MS` deadline resolves null so the
endpoint commits its fallback constructor. Every rejection
removes the window listener and closes every reachable port, and rejects with
the public `PopupError`. `PortCarrier` starts the port when the connection
subscribes, forwards unchanged structured-clone values, closes idempotently,
and `detach` surrenders the port and its backlog for preservation.

### Preserved origin binding

The successful handshake yields a `PortCarrier` with the browser-stamped peer
origin. Keep records and successful claim replies include `peerOrigin` alongside
the transferred port; claims without an entry contain only `{ port: false }`.
The worker retains this metadata only for that port's existing bounded lifetime.
The destination validates its shape and canonical origin, then checks its own
allowlist before installing the restored carrier. A malformed or mismatching
binding fails locally and does not select a fallback carrier. Same-origin worker code
is already inside the transport's trust boundary.

Application, popup documents, and worker use the same connection protocol
version. A keeper must preserve this binding; there is no path that guesses an
origin or silently restores a port without it.
