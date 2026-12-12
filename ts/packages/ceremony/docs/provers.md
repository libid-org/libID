# Platform provers

Each platform/version owns authorization URLs, accepted OAuth returns, proof and
identity validators, resource declarations, events and its prover.
Shared Client, message and progress code consult that metadata instead of branching
on provider names. The [normative profiles](https://github.com/libid-org/libid/blob/66096eb1d31ea7007c2749ab1e26d15da5714f4d/specs/platform-ceremonies.md)
own authorization encodings and proof statements.

## Shared execution boundary

The Prover document dispatches a lazy prover with
[ProverContext](../src/platforms/context.ts): the validated request, the admitted
OAuth credential, the code verifier where the version declares PKCE, abort signal
and event producer. The prover returns separate identity/proof values. Technical
failures throw with operation context. Platform code has no popup connection.
`ProverDocument` owns readiness, one-shot request execution, OAuth return
admission, denial, delivery and cleanup. Its private capture never reaches a
prover.

Validate the return, state and required inputs before credential use. Each
`url.ts` declares its return rules (transport, credential field, rejected
fields, issuer); [one parser](../src/platforms/oauthReturn.ts) decodes every value
once, bounds decoded values, and ignores provider metadata it does not need while
rejecting malformed encoding, duplicate fields, extra credentials, mixed outcomes
and wrong transport. GitHub also requires its exact issuer on success and error
returns; X does not inherit that requirement.

Client forwards `notaryAddress` uniformly; Google ignores it, X/GitHub require it.
The URL definition declares PKCE use; Client derives `codeVerifier` or sends null.
Before loading the prover, `ProverDocument` calls
[acceptReturn](../src/platforms/oauthReturn.ts), which checks the request against
the catalog's client ID, PKCE and credential declarations and consumes the
ceremony-bound return. A denial sends `UserDenied` without loading a prover.
The notary address selects the service; platform/version metadata selects assets.

## Google

[google/1/token.ts](../src/platforms/google/1/token.ts) parses the ID token once,
accepts it only for the frozen client before its signed expiry, and selects the
JWK matching its `kid`. [inputs.ts](../src/platforms/google/1/inputs.ts)
adapts that token/key to the released `oidc_google` circuit inputs and assembles
the identity and proof fields. JWT/JWK input preparation overlaps [proof-worker startup](proving.md#worker-lifecycle).
Google creates no TLSNotary session.

The signed nonce is parsed canonically as the candidate authorization digest;
there is no separately supplied expected digest or browser signature-verification
step. The circuit checks the signed claims and binding. Downstream verification
must use the recomputed operation digest and trusted Google signing key.
JSON uses native parsing; authoritative field uniqueness is the provider guarantee
in ASM-PROV-06. Circuit inputs still reference the original signed bytes.
Delivery includes the proof, its 57 public inputs, expiry and modulus, beside the
exact signed audience, subject and email as identity fields. The circuit outputs the id node and the handle node of the folded email. Prover compares the
backend's public inputs to the values it derived for the circuit inputs. Client then independently
rebuilds them with its retained authorization digest and the validated result,
rejecting any mismatch before announcing completion. These comparisons do not
verify the proof or establish trust in the signing key; the ledger remains authoritative.

## X and GitHub

[X](../src/platforms/x/1/prover.ts) and [GitHub](../src/platforms/github/1/prover.ts)
validate their returns and supply their token and identity requests to
[the notarized prover](../src/platforms/notarized/prover.ts), which runs the
[OAuth sessions](../src/notary/oauth/sessions.ts) and, last, the bearer-link proof. It overlaps:

1. Start the [bearer-link circuit](../src/barretenberg/circuits/bearer-link/circuit.ts),
   then prepare token/identity sessions in one
   ceremony-owned notary runtime; for a code that expires within a minute, the
   identity session once the token session is set up. Each TLS session has its own channel.
2. Send the token request and parse its bearer. Start token reveal/finalization;
   the prepared identity session can immediately send its request with the bearer.
3. Parse identity and reveal its selected transcript ranges. Once both sets of
   private openings are available, pass them to the bearer-link circuit while final
   attestations continue. It builds the circuit inputs and checks the returned public inputs.
4. Join the proof and both correlated final attestations before returning.

Only identity HTTP depends on the token. Session setup and proof initialization
do not. Every provisional branch is observed immediately so a failure aborts
siblings rather than leaving work or a promise rejection behind.

GitHub's [token request](../src/platforms/github/1/token.ts) includes the
public application credential frozen from Bridge configuration and forwarded in
`ProveIdentity`. The complete request is revealed; the response bearer and every
commitment opening remain private. Both platforms exchange the code through
browser TLSNotary Proxy sessions, without a Bridge token endpoint or ordinary
browser HTTP exchange. The [public-client profile](https://github.com/libid-org/libid/blob/66096eb1d31ea7007c2749ab1e26d15da5714f4d/specs/platform-ceremonies.md)
owns GitHub's request layout; deployed verifiers must accept it.

X and GitHub share the notarized flow: the [token](../src/notary/oauth/token.ts) and
[identity](../src/notary/oauth/identity.ts) requests, then the `bearer_link` circuit.
Each platform's `provider.ts` owns endpoints, request fields and identity headers;
its `token.ts` and `identity.ts` build the two requests. The identity response
reveals only the anchors around the id and the handle and commits each value; the
circuit opens both and outputs their nodes. [identity.ts](../src/identity.ts)
applies the platform table's id and handle checks and derives the nodes.
The token request checks its own form inputs, client ID and code, with
[notary/oauth/validation.ts](../src/notary/oauth/validation.ts); both sessions' four
[operations](../src/notary/oauth/events.ts) live beside them. The coordinator's
[notarizedToken](../src/platforms/notarized/token.ts) adds the redirect URI and PKCE
verifier checks and the circuit-width bearer;
[notarized/validation.ts](../src/platforms/notarized/validation.ts) composes the client ID,
identity and proof validators from each platform's grammar. Neither names a platform. Delivery
includes proof and both attestations; the shared identity is a convenience view, not an additional circuit output.

## Adding a platform

For another version-one platform:

1. Add `platforms/<id>/1/` with `provider.ts` (endpoints and request
   layout), `url.ts` (including PKCE choice and return rules), `validation.ts`
   (client ID, identity and proof validation, plus a `proofExpiresAt` adapter),
   `events.ts` (core events and separate UI weights), `<id>.assets.ts`
   and `prover.ts`;
   X/GitHub share `platforms/notarized/` instead: `notary/oauth/` requests, then the
   `bearer_link` circuit in `barretenberg/circuits/bearer-link/`. Reuse shared parsers,
   notary sessions and circuit adapters only where their contracts fit. Keep
   platform-specific selectors and fixtures beside their tests.
2. Register its lightweight definition in [the catalog](../src/platforms/index.ts).
   Select an existing `assetSet` for each version or define a new resource set in
   [the asset catalog](../src/platforms/platforms.assets.ts). For a bearer-link
   platform, pass the provider's code lifetime in seconds to
   [`notarizedProfile`](../src/platforms/notarized/profile.ts). It selects the
   shared asset set and the schedule for Prefetch, download pauses and TLS setup.
   The build derives each version's asset profile and the list of circuits to check
   from these selections.
3. Add the lazy import to [the platform provers](../src/platforms/provers.ts).
   Type checking verifies that each catalog version has a prover and that every
   resource set name in the catalog has a matching definition.
   Emitted JavaScript dependencies come from the compiler graph; do not copy
   those URLs into the resource set.
4. Set `requiresClientCredential` in the catalog when token exchange needs one,
   and `loginIsolatesWindow` when the platform's login page isolates the window
   (COOP), as X's does for a browser signed out of it: a window lost during
   authorization then tells the person to log in there first.
   Configure the platform's OAuth registration in the Bridge and its presentation
   in the [dev app](../../../apps/dev/README.md). The Distribution publishes
   versions; Bridge configuration names the client used by every version.
5. For a notarized token and identity platform, measure its authorization codes
   before release: redeem real codes at increasing ages, from the moment the platform
   redirects back, to bracket how long a code stays redeemable, and record the
   platform's exact answer to an expired code (HTTP status, OAuth `error` and
   `error_description`). Declare both in `provider.ts` as `expiredCode`, with the
   measurement date, and match the description too where `error` alone also names other
   failures. Without them a slow connection's expired code fails as an unexplained
   refusal instead of `authorization-expired`. A documented lifetime stands in only until
   measured, and says so.
6. Add canonical vectors, malformed-return/input cases, selected-asset/native-loader
   checks, actual-popup browser flows and released-key-verified real proofs.
   Map applicable [stable test IDs](test-plan.md) in [traceability](traceability.md).
   Complete authenticated-service/device qualification before claiming support.

For another version of an existing platform, add its leaf and the same catalog,
prover and asset registrations. Type checking enforces table coverage; the build
checks that the emitted prover chunks and asset profiles match the published
catalog. Client and Prefetch remain free of execution imports.

`acceptReturn` checks each request against its own version's return rules, so a
version with different OAuth return rules declares them in its own `url.ts`.
