# `@libid/popup` test plan

These tests qualify popup lifecycle, connection, carriers, continuity, and
control independently of any protocol transported by the package.

Coverage status:

- **Unit** (`pnpm test`, vitest in Node over real `MessageChannel` ports with
  in-memory window and worker-scope fakes): every API, WINDOW, CONTROL,
  CONNECTION, PORT, KEEPER, and DIAGNOSTIC row except the clauses below,
  including `navigateAway`, loopback HTTP, wildcard allowlists, and the
  nontransferable-carrier replacement seam (not actual WebRTC).
- **Browser** (`pnpm test:e2e`, Playwright on Chromium, Firefox, WebKit,
  mobile Chrome, and mobile WebKit emulation over four cross-origin HTTPS
  documents): popup creation on both paths, opener authentication, connected
  navigation into and out of a COOP-isolated document over one preserved
  port, a cross-origin hop between participating documents that re-handshakes
  over the opener, close after the opener is severed, port expiry across a
  non-participating hop, a stalled hop that navigates again and keeps its port, loopback HTTP authentication and isolated replacement,
  and every fail-closed path.
- **Deferred**: every POPUP-RTC row; no WebRTC carrier exists yet.
- **Manual**: POPUP-BROWSER-001/002, the delayed-activation clause of
  POPUP-WINDOW-003 (Playwright runs no popup blocker), the suspension clause
  of POPUP-CONNECTION-006, and the suspension and process-loss clauses of
  POPUP-KEEPER-003.

## API and message delivery

| ID | Assertion |
|---|---|
| POPUP-API-001 | A caller-defined message union is accepted by `PopupConnection<M>` without entering package-owned source, and `send` and `on` reject the reserved `navigate`, `close-popup` and `document-departed` discriminators and any type routing would reject: empty or longer than 64 characters. |
| POPUP-API-002 | `on` registers one class per discriminator, rejects duplicates, calls its static `decode` exactly once, returns the same decoded object, and unsubscribes only that handler. |
| POPUP-API-003 | Unknown, unregistered, malformed, or decoder-rejected input closes the connection and reaches no caller handler. An exception thrown by a caller handler propagates untouched, closes nothing, and reaches no diagnostic. |
| POPUP-API-004 | Concurrent connections keep message registrations, native resources, controls, and delivery isolated by connection ID; a valid handshake for another connection ID, or any handshake from a window or origin other than the expected peer, is ignored rather than rejected. |
| POPUP-API-005 | The emitted `PopupWindow` declaration omits internal `bind`; package source invokes it only after exact native-anchor validation. |

## Popup window and control

