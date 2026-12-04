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
browser; this document defines only what crosses between the two browsers.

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

Handoff ID: A lowercase canonical UUID version 4, fresh per handoff.

Handoff Secret: 32 bytes from a cryptographically secure random source, fresh
   per handoff, used as an AES-256-GCM key.

Handoff Link: The Handoff Document's absolute HTTPS URL (HTTP only on a
   loopback host) with the fragment
   `handoff=<Handoff ID>&secret=<base64url Handoff Secret>` and no other
   fragment field.

## Actors and trust

The Requesting Document and the Handoff Document belong to one application.
The Handoff Document's origin MUST be one the OAuth Bridge admits as an
Application origin; the same origin as the Requesting Document is
RECOMMENDED. Both use the same Handoff Store.

The Handoff Store is trusted for availability only. It learns Handoff IDs,
record sizes, and timing, never the Handoff Secret or a plaintext record.
Anyone holding the Handoff Link holds the Handoff Secret.

## Records

Two records cross the store, each a UTF-8 JSON object encrypted under the
Handoff Secret:

- the Request, written by the Requesting Document under `<Handoff ID>.request`:
  `{"version":1,"platformId","platformCeremonyVersion","operationDomain","transactionData"}`,
  the last two as unpadded base64url bytes; and
- the Result, written by the Handoff Document under `<Handoff ID>.result`:
  `{"version":1,"status":"denied"}` or
  `{"version":1,"status":"accepted","authorizationNonce","identityProof"}`,
  with the nonce as unpadded base64url bytes and `identityProof` the
  [IdentityProof](ccdp.md#identityproof) the Handoff Document accepted, its
  byte arrays encoded as `{"$bytes":"<unpadded base64url>"}`.

- REQ-HANDOFF-01:
  A record is stored as unpadded base64url of a 12-byte random IV followed
  by its AES-256-GCM ciphertext and tag. The additional authenticated data is
  the ASCII string `libid-handoff/1/<Handoff ID>/<request|result>`, so a
  record decrypts only under its own handoff and kind. A record that fails
  decryption, parsing, or exact-field validation MUST be rejected.
- REQ-HANDOFF-02:
  The Handoff Secret MUST NOT leave the two documents except inside the
  Handoff Link's fragment. It never reaches the Handoff Store, a request URL,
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
  `get` returns the stored value or null. The store MUST accept values of at
  least 262144 characters and SHOULD discard records within one hour.

## Requesting Document

- REQ-HANDOFF-04:
  The Requesting Document validates its inputs and selects the ceremony
  version exactly as CCDP's Application does before OAuth, then generates a
  fresh Handoff ID and Handoff Secret, and stores the Request before it
  exposes the Handoff Link. It refuses a Request record over 131072
  characters. It derives no authorization nonce; the Handoff Document does.
- REQ-HANDOFF-05:
  The Requesting Document MAY open the Handoff Link in the system browser
  only through a mechanism known to reach it from the detected embedding,
  within a user activation. Elsewhere it offers the link for copying; it
  MUST NOT navigate itself to the Handoff Link, which would replace it with a
  document that cannot run the ceremony.
- REQ-HANDOFF-06:
  The Requesting Document reads the Result until it arrives, the caller
  cancels, or the store has discarded the Request. It reads again when it
  becomes visible, and SHOULD NOT read more often than every two seconds. A
  reloaded Requesting Document resumes from the Handoff ID and Handoff
  Secret alone, reading the Request back from the store.
- REQ-HANDOFF-07:
  On an accepted Result the Requesting Document derives the authorization
  digest from its own Request and the returned nonce, and accepts the
  IdentityProof under that digest, the Request's platform and version, and
  its own Bridge configuration's client identifier, exactly as CCDP's
  Application accepts one. A Result that fails acceptance rejects the
  handoff; it is never retried, since the first write is final.

## Handoff Document

- REQ-HANDOFF-08:
  The Handoff Document captures and clears the fragment before rendering,
  storage, or network use, and rejects a fragment that is not exactly a
  Handoff Link's.
- REQ-HANDOFF-09:
  In a detected Embedded Browser the Handoff Document MUST NOT start the
  ceremony; it offers the Handoff Link for copying into the system browser.
- REQ-HANDOFF-10:
  The Handoff Document reads and validates the Request, then the application
  MUST present the operation it authorizes, in terms the person can check,
  before the user activation that starts the ceremony. It runs CCDP as the
  Application with its own Bridge configuration and notary, never ones taken
  from the Request.
- REQ-HANDOFF-11:
  The Handoff Document writes the Result once, on the ceremony's accepted
  or denied outcome. A failed ceremony writes nothing and MAY start again
  under a fresh authorization nonce while no Result exists.

## Security Considerations

A Handoff Link can be forwarded. Whoever opens it authorizes the Request's
operation with their own account: an attacker can send someone a link for
the attacker's operation and obtain a proof of that person's identity bound
to it. REQ-HANDOFF-10 makes the person see and confirm the operation first;
applications SHOULD state the account or address it binds in plain words.
The popup flow does not have this exposure, since the person starts it
inside the application.

A leaked Handoff Link lets its holder write the Result first: a result for
another account, or a malformed one. REQ-HANDOFF-07 rejects any Result that
does not prove the Request's own digest, and the application shows the
delivered identity before acting on it, so a leak costs availability and
attention, not integrity. Where the browser checks a platform's proof only
for form (notarized platforms), the ledger's verification is what rejects a
proof of another digest: until it accepts, applications SHOULD treat a
handed-off identity as unconfirmed.

The Handoff Store and the network see when a handoff starts and ends and
how large its records are. Clearing the fragment keeps the Handoff Secret
out of the system browser's later history entries; the Embedded Browser and
the clipboard may still hold the link while it is copied.

## Conformance

Roles: Requesting Document, Handoff Document.

- TEST-HANDOFF-01 (exercises REQ-HANDOFF-01, REQ-HANDOFF-02):
  Records round-trip; a record under another Handoff ID, under the other
  kind, with a flipped bit, or with an extra or missing field is rejected;
  no store key, value, or error contains the Handoff Secret.
- TEST-HANDOFF-02 (exercises REQ-HANDOFF-03, REQ-HANDOFF-11):
  A second `put` to a key is refused and leaves the first value.
- TEST-HANDOFF-03 (exercises REQ-HANDOFF-04, REQ-HANDOFF-06):
  The link appears only after the Request is stored; a resumed Requesting
  Document with only the Handoff ID and Secret delivers the same result.
- TEST-HANDOFF-04 (exercises REQ-HANDOFF-07):
  A Result for another Request's digest, client, platform, or version is
  rejected; an accepted Result delivers the same IdentityResult a popup run
  delivers.
- TEST-HANDOFF-05 (exercises REQ-HANDOFF-08, REQ-HANDOFF-09, REQ-HANDOFF-10):
  The fragment is cleared before any network use; an embedded Handoff
  Document starts nothing; a full run from the Handoff Link in a second
  browser delivers its result to the Requesting Document.
