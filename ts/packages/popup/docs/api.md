# Popup API guide

Application integration for [`@libid/popup`](../README.md).

## Open the popup

The application creates a lifecycle object during an anchor's activation,
connects it, and navigates before the handler returns:

```ts
anchor.addEventListener('click', (event) => {
  const popupWindow = PopupWindow.fromAnchor(event, 'width=480,height=720')
  const connection = PopupConnection.connect<Messages>(popupWindow, {
    connectionId,
    allowedPopupOrigins,
    fallback,
    onDiagnostic,
  })
  void connection.navigate(url, new URLSearchParams({ c: connectionId }))
})
```

Navigation takes a fragment-free URL and, separately, the fragment fields as
`URLSearchParams`. The package serializes them at the call and treats them as
opaque protocol data: no field is reserved, parsed, or tied to the connection
ID. A URL that spells its own fragment, even an empty `#`, is rejected.

`PopupWindow.fromAnchor(event, features?)` names the popup itself and attempts
`window.open('about:blank', name, 'popup,…')` first. When that returns a handle,
it suppresses the anchor's native navigation. When the browser blocks it, the
anchor's own navigation creates the popup under the same name, and a `navigate`
during the activation points the anchor at its destination. The anchor needs
no `target`; keep a placeholder `href` so it stays focusable and opens from the
keyboard. Unless the activation's target is an anchor without `noopener` or
`noreferrer`, in any letter case, and `features` requests neither, it
suppresses that navigation and throws
`TypeError`. `PopupWindow.open(features?, event?)`
opens a named popup the same way for an activation without an anchor, with no
fallback; `event`, the activation's, tells a modified one (Ctrl, Cmd, Shift,
Alt or the middle button) where `window.event` can't, in a listener in a
shadow tree. Both return a wrapper even when the browser returns no handle.
`PopupWindow.embedded` is true in a browser built into another app (an Android
WebView, a React Native WebView, or an iOS app's WebKit view, without service
workers and with the app's message handlers), so an application can offer another
path before the next activation; there both create no window, and their
connection fails `popup-unsupported`. A
window that fails (`popup-unsupported`) fails only its own connection: nothing is
kept, and the next creation tries again. `connect`'s `keepsOpener: true` declares that
the first destination keeps its opener (no isolating COOP), so that, before
anything loaded, a window lost within 2 s of its creation with the page neither
hidden nor unfocused or a blank window nobody sees 2 s after its creation
(neither where a modifier key or button asked for the window), or the page
visible again with the
window still open, counts as such a failure (see
[connection.md](connection.md)). The popup is always requested as a separate
window; `features` may add size or position (`width=480,height=720`) and must
not contain `noopener` or `noreferrer`. Without a caller position (`left`, `top`,
`screenX`, or `screenY`), successful launches from that application document are
placed side by side with a small gap, then staggered when the row is full. This
uses native opening coordinates, preserves the requested size, and leaves
already-open windows alone. It does not track or reclaim closed positions:
isolation can make a live popup's retained handle appear closed. Positioning is
best-effort; browser or window-manager policy may override it.

A popup adopted by native-anchor binding and mobile browsers present a tab
instead, which changes no rule. When no handle is returned, the connection
binds the popup created by the same action's real anchor. See [popup
creation and native-anchor
binding](connection.md#popup-creation-and-native-anchor-binding).

```ts
declare class PopupWindow {
  readonly opened: boolean
  readonly fragment: string

  static fromAnchor(event: MouseEvent, features?: string): PopupWindow
  static open(features?: string, event?: Event): PopupWindow
  static current(fragment?: string, options?: { scope?: string }): PopupWindow
  static readonly embedded: boolean
}
```

`PopupWindow` exposes no direct navigation or closure; both go through
`PopupConnection` so continuity and control rules always apply.
`PopupWindow.current()` wraps the current popup document, its opener, and the
origin's Service Worker registrations. It adopts the existing popup and cannot
create another one.

## Connect from the popup

Each participating popup document accepts its side of the same logical
connection:

```ts
const popupWindow = PopupWindow.current()
const connection = PopupConnection.accept<Messages>(popupWindow, {
  connectionId,
  allowedApplicationOrigins, // readonly string[] | '*'
  fallback,
  onDiagnostic,
})
connection.on(Start, start => { /* ... */ })
await connection.ready
```

`accept` and `currentWindow` are the same functions as named exports. A popup
document that imports only them leaves the application side out of its bundle.

`accept` returns synchronously and selects its carrier afterwards, so
handlers registered before the caller yields precede every delivery; `ready`
settles once a carrier is selected and rejects with a `PopupError` if the
endpoint failed first.

Both `allowedApplicationOrigins` and `allowedPopupOrigins` accept lists of
canonical HTTPS origins, `*`, and `*.lib.id`-style patterns. Subdomain patterns
match HTTPS on the default port, include nested subdomains, and exclude the
apex. Either option can also be the literal `'*'`. Canonical HTTP on exactly
`localhost` and `127.0.0.1` is admitted at any valid port; other HTTP hosts are
rejected. Empty lists, duplicate entries and malformed patterns are rejected.
Admission always binds the exact authenticated peer. Navigation and isolation
fallback destinations remain concrete URLs. See the
[origin policy](connection.md).

The caller supplies a fresh `crypto.randomUUID()` value for each logical
connection; the exact accepted grammar and non-reuse rule are defined by the
[connection ID contract](connection.md#connection-id).

`PopupConnection` retains a usable carrier for as long as possible and may
preserve, transfer, or replace it transparently across document changes. If no
carrier can continue or be established, the logical connection fails closed.
Same-origin replacement may preserve a `MessagePort` through the continuity
worker. Cross-origin replacement, including navigation to another site, never
transfers a port between Service Workers: the next participating document
authenticates a fresh carrier through its opener or the configured fallback
constructor.
A cross-origin destination whose isolation policy severs its opener therefore
requires a fallback constructor; without one, the connection fails closed.
This is best-effort logical continuity, not guaranteed delivery across a
carrier change: sends into a retired carrier can succeed locally and be lost.

```ts
interface PopupConnection<Out extends Message, In extends Message = Out> {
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
```

`Out` is what this endpoint sends and `In` what it receives; a single union
serves both when the protocol is symmetric. `closed` settles exactly once,
with the stable code when the connection failed closed, so a protocol can wait
on it instead of polling `send`. Every rejection or throw the package raises
for a transport failure is a `PopupError` whose `code` is one of the same
codes; invalid caller input throws `TypeError`.

Before carrier selection, `navigate` uses the retained popup handle when
available. Once a carrier is active, the application endpoint sends navigation
control over it; popup-endpoint navigation acts locally. `navigateAway` is for
non-participating destinations such as an identity platform's consent page:
the application endpoint navigates its retained handle directly and retires
the current carrier without preserving it, staying ready for the next
participating document; the popup endpoint replaces its own document without
keeping its port. The destination of `navigateAway` never crosses a carrier:
it stays private to the endpoint that performs it, which is why no control
exists for it and why an isolated popup, whose application has lost direct
control, must initiate its own departure. `close` uses an
available retained handle and otherwise uses popup control. It releases the
connection even if the browser refuses to close the window. A popup document that
sends its last message and closes without ending its connection, so a refused close
leaves it usable, calls `closeWindow()` instead of `window.close()`: it first lets the
message leave the popup's process, which can end with the window.

On the application endpoint, `canNavigateAway` samples whether direct window
control is available. A port can still carry `navigate` after isolation makes
this false. The value is unknown before native anchor binding, on the popup
endpoint and with older implementations. A positive snapshot can change.
Handle a later rejection of `navigateAway` as usual.

A popup that replaces itself across origins cannot keep its port, and the
application cannot tell that it left. When your protocol announces that departure,
call `expectDocument` on the application endpoint. It retires the old carrier, so
closing the window before the next document connects ends the connection with
`popup-unavailable`. Without the call, that closure goes unnoticed. The call keeps a
fallback carrier that prepares its own replacement. Popup endpoints and older
implementations lack the method.

## Observing closure

`connection.closed` also settles with `{ outcome: 'closed' }` when the connected
popup reports an unexpected document departure, including ordinary user closure,
Back or reload. The notification uses the authenticated carrier and works after
COOP severs the opener. Expected package navigation and isolation fallback do
not end the application's connection.

This is best-effort `pagehide` reporting, not a guaranteed window-close event.
Mobile termination may skip it, and provider pages run no package code. During
periods without a carrier, the application polls its retained handle every 250 ms.
If that handle becomes unavailable while neither an authenticated handshake nor
a fallback carrier is pending, the connection fails with `popup-unavailable` on
detection, or after a 3 s grace while the first navigation from `about:blank` has
not committed, or with `popup-unsupported` where a connection with `keepsOpener`
first lost it within 2 s of the window's creation, before anything loaded,
the application page never hidden nor unfocused by the failure, and no modifier
key or button asked for the window.
The error covers both window closure and provider COOP severance; it cannot
identify which happened. `PopupError.code` identifies the failure; the host owns
user-facing wording.

A selected carrier survives handle severance. A pending fallback carrier keeps recovery
open without a connection timeout until it resolves, rejects, or the caller
closes. Native-anchor launches gain the same detection after authentication binds
the handle; closure before that binding remains unobservable. Browser suspension
may delay polling. No heartbeat currently treats silence as closure. Neither
`closed` nor `failed` implies OAuth denial.

## Connection failures inside the popup

`closed` describes this endpoint's lifecycle, not the physical window or a user
intent. On Application, `{ outcome: 'failed', code: 'popup-unavailable' }` means
its retained handle became unavailable without a carrier or pending fallback carrier
(`popup-unsupported` where that counts as a browser that cannot keep the window);
it cannot distinguish user closure from COOP severance. A popup-originated
`DocumentDeparted` instead produces `{ outcome: 'closed' }` and can also mean
Back or reload. Planned Prover isolation preserves the carrier. Inside a popup
document, `navigate` and `navigateAway` throw `popup-unavailable` once that
document has accepted a control or started leaving.

An Application failure does not stop an external provider page or notify a
severed popup. When the user returns to a participating popup document, that
document must handle its own `ready` rejection and show the failure locally:

```ts
try {
  await connection.ready
} catch (error) {
  status.textContent = error instanceof PopupError
    ? `Could not connect (${error.code}).`
    : 'Could not connect.'
}
```

Without an opener or fallback constructor, `ready` rejects with `fallback-unavailable`.
An opener that exists but does not answer gets the existing 30-second handshake
wait before fallback-carrier selection. An available fallback carrier is awaited; a rejection
reports `fallback-failed`. Authentication failures report `handshake-rejected`.
These are connection/setup failures, not OAuth denial or proof of user closure.
The package provides programmatic errors; the host translates their codes into
UI text. Preserve `end.code` if observing `closed` too, so a generic closure handler cannot replace
the actual readiness error. No message from Application is needed to display it.

## Transitions that carry a reply

Delivery on one carrier is ordered, and a `navigate` control is delivered in
that same order. So a transition that must not lose the application's reply
is driven by the side that has finished talking:

```ts
// application
connection.on(OAuthReturn, (result) => {
  connection.send(new Decision(result))       // ordered before the control
  void connection.navigate(walletUrl)         // the popup acts on this after Decision
})
```

The popup's handler runs on `Decision` before the popup leaves, whether the
destination is same-origin or cross-origin. When the popup must choose the
destination itself, it navigates only after it has received the reply. Do not
`send` and then `navigateAway` from the application: direct navigation does
not wait for the port, and the reply may be lost. Likewise, anything the
application sends after its `navigate` control cannot reach the departing
document; send what the destination needs once it announces itself.

## Define and exchange messages

Each caller-owned message class supplies its discriminator and decoder:

```ts
interface Message {
  readonly type: string
}

interface MessageType<M extends Message> {
  readonly type: M['type']
  decode(value: unknown): M
}

class PopupReady implements Message {
  static readonly type = 'popup-ready'
  readonly type = PopupReady.type

  constructor(readonly version: number) {}

  static decode(value: unknown): PopupReady {
    assertPopupReady(value)
    return value
  }
}

type Messages = PopupReady

connection.on(PopupReady, ready => {
  // ready is PopupReady
})

connection.send(new PopupReady(1))
```

Higher-level popup logic combines these classes into its own union and supplies
that union to `PopupConnection`. Lifecycle controls remain internal and never
reach caller handlers. Register handlers before yielding to the event loop
after `connect` or `accept` returns: inbound values dispatch as later tasks,
and a value with no registered handler closes the connection. An exception a
handler throws is the caller's own and propagates untouched; it neither
closes the connection nor reaches diagnostics. `send` throws synchronously
without an active carrier or after closure; nothing is queued.

## Diagnostics

Both connection constructors accept an optional local diagnostic sink:

```ts
interface PopupDiagnostic {
  readonly code: string
  readonly timestamp: number
  readonly durationMs?: number
}
```

`code` is one of the stable identifiers catalogued in
[metrics and diagnostics](../METRICS.md); the set grows with new carriers.

## Isolation

A participating document that needs cross-origin isolation passes
`isolationFallbackUrl`. Its presence requires isolation and names a
same-origin isolation fallback, resolved against the current document and carrying the
document's captured fragment unchanged; the value itself must not spell a
fragment.

`PopupWindow.current(fragment?)` takes the fragment as the host captured it,
so a bootstrap may read `location.hash`, clear the URL, and only then import
the package; it defaults to the current `location.hash`. On a same-origin
continuity hop the package attaches a per-hop continuity capability envelope to
the replacement URL's fragment and strips it inside `PopupWindow.current()`,
exposing only the caller's exact opaque fragment on `popupWindow.fragment`
(without its leading `#`). The package keeps a snapshot, so later clearing or
mutation changes nothing, and never puts the caller fragment or capability in
durable storage or a diagnostic (and never puts the caller fragment in the
worker). `accept` takes both the snapshot and any continuity capability from
the window (clearing `popupWindow.fragment` synchronously, so callers must read
`popupWindow.fragment` before calling `accept`) and drops them when that
endpoint ends; an isolated document, or one accepted without
`isolationFallbackUrl`, keeps no fragment snapshot.

```ts
PopupConnection.accept(popupWindow, {
  connectionId,
  allowedApplicationOrigins,
  isolationFallbackUrl: '/prover/fallback',
})
```

The host serves `/prover` with `Document-Isolation-Policy: isolate-and-require-corp`,
`Cross-Origin-Opener-Policy: unsafe-none`, and no COEP, and `/prover/fallback`
with `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`. Both pass the option. Where the
engine honours DIP, `/prover` is isolated and keeps its opener, so nothing
else happens. Where it does not, `/prover` establishes its carrier, keeps the
still-unstarted port through the worker so every value already sent travels
with it, and replaces itself with the isolation fallback, whose COOP isolates it and
which restores the port and becomes ready. The departing endpoint never
becomes ready and delivers nothing. An isolation fallback that is itself not isolated
fails with `isolation-unavailable` instead of looping, and reports its departure
over the carrier it holds, so the application's side closes rather than waits. The package assigns no
meaning to the paths; the application observes one connection throughout.

When the opener was already severed, only the fallback constructor remains,
and that carrier could not cross the replacement, so the non-isolated document
does not construct it: it replaces itself first, and the isolation fallback, now isolated,
establishes the only carrier through its own constructor from the same
still-unused signaling round. No connection is spent on the intermediate
document. Before initial selection application sends throw; if it retains a
retired predecessor, sends may succeed locally and be lost until the new
carrier authenticates. The transport neither queues nor replays those values.

## Continuity worker

Connected same-origin navigation between participating popup documents
preserves the MessagePort through a Service Worker on that origin. The host,
the deployment serving the popup documents, registers that worker and calls
the handler from the `@libid/popup/worker` subpath in its worker script; the
package registers nothing and the main entry exports no worker-global types:

```ts
// popup-origin worker script
import { installPortKeeper } from '@libid/popup/worker'

installPortKeeper()
```

`accept` claims a preserved port as its first step, so the host calls it
before any other network work. By default a departing document keeps the port
into the registration that will control its destination and a document claims
from every registration on the origin, so a root registration next to a
nested one for a sub-application needs no configuration as long as both run
the keeper. A host that wants one registration and no other, say because an
unrelated worker shares the origin, names it:

```ts
PopupWindow.current(captured, { scope: '/' })
```

Then keep and claim use exactly that same-origin scope and never another. In
both modes the registration may still be installing, or not exist yet, when
the hop begins; the hop waits up to the keeper reply deadline for it to
activate. See [continuity across navigations](message-port.md#continuity-across-navigations).

## Fallback carrier

The optional fallback constructor builds a carrier and is supplied independently in every
participating document:

```ts
type CarrierConstructor = (signal: AbortSignal) => Promise<Carrier>

interface Carrier {
  readonly peerOrigin: string
  send(value: Message): void
  on(handler: (value: unknown) => void): () => void
  close(): void
}
```

Omitting it starts no fallback-carrier work. If opener-based connection fails, the
connection terminates with the stable `fallback-unavailable` diagnostic. The
[WebRTC carrier](webrtc.md) is specified but not implemented yet; what
follows describes its intended shape. The WebRTC application constructor closes over its own signaling and ICE
configuration. Its popup-side factory eagerly consumes package-owned navigation
metadata and returns the later constructor without starting RTC. Callers do not
manage carrier selection, replacement, or lifetime.

## Authenticated peer origin

After `ready`, `connection.peerOrigin` identifies the authenticated peer; it is
`null` without a selected carrier. [Origin binding](connection.md#authenticated-peer-origin)
describes preservation and fallback carriers. Application, popup documents, and worker
use the same connection protocol version.