| ID | Assertion |
|---|---|
| POPUP-WINDOW-001 | `PopupWindow.open` and `PopupWindow.fromAnchor` synchronously attempt one freshly named `about:blank` popup requested as a separate window (`popup` plus any caller size or position features; `noopener`/`noreferrer` rejected) and retains the returned `WindowProxy`; it creates no second browsing context. |
| POPUP-WINDOW-002 | `fromAnchor` suppresses the anchor's navigation only when scripted opening returns a handle. When it returns `null`, the same activation's real anchor retains its navigation under the popup's name, a `navigate` during the activation points it at the destination, closing the connection during the activation cancels its navigation, and only an exact initial source/origin/version/connection binding marks the wrapper opened. |
| POPUP-WINDOW-003 | `fromAnchor` suppresses the activation's navigation and throws `TypeError` before invoking `window.open` for an activation target that is not an anchor or carries `noopener` or `noreferrer`; such an anchor, delayed synthetic activation, a wrong source, and an opaque sandbox origin cannot bind the native-anchor path. |
| POPUP-WINDOW-004 | The scripted popup is a separate window (browser chrome bars hidden) and the popup native-anchor binding adopts is a tab; either presentation changes no connection, storage, recovery, or control rule; `closed` selects only whether a no-carrier direct operation can be attempted and never becomes a protocol result. |
| POPUP-WINDOW-006 | With the `Android WebView` client hints brand or an iOS `window.webkit.messageHandlers` bridge, `PopupWindow.supported` is false, `open` and `fromAnchor` invoke no `window.open` and suppress the anchor, and the connection fails at once with `popup-unsupported`, binding nothing later. Other brands, no signal, and WebKit without a bridge open as before. Real in-app browsers remain manual (probe runs in Rabby and OKX, iOS and Android). |
| POPUP-WINDOW-005 | Without explicit position features (including aliases), successful scripted opens request side-by-side positions, then bounded staggered positions when the row is full. Mixed requested widths, omitted sizes, blocked opens, and a nonzero screen origin retain valid placement hints. Explicit positions remain unchanged. Positioning does not inspect prior handles, move existing windows, or change native-anchor behavior. Desktop browser checks exercise concurrent opens and transport; actual placement under each OS/window manager remains manual. |
| POPUP-CONTROL-001 | While native-anchor binding is pending, `navigate` performs no browser operation on the popup; during the activation it points the anchor at its destination, and afterwards it changes nothing. Without an active carrier, `navigate` and `close` use the retained handle only while it is non-null and not closed and emit no control message. |
| POPUP-CONTROL-002 | With an active carrier, application-endpoint `navigate` sends one exact canonical `Navigate` even while its retained handle appears usable; popup-endpoint `navigate` sends no control. HTTPS and HTTP on exact `localhost` or `127.0.0.1` at any valid port are accepted. Either popup-side path invokes replacement only after carrier continuity is preserved or prepared; malformed, credentialed, noncanonical, relative, disallowed-HTTP, and unpreparable navigations fail before browser navigation. Real-engine tests confirm a COOP-severed retained handle reports `closed`. |
| POPUP-CONTROL-003 | `close` uses a non-null, non-closed retained handle directly regardless of carrier state and otherwise sends one `ClosePopup` over an active carrier, keeping a port that carried it open until the popup departs or the claim and reply deadlines pass, so a popup whose port the worker keeps still closes. It closes local resources, is idempotent, and is accepted only for a package-created script-closable popup. |
| POPUP-CONTROL-004 | Controls carry no version field because they travel only over a version-authenticated carrier. Navigation and close commands are application-to-popup, one-shot per receiving document, unacknowledged, connection-bound, and private; wrong-direction, duplicate, replayed, unknown, and post-terminal controls perform no browser operation. `Navigate` may continue the logical connection in its destination, while `ClosePopup` terminates it. |
| POPUP-CONTROL-005 | `navigateAway` never sends `Navigate`. The application endpoint navigates a non-null, non-closed retained handle directly, retires its carrier without `keep`, and accepts the next participating document's handshake; it rejects once the handle is unusable and performs no browser operation while native-anchor binding is pending. The popup endpoint releases its carrier and replaces itself without `keep`. Malformed destinations fail before any browser operation. |

## Carrier authentication and selection

