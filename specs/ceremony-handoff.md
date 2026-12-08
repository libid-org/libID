---
title: Ceremony handoff
description: libID specification for running a ceremony requested in an embedded browser in the system browser, and returning its result through application-provided storage.
---

# Ceremony handoff

An [Embedded Browser](popup-transport.md#2-terminology), such as a wallet's
in-app browser, cannot host the ceremony popup
([REQ-POPUP-LIFE-07](popup-transport.md#9-lifecycle-navigation-and-control)),
and on some platforms cannot isolate the Prover either. A handoff moves the
whole ceremony to the person's system browser and returns its result to the
document that requested it. [CCDP](ccdp.md) runs unchanged inside the system
browser; this document defines what crosses between the two browsers and what
the person sees in each.

The application opts in once, when it creates its client, by supplying a
Handoff Store, a ledger, and a description of its operations. Ceremony
creation in a known Embedded Browser then hands off, and a document opened
from a Handoff Link runs the ceremony; the client draws both sides, itself
or through a renderer the application supplies. A browser is known as one
by its engine before any window
([REQ-POPUP-LIFE-08](popup-transport.md#9-lifecycle-navigation-and-control)),
where creation hands off from the start, or by outcomes: the first run there
tries the popup, which fails and records it, and goes on as a handoff on the
same page; later creations hand off from the start.

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT",
"SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and
"OPTIONAL" in this document are to be interpreted as described in
BCP 14 [RFC2119] [RFC8174] when, and only when, they appear in all
capitals, as shown here.

## Terminology

Requesting Document: The application document, in an Embedded Browser, that
   requests the ceremony and later receives its result.

Handoff Document: The application document, opened in another browser from
   the Handoff Link, that runs the ceremony as CCDP's Application.

Handoff Store: Key-value storage the application supplies to both documents.
   It sees only store keys and ciphertext.

Handoff ID: The lowercase canonical UUID formed from the first 16 bytes of
   the SHA-256 of the public Reply Key (uncompressed), with the version 4 and
   variant bits set, so the link commits to the Reply Key.

Handoff Secret: 32 bytes from a cryptographically secure random source, fresh
   per handoff, used as the Request's AES-256-GCM key.

Reply Key: A P-256 key pair the Requesting Document generates per handoff.

Handoff Link: The Handoff Document's absolute HTTPS URL (HTTP only on the
   exact `localhost` and `127.0.0.1` hosts, as
   [Popup transport](popup-transport.md#6-origin-allowlists-and-binding)
   admits) with the fragment
   `handoff=<Handoff ID>&secret=<base64url Handoff Secret>` and no other
   fragment field. The application chooses the page; by default it is the
   Requesting Document's own URL without its fragment.

Description: Text the application derives from the Request's operation domain
   and transaction data, stating what the ceremony authorizes in words the
   person can check.

## Actors and trust

The Requesting Document and the Handoff Document belong to one application.
The Handoff Document's origin MUST be one the OAuth Bridge admits as an
Application origin; the same origin as the Requesting Document is
RECOMMENDED. Both use the same Handoff Store.

The Handoff Store is trusted for availability only. It learns Handoff IDs,
record sizes, and timing, never the Handoff Secret, a private Reply Key, or a
plaintext record. Anyone holding the Handoff Link can read the Request, but
not the Result.

## Records

Two records cross the store, each a UTF-8 JSON object with byte arrays
encoded as `{"$bytes":"<unpadded base64url>"}`:

- the Request, written by the Requesting Document under `<Handoff ID>.request`:
  `{"version":1,"platformId","platformCeremonyVersion","operationDomain","transactionData","replyKey"}`,
  `replyKey` being the uncompressed public Reply Key (65 bytes); and
- the Result, written by the Handoff Document under `<Handoff ID>.result`:
  `{"version":1,"status":"denied"}` or
  `{"version":1,"status":"accepted","authorizationNonce","identityProof"}`,
  `identityProof` being the [IdentityProof](ccdp.md#identityproof) the
  Handoff Document accepted.

- REQ-HANDOFF-01:
  Both records use AES-256-GCM with a random 12-byte IV and the additional
  authenticated data `libid-handoff/1/<Handoff ID>/<request|result>`, so a
  record decrypts only under its own handoff and kind. The Request is stored
  as unpadded base64url of the IV, ciphertext and tag under the Handoff
  Secret. The Result is stored as unpadded base64url of a fresh ephemeral
  P-256 public key (uncompressed), the IV, ciphertext and tag, under the key
  HKDF-SHA-256 derives from the ECDH shared secret of the ephemeral key and
  the public Reply Key, with the ephemeral public key as salt and the
  additional authenticated data as info. A record that fails decryption, parsing, or exact-field
  validation MUST be rejected.
- REQ-HANDOFF-02:
  The Handoff Secret MUST NOT leave the two documents except inside the
  Handoff Link's fragment, and the private Reply Key MUST NOT leave the
  Requesting Document and its origin's storage. Neither reaches the Handoff Store, a request URL,
  telemetry, or an error text.

## Handoff Store

```ts
interface HandoffStore {
  put(key: string, value: string): Promise<void>
  get(key: string): Promise<string | null>
}
```

- REQ-HANDOFF-03:
  `put` MUST refuse a key that already holds a value: the first write wins.
  `get` returns the stored value or null; once `put` resolves, `get` from
  either browser MUST return the value. The store MUST accept values of at
  least 262144 characters and keep each record for one hour after writing
  it, and SHOULD discard it soon after.

## Requesting Document

- REQ-HANDOFF-04:
  Ceremony creation by the application in a known Embedded Browser, one its
  engine tells or one recorded, over a connection whose creation made no
  window, even one the person chose to try there, whose blocked anchor's
  navigation it cancels (a window made there runs as a popup), or over one
  the application constructed itself, whose creation the client cannot see
  and which it leaves open, with a
  configured handoff (not the Handoff Document's own run, REQ-HANDOFF-09)
  validates its inputs and selects the ceremony version exactly as CCDP's
  Application does before OAuth, then generates a fresh Reply Key and
  Handoff Secret, derives the Handoff ID, and stores the Request before it
  shows the Handoff Link. The ceremony's launch URL is the Handoff Link's
  page without its fragment. Creation for a ledger whose notary is not the
  configured handoff ledger's is refused, since the Handoff Document runs on
  that one. It refuses a Request record over 131072 characters, and one the
  application cannot describe, which the Handoff Document would not run
  (REQ-HANDOFF-10). It derives no authorization nonce; the Handoff Document
  does. A started run the application created with a configured handoff on
  that ledger, in a browser not yet known or over a window the person chose
  to try in a known one, whose own popup fails `popup-unsupported` (recording
  a browser not yet known), MUST go on as such a creation's handoff of the
  same inputs
  instead of failing, its launch URL unchanged, without another activation:
  showing the link needs none. One stopped by the application or the person,
  or whose popup failed otherwise, fails as before, its observers told; a
  second start starts no second handoff.
- REQ-HANDOFF-05:
  The Requesting Document shows the Handoff Link for copying. It MAY also
  open the link in the system browser, only through a mechanism the
  application supplies, known to reach it from that embedding, and within a
  user activation. It MUST
  NOT navigate itself to the Handoff Link, which would replace it with a
  document that cannot run the ceremony. A mechanism may still load the link
  inside the same Embedded Browser, which may give the person no way back: a
  Handoff Document outside a frame that finds the link's handoff pending, and
  unexpired, in its own origin's storage, just after the person chose to open
  it, or once its own run fails with its browser recorded in one its engine
  does not tell (REQ-HANDOFF-09), marks the handoff
  there, closes itself where it can, and otherwise offers to start again from the
  Requesting Document's page; a Requesting Document that captures its own
  handoff's link marks it too. The Requesting Document, once it sees the
  mark, offers only the link, saying why; where the link loaded just as the
  person chose to open it, later handoffs its origin requests in that browser
  offer no opening.
- REQ-HANDOFF-06:
  The Requesting Document reads the Result until it arrives, the person
  cancels, or the store has discarded the Request. It reads again when it
  becomes visible, and SHOULD NOT read more often than every two seconds. It
  keeps the Handoff Link and private Reply Key in its origin's storage until
  the handoff settles, and a handoff client created after the hour discards
  them, so that a reloaded document creating
  a ceremony with the same platform, version, inputs and link page resumes
  it.
- REQ-HANDOFF-07:
  On an accepted Result the Requesting Document derives the authorization
  digest from its own Request and the returned nonce, and accepts the
  IdentityProof under that digest, the Request's platform and version, and
  its own Bridge configuration's client identifier, exactly as CCDP's
  Application accepts one. It then shows the accepted account and delivers
  the result only once the person confirms it, through a control guarded as
  REQ-HANDOFF-10 guards the one that starts the ceremony, unless the
  application declares that it confirms the account itself: it then shows
  the account and acts on it only on the person's own deliberate step, such
  as a transaction they sign, and the result is delivered at once. A Result that fails
  acceptance, or an account the person does not confirm, rejects the
  handoff; it is never retried, since the first write is final. A
  Requesting Document in a frame MUST NOT hand off, since another site
  could draw over the account it asks the person to confirm: its run fails
  before it stores anything.

## Handoff Document

- REQ-HANDOFF-08:
  A client configured for handoffs captures and clears a fragment naming a
  handoff before its first asynchronous step, so before rendering, storage,
  or network use, and rejects a fragment that is not exactly a Handoff
  Link's. It leaves every other fragment alone; a client whose creation
  fails leaves the captured link to the next one the document creates. From
  then on the document also takes a link that arrives by a fragment
  navigation, as when the link opens in a tab already showing its page. The
  newest client, the one whose creation started last, shows a captured link
  once no client started after it is still being created, in place of the
  one it showed before. A fragment names a handoff when its `handoff` parameter has a
  value. The page the link opens MUST create that client as it loads,
  without redirecting first.
- REQ-HANDOFF-09:
  In a frame, the Handoff Document MUST NOT start the ceremony, and a run
  that records its browser as an Embedded Browser MUST NOT be offered again,
  save in one its engine tells (below);
  it offers the Handoff Link for copying into the system browser or its own
  tab; outside a frame, for a link whose handoff is pending in its own
  origin's storage, it offers to start again instead (REQ-HANDOFF-05). A
  browser recorded before the run MUST NOT withhold it, save where the
  person's choice to open the link just loaded it there (REQ-HANDOFF-05): the
  record may come from a failure that does not repeat there, and the person
  may have no other browser, so starting the run clears that record first.
  While a document shows a handoff it requested, which it does only in a
  known Embedded Browser, one its engine tells or recorded as it requested,
  and outside a frame (REQ-HANDOFF-07), it discards a link it captures
  instead, even once a record was cleared:
  ending the waiting handoff would lose the Reply Key that opens its Result.
  In an Embedded Browser its engine tells (REQ-POPUP-LIFE-08), the Handoff
  Document MUST first offer the Handoff Link for copying, save where the
  person's choice to open the link just loaded it there (REQ-HANDOFF-05), and
  MAY offer the run there only at the person's request: its popup may open as a tab the
  application never hears from and the person cannot leave. A run tried
  there that fails, recording the browser or not, offers the link first
  again, as does a Handoff Document there whose store does not answer its
  read; after such a run the run stays on request, even for a link whose
  handoff is pending in its own origin's storage.
- REQ-HANDOFF-10:
  The Handoff Document reads and validates the Request and rejects one
  whose Reply Key does not derive the link's Handoff ID. It then MUST present
  the application's Description of it before the user activation that starts
  the ceremony, ignore an activation that comes too soon after that view or
  its window appears, and not focus the control that starts it. A Request the
  application cannot describe, or describes with blank text, is not run. It runs
  CCDP as the Application with its own Bridge configuration and the
  configured ledger's notary, never ones taken from the Request.
- REQ-HANDOFF-11:
  The Handoff Document writes the Result once, on the ceremony's accepted
  or denied outcome, sealed to the Request's Reply Key. A failed ceremony
  writes nothing and MAY start again under a fresh authorization nonce. When
  the store does not answer, the Handoff Document keeps the sealed Result and
  offers to write it again; a refused write that finds this same Result
  stored has succeeded, and one that finds another reports the link used.

## Security Considerations

A Handoff Link can be forwarded. Whoever opens it authorizes the Request's
operation with their own account: an attacker can send someone a link for
the attacker's operation and obtain a proof of that person's identity bound
to it. REQ-HANDOFF-10 makes the person see the application's Description
first; applications SHOULD derive it from the Request's bytes, state the
account or address it binds in plain words, and refuse operations they do
not know. A framing site could hide the Description under its own content,
so a framed Handoff Document starts nothing (REQ-HANDOFF-09). The popup
flow does not have this exposure, since the person starts it inside the
application.

A Handoff Link can also leak: clearing the address leaves it in the page's
navigation entry (Navigation Timing's `name`, the Navigation API's activation
entry) and in the events of a fragment navigation to it, where scripts that record page addresses read it whenever they run, and
a service worker controlling the page receives it as the navigation request's URL, so
the link's page SHOULD load no such scripts and no service worker that records request URLs; and it may pass through the
clipboard and synchronized browser history. Its holder can read the Request, but not the
Result, which is sealed to a key that never leaves the Requesting Document's
browser; the person's identity stays private. Scripts of the requesting
origin can read the pending key, as they can read the page itself. The holder cannot substitute a Request
with a Reply Key of their own, even once the store has discarded the
original, since the Handoff ID commits to the Reply Key. The holder can
still write a Result first. Where the platform's public inputs bind the
authorization digest (Google), one for another digest is rejected
(REQ-HANDOFF-07); for notarized platforms (X, GitHub) the browser does not
check the digest at all. A Result from running the ceremony for the Request
with the holder's own account carries the holder's identity: the Requesting
Document shows that account and asks the person to confirm it before
delivering it, or the application does before acting on it. The browser checks a proof's form and public inputs, never
the proof itself, so a holder can also write a forged proof naming any
account; the ledger's verification is what rejects it. Until the ledger
accepts, applications SHOULD treat a handed-off identity as unconfirmed.

An application that draws the handoff through its own renderer takes on
the duties of presenting it: it shows the Description (REQ-HANDOFF-10) and
the account (REQ-HANDOFF-07), and focuses neither control that starts or
accepts. The client keeps the activation guards whoever draws: it ignores an
event other than the person's own click or key press in its window, and one that comes
before a view is drawn or too soon after that or after its window appears.

The Handoff Store and the network see when a handoff starts and ends and
how large its records are.

## Conformance

Roles: Requesting Document, Handoff Document.

- TEST-HANDOFF-01 (exercises REQ-HANDOFF-01, REQ-HANDOFF-02):
  Records round-trip; a Request under another Handoff ID, under the other
  kind, or with a flipped bit, and a Result under another Reply Key or with
  an extra or missing field, are rejected; no store key or value contains
  the Handoff Secret.
- TEST-HANDOFF-02 (exercises REQ-HANDOFF-03, REQ-HANDOFF-11):
  A second Result for a handoff is refused and leaves the first.
- TEST-HANDOFF-03 (exercises REQ-HANDOFF-04, REQ-HANDOFF-05, REQ-HANDOFF-06):
  A popup run whose popup fails `popup-unsupported`, recording the browser,
  shows the link on the same page without showing its failure, once
  however often it is started; one whose popup fails otherwise, even with
  the browser recorded, or that is stopped as it fails, fails and tells
  its observers. The link appears only after the Request is stored;
  opening is offered only where a way is known, and once it loads the link
  inside the same Embedded Browser, only the link; a reloaded Requesting
  Document with the same inputs
  resumes and delivers the result.
- TEST-HANDOFF-04 (exercises REQ-HANDOFF-07):
  A Google Result for another Request's digest, and a Result for another
  client or platform, is rejected; an
  accepted Result is delivered only after the person confirms the account,
  or at once to an application that confirms it itself, as the same
  IdentityResult a popup run delivers.
- TEST-HANDOFF-05 (exercises REQ-HANDOFF-08, REQ-HANDOFF-09, REQ-HANDOFF-10):
  The fragment is cleared before any network use; a framed Handoff Document
  starts nothing; one Open just loaded inside the Embedded Browser starts
  again from the Requesting Document's page, or offers only the link where
  it cannot mark the handoff or name that page; otherwise one in a recorded
  browser offers the run, one in a browser its engine tells as embedded
  offers the link first and the run on request, and the link first again
  once that run fails, recorded or not, and elsewhere one whose run records
  the browser again starts again from the Requesting Document's page for a
  link pending in its own storage, unframed, and otherwise offers only the
  link; a full run from the Handoff
  Link in a second browser delivers its result to the Requesting Document.
