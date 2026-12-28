# Popup connection

This document defines the popup connection architecture. A `PopupWindow`
owns one popup from creation through closure. A `PopupConnection` composes over it,
establishes a bidirectional channel to an application page, moves caller-defined
values, selects one carrier for each participating popup document, and preserves
a transferable native resource across same-origin participating-document
replacement. Different participating popup documents may use different
caller-approved origins, including origins on different sites. It is not a
generic document-to-document abstraction.

`PopupConnection` represents one logical connection. It retains a usable
carrier for as long as possible and may preserve, transfer, or replace that
carrier transparently across document changes. Carrier identity, count, and
lifetime are not API guarantees. If no carrier can continue or be established,
the logical connection fails closed.

This implements the [normative popup transport](../../../../specs/popup-transport.md).
Continuity is best-effort: preserving the logical connection does not promise
delivery across carrier retirement or replay messages lost during navigation.

```ts
type ConnectionVersion = 1
```

`ConnectionVersion` exact-matches the connection's private cross-origin
authentication, carrier, signaling, and framing controls. It does not version
or describe any caller protocol. Same-origin continuity records between a popup
document and its host-deployed Service Worker (`@libid/popup/worker`) require
matching `@libid/popup` releases (see [Versioning](#versioning)).

### Connection ID

`connectionId` is a caller-supplied string with this exact canonical lowercase
RFC 4122 UUIDv4 grammar:

```text
^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$
```

The caller generates it with a cryptographically secure random-number
generator, normally `crypto.randomUUID()`. It must be fresh for every logical
popup connection and must never be reused, including after failure or closure.
Every participating document in that logical connection receives the same
exact value.

Connection constructors validate the grammar before starting carrier,
continuity, or signaling work. They do not normalize uppercase or other UUID
spellings. Freshness is a caller invariant: the package keeps no durable reuse
registry. Each endpoint exposes its validated value as `connection.connectionId`.

The topology is an ordinary browser tab running the application and one
adjacent popup. The application and popup may be cross-origin and cross-site.

```text
Application tab                              Popup
https://app.example                          https://popup.example
┌────────────────────────────┐ carrier ┌────────────────────────┐
│ PopupConnection.connect    │<=======>│ PopupConnection.accept │
└────────────────────────────┘         └────────────────────────┘
```

## Operating constraints

The connection must:

- connect the application tab and popup across origins or sites;
- preserve one logical connection while the popup crosses an external document,
  loses its initial browsing-context relationship, and enters an isolated
  document;
- require no connection-owned route, standalone script, or server endpoint on
  the application origin;
- require no additional top-level browsing context beyond the existing popup
  and no second user action;
- keep active work in the visible popup without requiring the application tab
  to remain visible or continuously scheduled;
- carry application-level messages directly between the two browser endpoints;
  no server relays or stores them or terminates their channel; and
- provide ordered bidirectional delivery across WebKit, Gecko, and Chromium on
  Android, iOS, Linux, macOS, and Windows, including when mobile browsers show
  only the popup and suspend the application tab, without browser-specific
  protocol branches or user-agent detection.

## Boundary

`PopupWindow` owns:

- popup creation, native-anchor adoption, its retained handle, direct
  navigation, and direct closure on the application side; and
- the current window, its opener, and Service Worker access on the popup side.

`PopupConnection` owns:

- one logical connection bound to the caller-supplied connection ID and
  connection version, plus its immutable allowed popup-origin set;
- composition over an injected `PopupWindow` and connected navigation and
  closure;
- selection and ownership of one authenticated carrier;
- ordered delivery and continuity across popup document replacement;
  and
- one active carrier at a time, carrier replacement after external navigation,
  connected navigation, connection closure, cleanup, and race resolution.

Carriers own endpoint authentication, establishment, physical serialization
where required, native framing, resource cleanup, and delivery mechanics. Each
caller-registered `MessageType` owns one message's structural decoding and
routing discriminator. Callers own the permitted message set, protocol order,
navigation destinations, route meanings, state transitions, and outcomes. The
connection invokes decoding and dispatch but does not interpret the resulting
message.

## Failure and security rules

- A carrier is selectable only after it authenticates both endpoints.
- One connection admits at most one current popup endpoint and one active
  carrier. MessagePort additionally binds the exact window handle; a fallback
  carrier authenticates its peer without proving that handle's identity. Each new
  document authenticates and selects its own carrier; stale results are inert.
- Application-level messages travel only over the active end-to-end carrier.
  Rendezvous and continuity
  controls carry none; neither do cookies, durable storage, request data, or
  URLs.
- A carrier may validate its generic value domain, bounds, and framing but
  cannot inspect a message discriminator or interpret, classify, synthesize, or
  alter its meaning.
- Wrong, stale, duplicate, replayed, or post-close control messages cannot bind,
  select, reopen, or mutate connection. The registered `MessageType` validates
  structure; callers validate protocol state and order.
- Carrier, endpoint, continuity mechanism, or browser-context loss is never
  delivery, success, cancellation, or recovery.
- Background suspension may delay delivery but is not success, cancellation,
  or a reason to select another carrier; delivery after resumption preserves
  order.
- An observed failure closes reachable resources and releases no later value;
  the caller determines the outcome.

## API

The module has one long-lived application endpoint and a fresh popup endpoint
for each popup document. `PopupWindow` factories capture the endpoint's browser
resources; connection constructors receive only that injectable wrapper and
authentication inputs:

```ts
const openedWindow = PopupWindow.fromAnchor(event)
const applicationConnection = PopupConnection.connect<Messages>(openedWindow, {
  connectionId,
  allowedPopupOrigins,
  fallback,
  onDiagnostic,
})

const currentWindow = PopupWindow.current()
const popupConnection = PopupConnection.accept<Messages>(currentWindow, {
  connectionId,
  allowedApplicationOrigins,
  fallback,
  onDiagnostic,
})
await popupConnection.ready
```

Messages are caller-owned classes registered independently. The connection
requires unique discriminators but defines no protocol namespace, closed union,
or caller message type.

`PopupWindow.fromAnchor(event, features?)` and `PopupWindow.open(features?)`
create the application-side lifecycle object under a fresh random window name
and synchronously attempt `window.open('about:blank', name, 'popup,…')`: the
popup is always requested as a separate window, and the optional `features`
string adds only size or position; a string carrying `noopener` or
`noreferrer` is rejected because the MessagePort carrier needs the opener.
The name is random rather than counted, so a page reload never reuses an
earlier popup by name.
`PopupConnection.connect` composes over that exact object, synchronously arms
native-anchor binding, and never accepts a caller-supplied `WindowProxy`. It never
constructs a `PortKeeper`. `PopupWindow.current()` captures the popup document,
its opener, and the origin's host-registered Service Worker registrations. By
default a keep uses the registration that will control the destination URL and
a claim asks every registration on the origin at once, so the port is found
whichever registration controls the claiming document. With `scope`, keep and
claim use the registration with
exactly that same-origin scope and no other. In both modes the registration
may not exist yet when the hop begins; the keep waits up to the keeper reply
deadline for it to activate, including through the interval an engine exposes
it without a worker.
`PopupConnection.accept` composes over that object. When the arrival fragment
carried a per-hop continuity capability and an active registration is
available, it privately constructs a keeper and attempts `claim` with both the
connection ID and that capability before selecting a new carrier. A matching
entry restores its native port; no capability or no matching entry leaves the
fresh endpoint to use its available opener or signaling resources normally.

`accept` may also take `isolationFallbackUrl`, which requires cross-origin
isolation of the accepting document. After selecting its carrier and before
installing delivery or settling `ready`, the endpoint checks
`crossOriginIsolated`. An isolated document proceeds. A non-isolated document
keeps its still-unstarted port through the worker, so every value the
application already sent stays queued inside it, settles `closed` as closed,
and replaces itself with the isolation fallback, which restores the port and
becomes ready. The isolation fallback is resolved against the current document, must be
same-origin, with the URL policy below and without a fragment of its own, and always carries the
document's captured fragment, the value `PopupWindow.current` was given or
read at adoption. The endpoint takes that snapshot from the window and keeps it
only while it may still leave for the isolation fallback: a non-isolated
document drops it once its endpoint ends, and an isolated one keeps none.
Because the host may register its worker in the same document, the endpoint
waits up to the keeper reply deadline for that registration to become active
before it keeps the port. A document that
already is the isolation fallback, compared by origin, path, and query, and remains
non-isolated fails with
`isolation-unavailable` and reports its departure over the carrier it holds, so
the application's side closes instead of waiting; a refused keep or missing worker fails as it does for
`navigate`. Only a MessagePort is preserved. When no port is available and the
fallback constructor is the only remaining source, the non-isolated document
does not invoke it: a carrier it produced could not cross the replacement, so
the document replaces itself first and the isolated destination establishes
the only carrier through its own fallback constructor, from the same
still-unused signaling round. The intermediate document spends no connection,
never becomes ready, and delivers nothing. Before the first carrier is
selected, application sends throw. After a previous carrier was retired, the
application may still hold its unusable side: sends succeed locally and are
lost until the destination authenticates. Preparing a signaling round does
not authenticate the replacement or queue messages for it. This is what lets
a host serve one document with Document-Isolation-Policy for engines that
honour it and a COOP isolation fallback for the rest, with no protocol change.

`connect` copies `allowedPopupOrigins`, and `accept` copies
`allowedApplicationOrigins`. Both accept nonempty, duplicate-free lists of:

- Canonical HTTPS origins (HTTP is also accepted on exactly `localhost` and
  `127.0.0.1`, at any valid port).
- `*.lib.id`-style patterns: lowercase DNS suffixes matching subdomains at any
  depth, HTTPS and default port only. The apex `lib.id` needs its own entry.
- `*`, admitting any canonical web origin under that URL policy. Either option
  can also be the literal `'*'` instead of an array.

Invalid entries and duplicates are rejected, including in a list containing `*`.
Patterns govern admission only. Handshakes, MessagePort replies, restored ports
and fallback carriers bind the exact authenticated peer origin; they never use
an admission pattern as a message destination. Scheme and port remain part of
exact entries. The URL policy also applies to navigation and isolation fallback,
whose destinations must be concrete URLs. Admission neither selects destinations
nor turns an external document into a participant.

There is no public role field or per-operation role branch. Callers never
supply a keeper, route, or phase.

Both endpoint records include the same caller-supplied connection ID. The
package supplies `ConnectionVersion` internally. Connection uses the ID for
authentication, continuity, and private signaling without recovering it from
transported values. It exact-matches both values in private carrier and
navigation controls but assigns neither caller-level semantics. The connection
ID lives for the logical connection; individual carrier attempts do not consume
it.

A popup endpoint constructed from `PopupWindow.current()` and an immutable
application-origin set sends the MessagePort carrier's private handshake before
carrier selection. For that carrier, its connection ID and connection version
are correlation metadata, not capabilities or caller values. WebRTC uses the
randomized connection ID only as rendezvous correlation combined with the
authenticated endpoint origin and role; the ID alone grants no authority. The
application endpoint validates and consumes the control without exposing it to
caller code.

`PopupWindow.fromAnchor` and `PopupWindow.open` bind a returned handle privately. When the browser
returns no handle, `PopupConnection.connect` listens for the popup created by the
native anchor. It considers only the expected initial private control with the exact
connection ID and connection version from an allowed popup origin. After
exact validation it internally calls
`PopupWindow.bind(MessageEvent.source)` once.
An attempt with another connection ID, from an origin outside the allowlist, or
from any other window once a handle is known is not addressed to this connection
and is ignored. A malformed record from an eligible peer, such as a wrong version,
extra fields, or transferred ports, rejects the connection. `bind` is
package-internal and never accepts or interprets a caller message.
`PopupWindow.opened` is initially true only when scripted creation returned a
handle and becomes true after successful native-anchor binding.

When a document change cannot preserve the popup endpoint's current carrier,
the connection retains its logical state and bound popup browsing context while
it prepares a replacement. An active WebRTC carrier privately asks the
application endpoint to start the next one-use signaling round and waits for its
readiness before the popup navigates. The next participating popup document
calls `accept` and installs the selected carrier under the same logical
connection. These mechanics are transparent to the caller.

### Popup creation and native-anchor binding

The caller renders an action-specific anchor. On its activation the package
attempts popup creation and arms native-anchor binding; the caller connects and
navigates before the handler returns:

```ts
function activate(event: MouseEvent) {
  const popupWindow = PopupWindow.fromAnchor(event)
  const connection = PopupConnection.connect(popupWindow, {
    connectionId,
    allowedPopupOrigins,
  })
  void connection.navigate(url, fragment)
}
```

`PopupWindow.fromAnchor(event, features?)` is one-shot. Unless the browser is
told embedded (see below), it names the popup, sets the anchor's
`target` to that name, and attempts `window.open('about:blank', name, 'popup,…')`
first. When the browser returns a
usable handle, `PopupWindow` retains the exact `WindowProxy` and suppresses the
anchor's native navigation; only a later `navigate(url)` chooses the
destination. When creation returns `null`, the activation's native anchor
navigation proceeds, and a `navigate` or `navigateAway` while the activation is
still dispatching sets the anchor's `href` to its destination; after dispatch it
performs no browser operation while binding is pending. The application
connection binds only the popup whose initial private control authenticates for
this connection ID and one of its allowed popup origins.

Neither the anchor, in any letter case, nor `features` may request `noopener`
or `noreferrer`: native-anchor binding needs its opener relationship long
enough to authenticate and transfer the carrier port, so for such a request, or
an activation whose target is not an anchor, `fromAnchor` suppresses the
navigation and throws `TypeError` before opening anything.

The anchor is a compatibility hedge for an environment or embedding policy
which rejects scripted popup creation, not a second user flow. It must exist
before activation so native-anchor binding proceeds in the same tap. Both paths use the
same target and create one script-closable top-level traversable, using the
retained handle for direct operations and unavailable-window detection. Before native-anchor binding no handle exists to
observe. Closure is never delivery, cancellation, or another caller-protocol outcome.

In an embedded browser (a wallet's or social app's in-app browser) neither
path works: `window.open` returns `null`, loads the destination over the
application page, or opens a window the application cannot reach, as a tab
the person may find no way back from. Where the engine says so before any
window, the browser is embedded from the start: an Android WebView, by the
client-hint brand `Android WebView` (also where the user agent claims Chrome)
or the `wv` token, a React Native WebView on any platform, by the bridge it
gives the page (`window.ReactNativeWebView`), which no browser has (MetaMask's
on iOS exposes service workers), or WebKit on iOS or iPadOS without service workers in a
secure context, which WebKit gives only to the browsers Apple admits, and with
an app's script message handlers (`window.webkit.messageHandlers`), which
Safari never exposes, even in Lockdown Mode, where it hides service workers
too. There `PopupWindow.embedded` is true, and `open` and `fromAnchor` create
no window and cancel the anchor's navigation. Beyond that the package
does not guess from the user agent or page globals, which hosts rewrite and
real browsers share. It judges outcomes instead, and fails the connection
when:

- scripted creation under transient activation returns no window and leaves no
  anchor to make one, or returns the application document itself, which the
  browser then navigates (the connection fails with `popup-unsupported` at
  once). A window whose handle reads open but whose location reads as another
  origin's at creation counts as none: the browser did not link it to the
  application document (some Safari on iOS), which can neither navigate it
  (WebKit's SecurityError "The operation is insecure.") nor close it, nor be
  reached from it. An anchor's activation then proceeds as for a blocked
  window, and the connection reports `window-unreachable` before
  `window-blocked`;
- the connection was given `keepsOpener: true`, its first destination keeping
  the opener, and the retained handle first reads closed within 2 s of the
  window's creation, before anything loaded in the window and before any
  carrier, and stays so until the loss fails the connection, after the first
  navigation's grace or once a fallback gives up, the application document by
  then never hidden nor unfocused, for an activation without a modifier key or
  button (it fails with `popup-unsupported`).
  Without that promise the loss could be the destination's own isolation
  (COOP), which severs the handle as it commits; later, after a load, or once
  the window reached the person (WebKit on iOS reads it closed while a slow
  first destination loads), closure stays `popup-unavailable`;
- with `keepsOpener: true`, the window is still on its `about:blank` and
  unfocused or hidden 2 s after its creation, while the application
  document is in view and was neither hidden nor lost focus: a window shown
  to the person does one or the other at once, and a headless browser, which
  never moves the application's focus, still shows the window focused and
  visible. Rabby on Android keeps such a window where nobody sees it. An
  activation with Ctrl, Cmd, Shift, Alt or the middle button, which asks for
  a tab of its own that a browser may open behind the page, is not judged
  (`fromAnchor` reads its event; `open` the one it is given, or else
  `window.event`, which a listener in a shadow tree does not see). A
  pending fallback or handshake is waited for (it fails with
  `popup-unsupported`);
- an anchor's navigation under an activation leaves the application document in view, never hidden,
  2 s after the activation, with no window bound and nothing connected, dropped
  or still loading over it, where a window would have taken the person to it
  (not for a modifier key or middle button, which opens a background tab); a
  pending fallback or handshake is waited for (it fails with
  `popup-unsupported`);
- with `keepsOpener: true`, the application document turns visible again,
  with nothing loaded in the window, after the connection navigated a window
  whose handle still reports open, or after an anchor's navigation that bound
  no window, as when the wallet opened it in another app. A pending fallback
  or handshake is waited for (it fails with `popup-unsupported`).

Something loaded in the window once a destination is seen committing, the
window's document asks for a handshake, or a carrier is selected.

The [application endpoint](../src/connection.ts) owns browser listeners,
timers, carrier selection and diagnostics. It feeds observations and timestamps
to one [PopupAvailability](../src/availability.ts) per connection. Polling and
direct navigation share the same record of handle loss and recovery.

Such a failure fails only its own connection: nothing is kept, and the next
creation tries a window again. `PopupWindow.embedded` reports the engine's
word, so the next activation can offer another path. Where it is true, `open`
and `fromAnchor` create no window and cancel the anchor's navigation, which in
some wallets would replace the application page; their connection fails
`popup-unsupported` at once.

The application lifecycle object and both connection endpoints expose:

```ts
interface Message {
  readonly type: string
}

interface MessageType<M extends Message> {
  readonly type: M['type']
  decode(value: unknown): M
}

declare class PopupWindow {
  readonly opened: boolean
  readonly fragment: string

  /** @internal PopupConnection.connect calls this after exact validation. */
  bind(source: WindowProxy): void

  static fromAnchor(event: MouseEvent, features?: string): PopupWindow
  static open(features?: string, event?: Event): PopupWindow
  static current(fragment?: string, options?: { scope?: string }): PopupWindow
  static readonly embedded: boolean
}

interface PopupConnection<Out extends Message, In extends Message = Out> {
  readonly connectionId: string
  readonly ready: Promise<void>
  readonly closed: Promise<ConnectionEnd>
  readonly peerOrigin: string | null
  readonly canNavigateAway?: boolean | undefined
  expectDocument?(): void
  send(message: Out): void
  on<N extends In>(
    message: MessageType<N>,
    handler: (message: N) => void,
  ): () => void
  navigate(url: string, fragment?: URLSearchParams): Promise<void>
  navigateAway(url: string, fragment?: URLSearchParams): Promise<void>
  close(): Promise<void>
}

type ConnectionEnd =
  | { outcome: 'closed' }
  | { outcome: 'failed'; code: PopupErrorCode }

class PopupError extends Error {
  readonly code: PopupErrorCode
}

type CarrierConstructor = (signal: AbortSignal) => Promise<Carrier>

interface PopupDiagnostic {
  readonly code: string // stable identifier catalogued in METRICS.md
  readonly timestamp: number
  readonly durationMs?: number
}

// @libid/popup/worker
declare function installPortKeeper(): void

declare const PopupConnection: {
  connect<Out extends Message, In extends Message = Out>(
    popupWindow: PopupWindow,
    options: {
      connectionId: string
      allowedPopupOrigins: readonly string[] | '*'
      fallback?: CarrierConstructor
      onDiagnostic?: (event: PopupDiagnostic) => void
      keepsOpener?: boolean
    },
  ): PopupConnection<Out, In>

  accept<Out extends Message, In extends Message = Out>(
    popupWindow: PopupWindow,
    options: {
      connectionId: string
      allowedApplicationOrigins: readonly string[] | '*'
      isolationFallbackUrl?: string
      fallback?: CarrierConstructor
      onDiagnostic?: (event: PopupDiagnostic) => void
    },
  ): PopupConnection<Out, In>
}
```

The package build enables TypeScript `stripInternal`, so `bind` is available to
package source but absent from the emitted public declaration. `PopupWindow`
exposes no direct navigation or closure; its direct operations are
package-internal and reachable only through `PopupConnection`.
`installPortKeeper` is the Service Worker handler the host, the deployment
serving the popup documents, composes into its own popup-origin worker
script. It is exported only from the `@libid/popup/worker` subpath so the main
entry carries no worker-global types; see the
[MessagePort carrier](message-port.md#internal-portkeeper-api).

`PopupConnection` owns one connection-lifetime cancellation signal and
document-local MessagePort cancellation. Pending handshakes, signaling, carrier
replacement, and connection closure use those signals; `close()` aborts all of
that work. Cancellation machinery is not part of the public API.

The `fallback` constructor builds one ordinary authenticated `Carrier` and is not another
connection abstraction. `connect` invokes a supplied constructor exactly once
for the logical connection so opener-independent signaling is armed before
navigation. It retains and observes the pending promise without awaiting it or
producing an unhandled rejection. Selecting MessagePort does not abort this
standby: it remains armed until it is consumed by a later participating popup
document, fails, or the logical connection closes. `accept` invokes its supplied
constructor only after MessagePort becomes unavailable. A carrier module may
perform synchronous, networkless destination bootstrap while producing that
constructor; in particular, the popup-side WebRTC factory consumes its private
navigation metadata before `accept` begins carrier selection. Connection passes
its connection-lifetime abort signal; the constructor closes over every
carrier-specific option.

Before navigation without an active carrier, the application starts the next
document-local MessagePort operation while retaining any unused fallback carrier.
Before popup-side navigation destroys an active WebRTC carrier, that carrier
privately requests and awaits preparation of its next signaling round from the
application endpoint. Connection closure aborts every pending operation.
If no constructor was supplied when a fallback carrier becomes necessary, connection
records stable code `fallback-unavailable` and closes.

`onDiagnostic` receives sanitized local events from construction onward. It is
advisory, may throw without affecting connection behavior, and initiates no
package-owned network or durable-storage work. Its data rules and measurement
catalog are defined by [metrics and diagnostics](../METRICS.md).

Higher-level popup logic supplies its composition-owned message union to
`PopupConnection<M>` and registers the union's classes and handlers.
Connection-owned lifecycle controls are decoded and consumed internally and
never reach caller handlers.

The transported implementation type is private:

```ts
type WireMessage<M extends Message> = M | PopupControl
```

Public `send` and `on` expose only `M`. `navigate` and `close` create the
controls. Their discriminators are reserved; sending or registering a caller
message with either discriminator rejects.

On the popup side, `navigate` coordinates carrier continuity and replaces the
current document, preserving or replacing the carrier internally as needed;
`close` closes the current popup and connection. Neither can create another
browsing context. On the application side, the same operations use the control
messages described below whenever a carrier is active and otherwise delegate to
`PopupWindow` when its retained handle remains available. Callers never manage
carrier reconnection.

`send` accepts the composition-owned union `M` and is not a delivery
acknowledgement. It throws `send-unavailable` synchronously without an active
carrier and `connection-closed` once the endpoint has ended, as `navigate` and
`navigateAway` do; the connection queues no caller value. Apart from rejecting
reserved control discriminators and types routing would reject (empty or longer
than 64 characters), the connection does not revalidate trusted local input.

`on` registers one message class and handler by `message.type` and returns an
unsubscribe function. Duplicate, reserved, or unroutable registrations throw
synchronously.
Both constructors return synchronously and select carriers afterwards, so
handlers registered before the caller yields precede every delivery; `ready`
settles once a carrier is selected and rejects with the failure code if the
endpoint failed first. An application endpoint that ends closed before any
carrier rejects it with `connection-closed`; a popup document that releases
itself, as on its isolation hop, leaves it pending for its successor. `closed` settles exactly once with the connection's
terminal outcome, including an authenticated best-effort document-departure
notification. Without a selected carrier or a pending fallback carrier, an unavailable retained
handle instead fails with `popup-unavailable`, or with
`popup-unsupported` where the loss counts as a browser that cannot keep the
window (see above): closure and provider COOP
severance are indistinguishable but neither can recover on this path. Detection
polls every 250 ms; terminal cleanup stops polling. Between a direct navigation from the
initial `about:blank` and its first commit, the handle must read unusable for
`RENAVIGATE_MS` (3 s) before the connection fails, since WebKit on iOS can read it closed
for a moment while the destination loads; once a destination has committed, the first
unusable reading fails. Before failing, the endpoint reports why the handle is unusable:
`handle-closed` or `handle-unreadable` (reading `closed` threw), with `durationMs` since
the first unusable reading. A usable reading after unusable ones reports `handle-recovered`
with the same duration. A direct `navigate` or `navigateAway` the browser refuses, for a
handle that reads open, reports `handle-unnavigable` and fails the connection as a lost
window would, rejecting with that code instead of the browser's error.
A pending authenticated handshake holds an unusable handle for `RENAVIGATE_MS` from the later of
its first unusable reading and the handshake's answer, committed or not: an acknowledgement
the popup already sent (as when COOP
severs the handle after the popup took its port) arrives within it, and a popup closed
mid-handshake fails then instead of at the 30-second opener deadline.
A pending fallback carrier has no connection-layer deadline; its rejection removes that
recovery option, while resolution installs the authenticated carrier. Existing
carriers remain usable despite handle severance. Unobserved loss and silence
alone still remain pending. This is the only channel through which a failure
without an invoking operation reaches the caller. For each inbound carrier value, the connection reads only a bounded string `type` from a plain record,
selects the registered `MessageType`, calls `decode` exactly once, and invokes
that handler. An unknown or unregistered type, malformed routing discriminator,
or thrown decode closes the connection and delivers no message. An exception
the handler itself throws is the caller's, propagates to the event loop, and
changes no connection state. The registered set therefore enforces participant
direction without hardcoding protocol types in the connection; the handler
still enforces state and order.

The endpoint's terminal outcome does not establish the physical window's state.
An Application endpoint can fail while an external provider continues running;
the returned popup then independently attempts connection. Its host MUST handle
`ready` rejection locally and retain the failure code if it also observes `closed`.
In particular, a simultaneous failed `closed` outcome must not mask readiness
failure with a generic "connection closed" message. `PopupError.code` identifies
the failure; the host owns its display text.
`PopupError.message` contains the code without user-facing explanation. An absent
opener with no configured fallback constructor fails locally with `fallback-unavailable`,
without needing Application to send a message. A silent opener retains the
existing bounded handshake wait before fallback-carrier selection.

`navigate` is available on both connection endpoints. The application endpoint
always sends the private control defined by [popup control](control.md) when a
carrier is active. Without one, it uses its exact retained `WindowProxy` only
while the handle is non-null and not closed. The popup endpoint prepares
continuity and replaces its own document without sending that control.
`navigateAway` is the operation for a non-participating destination: the
application endpoint navigates its retained `WindowProxy` directly, never
sends the destination over the carrier, retires the current carrier without
preserving it, and keeps its listener armed for the next participating
document; while the handle reports closed it rejects, as `navigate` does, with
the code the loss ends the connection with, and ends it; while a carrier or
fallback could still recover, or a pending handshake's or the first navigation's
grace still runs, it rejects with `popup-unavailable` and ends nothing, leaving the
window check to judge the loss. It performs no browser operation while native-anchor binding is pending. The
popup endpoint's `navigateAway` releases its carrier and replaces its own
document without invoking the keeper. On the popup endpoint, `navigate` and
`navigateAway` reject with `popup-unavailable` once the document has accepted a
control or started leaving: that document is already on its way out. The destination of `navigateAway` is private to
the endpoint that performs it and never crosses a carrier, which is why no
control exists for it and why an isolated popup must initiate its own
departure. `close`
uses a non-null, non-closed retained handle directly and otherwise sends its
control over an active carrier. It releases the logical connection and requests
window closure idempotently. The browser may leave the window open. Internal failure cleanup releases resources without
invoking either operation or controlling popup lifetime.

On the application endpoint, `canNavigateAway` samples whether direct window
control is available. A port can still carry `navigate` after isolation makes
this false. The value is unknown before native anchor binding, on the popup
endpoint and with older implementations. A positive snapshot can change.
Handle a later rejection of `navigateAway` as usual.

`expectDocument` tells the application endpoint that the popup is replacing itself
across origins, which releases the popup's port without a report. The endpoint
retires its dead carrier and polls the window as it does after `navigateAway`.
It keeps a carrier that prepares its own replacement before the popup leaves.

Caller messages sent over a carrier before a `Navigate` control are delivered
to the popup's handlers before the popup acts on the control, on every
destination. A transition that must carry the application's reply is
therefore application-driven: the application replies, then navigates. When
the popup selects the destination, it navigates only after receiving the
reply. An application-side `navigateAway` issued immediately after a `send`
does not wait for the port and can lose the reply; the popup initiates that
departure instead. After the application sends `Navigate`, ordinary messages
it sends cannot reach the departing document: when the port is preserved,
they wait in it and reach the destination once it accepts, provided the
destination registered their handlers before yielding, but Firefox and WebKit
can lose one that arrives as the port is transferred (message-port.md). When
the carrier is retired instead, including a same-origin nontransferable
carrier, they are lost until the destination authenticates. Send what the
destination needs only after it announces itself.

`navigate` and `navigateAway` take a fragment-free canonical URL satisfying
the origin scheme/host policy above and,
separately, optional fragment fields as `URLSearchParams`. The endpoint
serializes the fields at the call, so later mutation of the object is
invisible, appends them as the fragment, and treats them as opaque protocol
data: no field is reserved, parsed, or related to the connection ID. A URL
spelling its own fragment, even an empty `#`, is rejected. Ordinary navigation
may cross origins and carry a fragment; destination selection and disclosure
policy belong to the calling protocol. Popup-initiated navigation acts locally
and discloses neither destination nor fragment to the application through any
control, diagnostic, or signal; application-initiated navigation carries the
serialized destination in the existing `Navigate` control.

`navigate` accepts a caller-selected opaque URL. It does not select the route or
interpret caller-owned fields:

- while a carrier is active, the application endpoint sends `Navigate` over it;
- without an active carrier, the application endpoint arms the next
  document-local MessagePort operation, retains an unused fallback carrier, and
  navigates its exact retained `WindowProxy` only while that handle is non-null
  and not closed; while native-anchor binding is pending it performs no browser
  operation; and
- either the popup endpoint calling `navigate` or the popup receiving that
  control preserves a transferable carrier, deliberately releases it for a
  cross-origin rebind, or privately prepares a replacement for a non-transferable
  WebRTC carrier, then replaces its current document.

A selected MessagePort is preserved through `PortKeeper` only when the target
has the current popup origin. For a different origin, including one on another
site, connection does not send the port to the source origin's worker. It
releases that popup endpoint and leaves the application listener armed; an
allowed destination establishes a fresh MessagePort through its surviving
opener. If isolation removes that opener, only the configured fallback constructor can
establish the destination carrier. The logical connection ID and caller
handlers remain unchanged. While replacement is pending, caller values
sent by the application succeed locally and are lost, as during any other
non-participating window; the application cannot observe that release.

For WebRTC replacement, connection gives the caller-selected target unchanged
to the carrier's package-private preparation hook and navigates only to the
prepared target returned by that hook. Connection does not inspect or construct
the carrier's private navigation metadata. The destination's popup-side WebRTC
factory copies, validates, and clears that metadata before `accept` attempts
MessagePort and, only if unavailable, commits that constructor. Invalid
metadata or preparation
rejects popup construction before carrier selection; preparation failure closes
the connection without navigation.

Navigation to a non-participating document may wait for user interaction. A
preserved port expires there and the application's former carrier becomes
unusable. The application cannot observe that expiry: it retains the carrier
until a later participating document's handshake replaces it or the connection
closes. No application message is deliverable while the popup is
non-participating: every `send` and `navigate` issued meanwhile succeeds
locally and is lost, while `close` still uses the live handle. An initial
fallback carrier which has not yet been selected remains armed.
The next participating document may use it to establish the first RTC carrier
without navigation-round metadata. Connected navigation between participating
documents may instead preserve a transferable port across the bounded
replacements defined below.

The factory installs the appropriate operation from the native resource it
owns, never from the URL. A failed port preservation or successor preparation
rejects before navigation; an isolation hop with only a fallback constructor and no carrier yet
instead connects at the destination. The application endpoint has no keeper,
including a no-op implementation.

## Carriers

A carrier is a connection-internal adapter from native browser communication
resources to the common `send`, `on`, and `close` operations. It owns endpoint
authentication, establishment, delivery mechanics, and its nontransferable
native resources. Each carrier defines the endpoint identities it accepts and
returns an adapter only after authenticating both sides.

Connection selects and owns the resulting authenticated carrier for the current
popup document. A carrier does not interpret transported values, choose another
carrier, or navigate a document.

The browser-local [MessagePort carrier](message-port.md) is built in.
An explicitly supplied [WebRTC carrier](webrtc.md) constructor
provides the opener-independent fallback carrier; it is specified but not
implemented yet, so descriptions of it here state its intended contract.

MessagePort is preferred while the popup retains its opener. WebRTC defines the
opener-independent fallback-carrier boundary when supplied; its exact signaling-service
contract is outside this specification.

### Carrier API

Each carrier module owns construction of its native browser resource and adapts
it to the same connection-internal delivery operations:

```ts
interface Carrier {
  readonly peerOrigin: string
  send(value: Message): void
  on(handler: (value: unknown) => void): () => void
  close(): void
}

declare const prepareNavigation: unique symbol
declare const onReplacement: unique symbol

interface NavigationCarrier extends Carrier {
  [prepareNavigation](target: string): Promise<string>
  [onReplacement](handler: (carrier: Promise<Carrier>) => void): () => void
}
```

Local sends satisfy the base `Message` shape without making the carrier
understand the protocol. Received values remain `unknown`: they crossed a
remote browser boundary and become a concrete message only after the connection
selects and runs the registered `MessageType`.

The adapter does not own navigation policy. Connection retains a transferable
`MessagePort` only when navigation moves ownership; the WebRTC carrier retains
and closes its own peer and channel.

The two symbol-keyed hooks are package-private RTC lifecycle hooks, not caller
messages or public controls. On the selected application carrier, connection
registers one `onReplacement` handler and retains the authenticated carrier
promise it receives. On the popup carrier, connection calls
`prepareNavigation` with the caller-selected target and navigates only to the
prepared target it resolves. The RTC carrier internally starts and authenticates
the exact next signaling round, adds its private navigation metadata, and
reports the resulting replacement carrier without exposing any of those
mechanics to connection. The fresh popup-side WebRTC factory consumes that
metadata before selection. Each endpoint installs the resolved carrier for the
same logical connection. Any hook, constructor, timeout, metadata, or replacement
failure closes without navigation or caller delivery.

Only a carrier implementing both exact symbol-keyed functions supports this
path. MessagePort implements neither and uses `PortKeeper`. Callers cannot
invoke, register, or replace either hook.

### Selection

The popup endpoint chooses one physical path for each participating document;
the application does not run an independent first-promise-wins race:

1. The application keeps one document-local MessagePort operation and the
   connection-lifetime fallback constructor armed.
2. A popup with a usable opener completes exact source/origin authentication,
   validates the transferred port, and echoes the existing private MessagePort
   handshake over that port. Only that echo makes MessagePort selectable on the
   application endpoint. The fallback carrier remains pending and unused.
3. A popup whose opener is null or reports `closed`, or which receives no
   valid response within `OPENER_HANDSHAKE_TIMEOUT_MS = 30_000`, commits its
   configured fallback constructor. The authenticated fallback carrier
   resolving on the application endpoint confirms that choice and replaces any carrier belonging to the preceding
   popup document. An authentication failure is terminal rather than a reason
   to downgrade; an unavailable fallback carrier also terminates.

Selection is atomic. Installing an authenticated carrier closes the obsolete
carrier and document-local operation, while the unused connection-lifetime
fallback carrier remains armed. Stale acknowledgements, carrier completions, signaling,
or values from an earlier popup document are inert. An unexpected failure of
the current document's active carrier never initiates the fallback carrier by itself; a
fresh participating document must authenticate its own selection. A controlled
document replacement may install a fresh carrier under the same logical
connection only after its replacement path is prepared.

`send` always uses the selected authenticated carrier. Only MessagePort is
transferable: connection may preserve its selected native port, while an
established `RTCDataChannel` is never handed across navigation. WebRTC
replacement establishes a fresh authenticated carrier in the destination
through the already-armed exact signaling round.

## Continuity across navigations

Continuity preserves the logical connection at best effort while the popup
replaces one participating document with another. It may preserve the same
carrier or authenticate a fresh one; it does not preserve the old JavaScript
heap or an `RTCDataChannel`, and does not recover lost messages.

Only a direct `PopupConnection.navigate()` between participating documents
performs managed carrier preservation or replacement. Any navigation outside
that API, including an external document's redirect, loses the current carrier.
Before RTC has been selected, the pre-armed initial fallback carrier may still establish
the first RTC carrier in a later participating document; this is establishment,
not preservation. After RTC is active, an unmanaged navigation cannot prepare
or identify the next signaling round and terminates the logical connection.

A transferable carrier may preserve its authenticated native resource across
an immediate same-origin participating-document replacement. A cross-origin
replacement, including a cross-site replacement, establishes a fresh carrier.
A nontransferable carrier instead prepares its replacement before navigation
and installs it after the destination authenticates. The caller observes
neither mechanism and cannot recover from continuity loss.

The [MessagePort carrier](message-port.md)
owns transferable-port preservation, its Service Worker bridge, timing, and
failure rules. The [WebRTC carrier](webrtc.md#private-navigation-preparation)
owns fresh-round preparation for its nontransferable data channel.

## Document-Isolation-Policy evolution

[Document-Isolation-Policy (DIP)](https://wicg.github.io/document-isolation-policy/)
can isolate a popup-owned cross-origin iframe without applying COOP/COEP to its
whole frame chain. With interoperable support, a non-isolated popup document
could retain its ordinary opener connection while isolated work runs in that
iframe. That would remove the top-level document replacement and its
connection-continuity machinery. It would not protect against an external page
which itself severs the opener with COOP, so the opener-independent carrier
remains a separate fallback carrier.

DIP support is tracked by the [Chrome documentation](https://developer.chrome.com/blog/document-isolation-policy),
[Mozilla standards position](https://github.com/mozilla/standards-positions/issues/1074),
[Firefox implementation](https://bugzilla.mozilla.org/show_bug.cgi?id=2063367),
and [WebKit standards position](https://github.com/WebKit/standards-positions/issues/399).

Reconsider the popup topology only after Gecko and WebKit ship compatible
behavior and real-device tests confirm cross-origin isolation, shared-memory
WASM threads, cross-origin iframe messaging, asset policy, and mobile lifecycle
behavior. Without that qualification, top-level isolated work uses connection
continuity.

## Versioning

The package supplies one `ConnectionVersion` to both endpoints; there is no
runtime negotiation. Breaking cross-origin authentication, carrier, signaling,
or framing changes increment `ConnectionVersion` independently of every caller
protocol; compatible changes keep the version. Same-origin continuity records
between a popup document and its host-deployed Service Worker (`@libid/popup/worker`)
use exact-key schema validation and require matching `@libid/popup` releases on
that origin (a page/worker mismatch fails closed rather than negotiating), so
continuity upgrades do not break independently deployed cross-origin
applications.

## Authenticated peer origin

`connection.peerOrigin` exposes the exact origin authenticated by the selected
carrier. It is available after `ready`; it is `null` before selection and after
local carrier retirement or closure. It describes the bound document, not the
current location of a retained window. A fresh carrier may select a different
allowlisted peer and updates the value; it never derives one from the allowlist.

The MessagePort handshake retains the browser-stamped `MessageEvent.origin`.
The keeper carries that origin with the preserved port, and the destination
checks it against its own allowlist before readiness or delivery. Fallback
constructors likewise return their authenticated `peerOrigin`; malformed or
unlisted origins fail with `handshake-rejected` before subscription. Origin
metadata is not a protocol message or diagnostic and needs no extra handshake.