| ID | Assertion |
|---|---|
| POPUP-CONNECTION-001 | A carrier becomes selectable only after it authenticates both browser endpoints; origin, source, connection ID, connection version, and direction mismatches release no caller value. |
| POPUP-CONNECTION-002 | The popup selects the path for each participating document; the application never runs an independent first-promise-wins race. A silent same-origin worker claims nothing and the document proceeds. MessagePort becomes selectable on the application only after the popup's exact port acknowledgement. An absent, severed, or timed-out opener commits the fallback carrier, while an authentication failure is terminal. Installing a new document's authenticated carrier atomically closes the obsolete carrier; a failed active carrier never initiates the fallback carrier by itself. |
| POPUP-CONNECTION-003 | One logical connection survives repeated participating-document replacements: `navigate` preserves a usable carrier when possible and otherwise replaces it transparently; callers never manage carrier identity, count, lifetime, or reconnection. Values the departing document receives after `Navigate` over a preserved port reach the destination in order, ahead of what is still queued in the port. If no carrier can continue or be established, the connection fails closed. |
| POPUP-CONNECTION-004 | `connect` invokes a supplied fallback constructor exactly once with the connection-lifetime signal and observes its promise without awaiting it; `accept` invokes its constructor once only after MessagePort becomes unavailable. The constructor returns only an authenticated `Carrier`; connection creates no substitute `MessageChannel` and queues no caller value outside that carrier. MessagePort selection retains the unused application fallback carrier. No-carrier navigation arms only a fresh document-local MessagePort operation; popup-side navigation from RTC uses its package-private lifecycle hooks to prepare the target and retain a pending replacement before navigating, then installs only its authenticated result. Connection closure aborts every pending operation. |
| POPUP-CONNECTION-005 | Without a fallback constructor, successful MessagePort use emits no fallback-carrier diagnostic; fallback-carrier selection records exactly one sanitized `fallback-unavailable` failure and closes. |
| POPUP-CONNECTION-006 | Carrier loss, endpoint loss, popup closure, background suspension, and continuity loss are never delivery, cancellation, success, or recovery. Resumed delivery preserves order. While the popup is non-participating after a connected navigation, every `send` and `navigate` succeeds locally and delivers nothing; after `navigateAway` the carrier is retired and `send` throws. `closed` settles exactly once with the terminal outcome and `ready` rejects with the same code when selection fails; the application's also rejects with `connection-closed` when it ends closed before any carrier, while a popup document's hop leaves it pending. Without a carrier, pending authenticated handshake, or pending fallback carrier, an unavailable bound handle fails on detection; any of the three prevents that failure. |
| POPUP-CONNECTION-007 | Both constructors accept an exact lowercase RFC 4122 UUIDv4 `connectionId` and reject uppercase, noncanonical, malformed, wrong-version, and wrong-variant strings before carrier, keeper, or signaling work. Caller integration generates a different `crypto.randomUUID()` value for every logical connection and never reuses the value of an ended connection. |
| POPUP-CONNECTION-008 | `PopupConnection.navigate()` directly between same-origin participating documents preserves a MessagePort or prepares a nontransferable carrier. Across origins, including across sites, it never gives a MessagePort to the source origin's worker: it releases that popup endpoint and the allowed destination establishes a fresh carrier through its opener or fallback constructor. A navigation outside that API loses the current carrier. A later participating document may establish the first RTC carrier from the still-unused initial fallback carrier without round metadata; after RTC is active, an unmanaged navigation terminates the logical connection without restarting round zero. |
| POPUP-CONNECTION-009 | `connect` and `accept` copy nonempty, duplicate-free sets of canonical origins: HTTPS, or HTTP on exactly `localhost` or `127.0.0.1` at any valid port. Scheme and effective port match exactly; lookalikes, alternate loopback spellings, and other HTTP hosts fail. Every initial, native-anchor, replacement, MessagePort, and RTC participant binds one exact authenticated member of the peer's set. Sequential popup participants may use different admitted origins without changing the logical connection ID or caller handlers. Either side's option may also be `'*'` or contain `*.` subdomain patterns, subject to the same URL and authentication rules, and still binds one exact peer. An empty set or duplicate, malformed, noncanonical, credentialed, or unapproved origin fails before selection or caller delivery. |
| POPUP-CONNECTION-010 | Caller messages sent over a carrier before a `Navigate` control are delivered to the popup's handlers before the popup acts on the control, for same-origin and cross-origin destinations alike. A transition that needs the application's reply is therefore application-driven (reply, then `navigate`) or the popup navigates only after receiving the reply; an application-side `navigateAway` immediately after a send does not wait for the port. |
| POPUP-CONNECTION-011 | With `isolationFallbackUrl`, an isolated document installs normally. A non-isolated document keeps its unstarted port through the worker before `ready` settles or any value is delivered, settles `closed` as closed, and replaces itself with the same-origin isolation fallback, which restores the port, becomes ready, and delivers every value the application sent meanwhile exactly once. The application observes one carrier. The isolation fallback resolves against the current document, follows POPUP-CONNECTION-009's URL policy, must be same-origin without a fragment of its own, and always carries the document's captured fragment, a snapshot independent of later URL clearing. |
| POPUP-CONNECTION-012 | A document that already is the isolation fallback, by origin, path, and query, and remains non-isolated fails with `isolation-unavailable`, never navigates again, and sends `document-departed` over any carrier it holds, so the application settles `closed` as closed. Invalid, disallowed-HTTP, or cross-origin isolation fallbacks reject synchronously. Close during the hop aborts without navigating; a refused keep or missing worker fails `ready`. Without the option, behavior is unchanged. |
| POPUP-CONNECTION-013 | `navigate` and `navigateAway` take a fragment-free URL and optional `URLSearchParams`, serialized at the call so later mutation is invisible and appended as the fragment; an inline fragment, even an empty `#`, is rejected on every public URL argument including `isolationFallbackUrl`. Application-initiated navigation carries the serialized destination in `Navigate`; popup-initiated navigation discloses nothing to the application. `PopupWindow.current(fragment)` adopts a fragment captured before the URL was cleared, and the isolation fallback carries that snapshot. `accept` takes it from the window; only a non-isolated endpoint with an isolation fallback keeps it, and only until that endpoint ends, whether it left or failed. |
| POPUP-CONNECTION-014 | With the opener severed and only the fallback constructor available, a non-isolated document requiring isolation replaces itself with the isolation fallback before invoking the constructor: no carrier is established, no signaling round is spent on it, and it never becomes ready or delivers. The isolated destination establishes the only carrier through its own constructor from the still-unused round, including one prepared by an earlier application-driven navigation. Preparation alone installs no replacement: sends into the retired predecessor are lost on both same-origin and cross-origin transitions, never queued or replayed; an ordered reply before navigation reaches the old document, and new messages after destination authentication deliver. Before initial carrier selection sends throw instead. Close before the hop navigates nothing; a failed reconnection rejects only the destination's `ready`; an isolation fallback document that stays non-isolated fails with `isolation-unavailable` without a carrier. |

