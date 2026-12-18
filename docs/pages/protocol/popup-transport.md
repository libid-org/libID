---
title: The popup transport
description: How the app and the ceremony popup keep one checked connection while the popup moves between pages, what it protects and what it assumes.
---

A ceremony runs in a popup, and the popup shows several pages in turn: the
ceremony's own pages, and the platform's sign-in page between them. The popup
transport keeps one connection between the app's page and whichever ceremony
page is showing. Only pages on each side's list of allowed sites can join it,
and only the app can navigate or close the popup through it. It checks which
pages are talking. It does not check the user, or anything the popup did
([§13](/specs/popup-transport/#13-security-considerations)).

```mermaid
flowchart TD
  App["App page<br/>one end for the whole ceremony"]
  Pre["1. Prefetch page<br/>(CCDP)"]
  Sign["2. Platform sign-in<br/>not connected"]
  Cb["3. Callback page<br/>(OAuth Bridge)"]
  Prov["4. Prover page<br/>(CCDP)"]
  Pre -->|app sends the popup away| Sign
  Sign -->|platform redirects| Cb
  Cb -->|page moves itself on| Prov
  App <-.->|channel 1| Pre
  App <-.->|channel 2| Cb
  App <-.->|"channel 3: proof request, proof"| Prov
```

Each dotted line is a browser channel that both ends check before it carries
anything. A channel moves to the next page only when both pages are on the
same site, as the callback and the Prover are when the OAuth Bridge and the
CCDP share one; otherwise the next page opens a fresh one. The specification
calls the connection the Logical Connection, a channel a Carrier, and each
end an Endpoint. Here a site is an origin: a scheme, a host and a port.

## What it does

1. **One connection, many pages.** The app's page keeps its end for the
   whole ceremony. Each ceremony page in the popup opens its own end. A fresh
   random connection ID ties them together; it only matches the ends and
   grants nothing
   ([§5](/specs/popup-transport/#5-connection-identity)). A ceremony uses
   its ceremony ID
   ([CCDP origin policy](/specs/ccdp/#origin-policy)).
2. **Each side checks the other's site first.** Each end has a fixed list of
   sites it accepts. A channel carries nothing until each side has checked
   the other's site against its list, and it then stays bound to that exact
   site ([§6](/specs/popup-transport/#6-origin-allowlists-and-binding)).
   Through the opener, the app accepts only the window it opened, and the
   popup page only the app that opened it. In a ceremony, the app's list
   holds only the OAuth Bridge site of its redirect and the CCDP site, one
   entry when they are the same
   ([CCDP origin policy](/specs/ccdp/#origin-policy)).
3. **Messages arrive in order, at most once, with no receipt.** A lost
   channel can drop a message without notice, so the ceremony decides each
   outcome only from messages it receives. A message of a type the receiver
   did not expect ends the connection
   ([§7](/specs/popup-transport/#7-message-model),
   [§8](/specs/popup-transport/#8-delivery-guarantees)).
4. **Only the app navigates or closes the popup through the connection.** A
   popup page obeys the first such command and ignores any repeat. To send
   the popup to the platform's sign-in, the app moves the window directly:
   the address goes over no channel, and the current channel closes
   ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control)).
5. **Nothing is carried across a gap.** Messages sent while no ceremony page
   is connected are lost or refused, never queued or replayed
   ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control),
   [§10](/specs/popup-transport/#10-continuity)).
6. **A failure ends the connection and does nothing else.** It sends no
   command, closes no popup and never falls back to a weaker channel. Error
   logs hold no site, address, connection ID or message, and the transport
   never sends them off the device
   ([§11](/specs/popup-transport/#11-failure-semantics)). Where an in-app
   browser announces itself and a popup would open out of the app's reach,
   the transport opens none and tells the app first, so it can offer another
   way ([§9](/specs/popup-transport/#9-lifecycle-navigation-and-control)).

## What it protects

These hold against a hostile page on a site not on the lists that can reach
either window, against the platform's page shown in the popup, and against
anyone who learned the connection ID
([§4](/specs/popup-transport/#4-security-properties)). They assume the
transport code and the browser run unmodified and that every listed site is
trusted: a compromised OAuth Bridge or CCDP site is a full participant.

- **Only listed sites join**, and only after both sides are checked
  (SP-POPUP-01).
- **One popup page at a time.** Through the opener, the connection is bound
  to the exact window the app opened, and a page that was not checked cannot
  take it over (SP-POPUP-02).
- **Messages travel only over a checked channel**, never through a cookie,
  storage, an address or a request. When a channel moves to the next page on
  the same site, it carries only the messages that arrived but were not yet
  handled (SP-POPUP-03).
- **Only the app steers the popup through the connection.** No message,
  address or stored value can order it. A ceremony page still moves or
  closes its own window, as the callback page does above
  (SP-POPUP-04).
- **A loss is never mistaken for a result.** A lost channel, page or popup
  never looks like success, refusal or cancellation (SP-POPUP-05).
- **The connection ID is not a key.** Knowing it grants nothing, though
  hostile traffic can still delay a connection (SP-POPUP-06). The exception:
  while a channel moves to the next page, a page on the same site that knows
  the ID can take it; such a page is already trusted as much as the ceremony
  page itself ([§13](/specs/popup-transport/#13-security-considerations)).

The lists are the deployment's to set. Listing a site that serves someone
else's pages, a wildcard others can register under, or every site makes
those pages participants, and the ceremony must then grant them nothing
([§13](/specs/popup-transport/#13-security-considerations)).

## What it assumes

- **The browser stamps each window message with its true sender**, and page
  script cannot forge it.
- **When a page cuts the popup off from the app, the app's window handle
  reads closed.**
- **A site's background worker serves only that site.**
- **Values copied between pages arrive unchanged.**
- **A popup is a separate window or tab that script may close.**
- **Any fallback channel checks both sides itself**, and the service behind
  it does not swap them.
- **The deployment controls every host under each wildcard it lists.**

These are ASM-POPUP-01 to ASM-POPUP-07
([§3](/specs/popup-transport/#3-assumptions)).
[How libID protects a binding](/docs/protocol/protections/) says what each
party could do if one of them fails.

## Further reading

- [Popup transport](/specs/popup-transport/): the full rules, with the
  conformance vectors.
- [CCDP](/specs/ccdp/): the ceremony protocol carried over this connection.
- [The ceremony](/docs/protocol/ceremony/): where the popup sits in a
  binding.
