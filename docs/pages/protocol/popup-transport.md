---
title: The popup transport
description: How the app and the ceremony popup keep one authenticated connection while the popup moves between pages, what it protects and what it assumes.
---

The popup transport is the connection between the app's page and the popup a
ceremony runs in. The popup shows several pages in turn: ceremony pages, and
the platform's sign-in page between them. The transport keeps one logical
connection across them, lets only pages on each side's allowlist join it, and
lets only the app navigate or close the popup through it. It authenticates
which pages are talking. It does not authenticate the user or anything the
popup did
([§13](/specs/popup-transport/#13-security-considerations)).

```mermaid
sequenceDiagram
  participant App as App page (Application Endpoint)
  participant Prefetch as CCDP prefetch page
  participant Platform as Platform sign-in page
  participant Callback as OAuth Bridge callback page
  participant Prover as CCDP Prover page
  App->>Prefetch: Open the popup and navigate
  Prefetch-->>App: Authenticate both origins, then Carrier 1
  App->>Platform: Navigate away by window handle#59; Carrier 1 retired
  Note over App,Platform: Not a participant: no Carrier, nothing delivered
  Platform->>Callback: Redirect with the sign-in response
  Callback-->>App: Authenticate both origins, then Carrier 2
  Callback->>Prover: Popup-side navigation, no Control
  Prover-->>App: Carrier 3, or Carrier 2 kept on a shared origin
  App->>Prover: Proof request
  Prover-->>App: Proof
  Prover->>Prover: Close the popup
```

Every arrow between the app and a popup page belongs to one Logical
Connection with one Connection ID. Each ceremony page in the popup runs its
own Popup Endpoint. A Carrier passes from one page to the next only when both
are on the same origin, as the callback and the Prover are when the OAuth
Bridge and the CCDP share one; otherwise each page authenticates a fresh one.

## What it does

1. **One logical connection, many pages.** The app's page holds the
   Application Endpoint for the whole connection. Each ceremony page in the
   popup builds its own Popup Endpoint. A Connection ID, a fresh random UUID
   for every connection, ties them together; it correlates them and grants
   nothing
   ([§5](/specs/popup-transport/#5-connection-identity)). The ceremony uses
   its ceremony ID as the Connection ID
   ([CCDP origin policy](/specs/ccdp/#origin-policy)).
2. **A Carrier for each page.** The connection runs over a native browser
   channel, the Carrier. Each Popup Endpoint picks one, in this order:
   - a Carrier preserved from the previous page;
   - a channel set up through the window that opened the popup;
   - a fallback the deployment configures, which needs no opener.

   A failed authentication ends the connection and never drops to a weaker
   path. The app installs the Carrier the popup authenticated, replacing any
   earlier one
   ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control)).
3. **Both sides check origins before anything flows.** Each endpoint holds
   an Origin Allowlist of exact HTTPS origins, `*.suffix` patterns or `'*'`.
   HTTP is allowed only on `localhost` and `127.0.0.1`. A Carrier becomes
   usable only after each side has checked the other's origin against its
   list. Each side then holds that exact origin for the Carrier's life
   ([§6](/specs/popup-transport/#6-origin-allowlists-and-binding)). Through
   the opener, the app accepts only the window it opened, and the popup only
   its opener. In a ceremony, the app's list holds only the OAuth Bridge
   origin of its redirect and the CCDP origin, one entry when they are the
   same ([CCDP origin policy](/specs/ccdp/#origin-policy)).
4. **Messages arrive in order, at most once, with no receipt.** A message is
   a plain record routed by its `type`. Each side registers one decoder and
   one handler per type. A value of an unregistered type, or one its decoder
   refuses, fails the connection
   ([§7](/specs/popup-transport/#7-message-model)). Over one Carrier,
   messages arrive in send order and at most once. Sending is not an
   acknowledgement: a lost Carrier can drop a message without notice. The
   protocol above therefore decides outcomes only from messages it receives
   ([§8](/specs/popup-transport/#8-delivery-guarantees)).
5. **Controls navigate and close the popup.** The transport reserves three
   message types:
   - `navigate` and `close-popup` travel only from the app to the popup;
   - `document-departed` travels only from the popup to the app.

   A popup page acts on the first Control the app sends it, and a repeat does
   nothing. A navigation target is an absolute URL without credentials,
   HTTPS except on `localhost` and `127.0.0.1`. To send the popup to a page
   outside the ceremony, such as the platform's sign-in, the app navigates it
   through its window handle. That destination goes over no Carrier, and the
   current Carrier is retired. The app closes the popup through its window
   handle while that works, and otherwise sends `close-popup`
   ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control)).
6. **Continuity across a page change.** Between two ceremony pages on the
   same origin, the transport can hand the same Carrier to the next page
   through a same-origin worker, within a bound the implementation
   publishes. Nothing is authenticated again and messages stay in order.
   Across origins nothing is preserved: the old Carrier retires, and the next
   page authenticates a fresh one under the same Connection ID. Messages
   sent in between are lost, not queued. A page that needs cross-origin
   isolation is first replaced by an isolated page on its own origin, before
   it delivers anything ([§10](/specs/popup-transport/#10-continuity)).
7. **Failure is explicit.** Every endpoint ends once, as closed or as failed
   with a stable code. A failure releases resources and does nothing else:
   it sends no Control, closes no popup and picks no weaker Carrier.
   Diagnostics hold no origin, URL, Connection ID or message content, and
   the transport never sends them off the device
   ([§11](/specs/popup-transport/#11-failure-semantics)). Some in-app
   browsers say so through their engine; there, a popup would open where
   the app cannot reach it. The transport opens no window there and tells
   the app before the user acts, so it can offer another path
   ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control)).

## What it protects

These hold against a hostile page outside the allowlist that holds a
reference to either window, against a platform page shown in the popup, and
against anyone who learned the Connection ID
([§4](/specs/popup-transport/#4-security-properties)). They assume the
transport code and the browser run unmodified and that every admitted origin
is trusted: a compromised OAuth Bridge or CCDP origin is a full peer.

- **Only allowlisted pages join.** A page becomes an endpoint only from an
  origin on the other side's allowlist, and only after both origins are
  authenticated (SP-POPUP-01).
- **One popup page at a time.** A connection has at most one current Popup
  Endpoint. Through the opener, it is bound to the exact window the app
  opened. A page that has not authenticated cannot take over or steer that
  binding (SP-POPUP-02).
- **Messages travel only over the authenticated Carrier.** No cookie,
  storage, URL or request carries one. A same-origin handoff carries,
  within its bound, only the messages the Carrier delivered that no handler
  received (SP-POPUP-03).
- **Only the app steers the popup through the connection.** Only the
  Application Endpoint sends Controls that navigate or close the popup. No
  message, URL or stored value authorizes a Control. A ceremony page in the
  popup still navigates or closes its own window, as the callback and the
  Prover do in the diagram (SP-POPUP-04).
- **A loss is never read as an outcome.** A lost Carrier, page, popup or
  continuity never looks like delivery, success, denial, cancellation or
  recovery to the protocol above (SP-POPUP-05).
- **The Connection ID is not a key.** Knowing it grants no binding, delivery
  or control. It does not stop hostile traffic from delaying a connection,
  or a sign-in page that never returns from stalling it (SP-POPUP-06).
  The exception is continuity: a page on the same origin as a ceremony page
  that knows the ID can claim the handed-over Carrier within its bound. Such
  a page is already inside that ceremony page's trust boundary
  ([§13](/specs/popup-transport/#13-security-considerations)).

The transport admits every page its allowlists name. Listing an origin that
serves someone else's pages, a `*.suffix` others can register, or `'*'`
makes them peers; the protocol above must then grant such a peer nothing
([§13](/specs/popup-transport/#13-security-considerations)).

## What it assumes

The assumptions are ASM-POPUP-01 to ASM-POPUP-07
([§3](/specs/popup-transport/#3-assumptions)).

- **The browser stamps each window message with its true origin and source
  window**, and page script cannot forge either (ASM-POPUP-01).
- **An opener-severing page change shows as closed.** When a page's opener
  policy cuts the popup off from the app, the app's window handle reports
  closed (ASM-POPUP-02).
- **A Service Worker serves only its own origin**, and a page can reach the
  worker whose scope matches it (ASM-POPUP-03).
- **Structured clone copies plain values unchanged** between pages
  (ASM-POPUP-04).
- **A popup opened by script, or by the activated link, is a separate window
  or tab that script may close** (ASM-POPUP-05).
- **A configured fallback authenticates both origins, roles and the
  Connection ID**, and any signaling service it relies on does not swap
  peers (ASM-POPUP-06).
- **The deployment controls every host under each `*.suffix` it lists**
  (ASM-POPUP-07).

[How libID protects a binding](/docs/protocol/protections/) says what each
party could do if one of these fails.

## Further reading

- [Popup transport](/specs/popup-transport/): the full rules, with the
  conformance vectors.
- [CCDP](/specs/ccdp/): the ceremony protocol carried over this connection.
- [The ceremony](/docs/protocol/ceremony/): where the popup sits in a
  binding.