## MessagePort and navigation continuity

| ID | Assertion |
|---|---|
| POPUP-PORT-001 | The popup initiates one private handshake; the application exact-checks source, membership of the browser-stamped origin in `allowedPopupOrigins`, connection ID, connection version, and direction before transferring exactly one `MessagePort` back to that exact observed origin. The popup validates the response and echoes the same handshake record over the ordered port. Only an exact final acknowledgement resolves the application operation and makes MessagePort selectable; missing, malformed, duplicate, or mismatched acknowledgement selects nothing. The application listener accepts sequential handshakes from different allowed popup origins over the connection lifetime, discarding only per-attempt state, and ignores any event lacking the discriminator and matching connection ID. |
| POPUP-PORT-002 | The selected port carries ordered, nonduplicated structured-clone values. Delivery performs no serialization or allocation before the registered message decoder. |
| POPUP-KEEPER-001 | `keep` acknowledges only after the worker owns one exact port and its backlog; navigation begins only after that acknowledgement, and `claim` atomically transfers and removes both. The destination delivers the backlog before the port's own queue. |
| POPUP-KEEPER-002 | A record the worker cannot decode, a mismatched version included, is left with its ports untouched; a keep or claim with the wrong port count or from another origin closes its ports silently; a duplicate keep fails and sends `document-departed` on both held ports before closing them, as does a port the page fails to hand over, while an expired port closes silently. A claim for another ID yields `null`. An expired or already-claimed entry is absent and yields `null`. The host-registered worker handles keep/claim only through `installPortKeeper` from `@libid/popup/worker`. |
| POPUP-KEEPER-003 | Chromium, Firefox, and WebKit real or qualified emulation preserve the port across immediate same-origin document replacement below the common five-second deadline when both documents resolve the same active Service Worker registration and scope. A different same-origin registration claims no port and safely re-handshakes. Cross-origin replacement never invokes `keep` and establishes a fresh carrier; a same-origin document replaced within the bound may find its port whether or not the intermediate document participated (`navigateAway` guarantees retirement); nothing survives the bound or an unbounded wait, and expiry, worker termination, suspension, and process loss fail without recovery. The bound runs from when the keeping document was last present: a source still present `RENAVIGATE_MS` after replacing itself replaces itself again at doubling intervals and keeps its port, and a stalled hop whose destination commits only after the bound since the keep restores it. |
| POPUP-KEEPER-005 | By default a keep uses the registration controlling the destination URL and a claim asks every registration on the origin, so with a stale nested registration sharing the root's script URL a hop restores its port whichever registration controls the claiming document. With `PopupWindow.current(fragment, { scope })`, keep and claim use only the registration with exactly that same-origin scope, never the one controlling the document. In both modes a registration absent when the hop begins is found once registered, one exposed without a worker or still installing is waited for up to the keeper reply deadline, nothing is substituted for a missing one, and a cross-origin scope rejects synchronously. |
| POPUP-KEEPER-004 | Continuity preserves an authenticated MessagePort unchanged. WebRTC values never enter `PortKeeper`; the only caller values it holds are those the port delivered to the source document that no handler received, carried in memory ahead of the port's own queue. It stores no caller value in a URL, request, cookie, IndexedDB, or other durable record. |

## WebRTC fallback carrier

Deferred until the WebRTC carrier is implemented; no row below is claimed.

| ID | Assertion |
|---|---|
| POPUP-RTC-001 | `connect` invokes the application fallback constructor exactly once and starts bounded one-use answerer round zero before the first popup navigation. It keeps that round armed across any number of MessagePort-selected documents until consumed, failed, abandoned, or connection closure; no later fallback-constructor invocation can restart round zero. The destination popup constructor creates the offerer only after fallback-carrier selection. Each RTC replacement creates fresh peers, offer, answer, and ICE state under the same logical connection ID and exactly incremented round. |
| POPUP-RTC-002 | Signaling exact-checks each endpoint's browser-stamped origin against its immutable admission set and binds one exact application and popup origin for the round, along with connection version, connection ID, unsigned 32-bit round, and role on every record. Connection ID is randomized correlation and grants no authority without the authenticated endpoint origin and role. At most one round per connection ID is live, and its records are bounded, one-use, transient, and contain no caller message. Delayed offers, answers, candidates, and cleanup from round N are rejected after round N+1 starts. |
| POPUP-RTC-003 | Both peers use trickle ICE with configured STUN and one ordered reliable data channel without requiring mDNS, local-network permission, ICE gathering completion, or TURN. Direct-path failure closes the carrier. |
| POPUP-RTC-004 | The codec round-trips its closed JSON/`Uint8Array` value domain. Invalid UTF-8, JSON, byte tags, frame order or length, sparse or unsupported values, oversize, and buffer overflow reach no connection decoder. |
| POPUP-RTC-005 | MessagePort selection leaves an unused application answerer round armed and creates no popup peer. Abort, signaling failure, ICE failure, unexpected data-channel loss, or connection closure deletes the current round and closes every reachable peer and channel without reconnecting or resending. Only a fresh participating popup document or controlled RTC navigation may select or prepare an RTC carrier. |
| POPUP-RTC-006 | An RTC carrier exposes both exact package-private lifecycle symbols and no public navigation API. Popup-side `prepareNavigation(target)` sends `PrepareNavigation`; the selected application carrier internally starts exactly current round plus one, reports only its pending authenticated carrier through the one registered `onReplacement` handler, and sends `NavigationReady(nextRound)` only after its subscription is armed. The popup carrier returns the target with its private fragment field, after which connection may navigate and later install only the authenticated replacement carrier. Before `PopupConnection.accept`, the destination's popup WebRTC factory copies and clears the field and returns the later constructor without signaling. MessagePort selection therefore leaves no package field and starts no popup RTC peer. No round reaches connection, and neither lifecycle hook nor private control reaches `PopupControl`, caller handlers, the generic carrier value stream, or a MessagePort carrier. |
| POPUP-RTC-007 | Missing where required, duplicate, misplaced, malformed, noncanonical, negative, fractional, out-of-range, stale, unexpected, skipped, repeated, or overflowing navigation rounds fail without signaling, caller delivery, or browser navigation. Neither round metadata nor the connection ID grants authority without the exact authenticated endpoint origin and role. |
| POPUP-RTC-008 | Preparing and consuming `__libid_popup=rtc1.<round>.<had-fragment>` round-trips targets with no fragment, an empty fragment, ordinary fields, duplicate fields, preserved field order, mixed percent-escape spelling, encoded separators, and trailing separators without changing one caller byte. A caller-owned raw `__libid_popup` component rejects before navigation; invalid destination metadata clears the fragment and rejects before carrier selection. |

## Browser qualification

Real-device gates; the Playwright projects are emulation only and do not
satisfy these rows.

| ID | Assertion |
|---|---|
| POPUP-BROWSER-001 | Chromium, Gecko, and WebKit qualification covers Android, iOS, Linux, macOS, and Windows, including foreground popup work while the application tab is hidden or suspended. |
| POPUP-BROWSER-002 | Real-device qualification covers popup blocking, native-anchor binding, browser promotion between popup and tab, background suspension, process eviction, and isolation severing the opener. Emulator-only results do not satisfy the corresponding real-device gate. |

## Diagnostics

| ID | Assertion |
|---|---|
| POPUP-DIAGNOSTIC-001 | Every emitted diagnostic contains only its stable package code, monotonic-derived timestamp, and any code-defined finite nonnegative duration; privacy-forbidden values and raw exceptions never reach the callback or console. |
| POPUP-DIAGNOSTIC-002 | A rejecting caller operation reports through rejection and the optional callback. An otherwise undeliverable asynchronous failure emits one sanitized `console.error` and optional callback event without network reporting, durable storage, retry, or caller result. Callback or console failure is inert. |
| POPUP-DIAGNOSTIC-003 | `fallback-unavailable` is absent when MessagePort succeeds and emitted exactly once only when the fallback carrier is selected without a constructor. An early supplied-constructor rejection remains observed and silent unless its path is selected. |

Authenticated-origin regression coverage extends POPUP-CONNECTION-009 and
POPUP-KEEPER-001: both endpoint origins before/after readiness and retirement;
origin preservation with queued delivery; destination allowlist rejection on
restoration; and missing, malformed, or unlisted fallback-carrier origins rejected before
subscription. Real browser coverage exercises restored origins through isolation.

### Departure coverage

`POPUP-CONNECTION-006` / `POPUP-CONTROL-004` additionally cover the exact,
popup-to-application `DocumentDeparted` notification: ordinary closure before
and after COOP, idempotent termination, inert failed reporting, wrong-direction
rejection, suppression during planned navigation, and the reports for a carrier
the popup will not admit, a rejected same-document `Navigate`, a malformed claim
answer, and closure before the worker takes the port. Unit tests preserve silent
carrier loss as unavailable, not closure. Browser checks cover `pagehide` delivery,
provider-page closure after scripted and native-anchor launches, provider COOP
without a fallback constructor, and preserved-carrier continuity despite a severed handle.
Unit checks cover no carrier/no fallback-carrier failure on detection, a pending
fallback carrier beyond five seconds, its later resolution/rejection, explicit closure during
recovery, pre-binding absence, pre-readiness failure, and polling cleanup.
Forced mobile termination and closure before native-anchor binding remain
best-effort limitations; emulation does not qualify physical mobile lifecycle.
