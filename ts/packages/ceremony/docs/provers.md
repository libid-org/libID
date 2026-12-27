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

A code can run out before the token session is ready to send it. Where the version
declares `renewal` and the Callback said when it began, the context carries a
[CodeRenewal](../src/platforms/context.ts). The prover asks it once, just before its
only token request: a code within 3 s of its end is dropped unsent, and
[renewAuthorization](../src/ccdp/documents/renewAuthorization.ts) offers the person a
button that opens the platform again for the same request. The answer returns through
`/ccdp/v1/prover/renewal`.

The new code gets the link to itself. The button comes once the identity session is set up
too, and downloads pause from the press until the token request is answered. The last window
opens 200 s after the token session's setup began, and the wait ends at 240 s. Loading the
notary runtime does not count.

Validate the return, state and required inputs before credential use. Each
version declares its return rules (transport, credential field, rejected
fields, issuer). [One parser](../src/platforms/oauthReturn.ts) decodes every value
once, bounds decoded values, and ignores provider metadata it does not need while
rejecting malformed encoding, duplicate fields, extra credentials, mixed outcomes
and wrong transport. GitHub also requires its exact issuer on success and error
returns; X does not inherit that requirement.

Client forwards `notaryAddress` uniformly; Google and Telegram ignore it, X/GitHub
require it.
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

After return validation, the [X](../src/platforms/x/1/prover.ts) and
[GitHub](../src/platforms/github/1/prover.ts) adapters supply their token and identity requests to
[the notarized prover](../src/platforms/notarized/prover.ts), which runs the
[OAuth sessions](../src/notary/oauth/sessions.ts) and, last, the bearer-link proof. It overlaps:

1. Start the [bearer-link circuit](../src/barretenberg/circuits/bearer-link/circuit.ts),
   then prepare token/identity sessions in one
   ceremony-owned notary runtime; for a code that expires within a minute, the
   identity session once the token session is set up, on a notary socket opened while
   the token session set up, its upload held until the token request is written. Each
   TLS session has its own channel.
2. Send the token request and parse its bearer. Start token reveal/finalization;
   the prepared identity session can immediately send its request with the bearer.
3. Parse identity and reveal its selected transcript ranges. Once both sets of
   private openings are available, pass them to the bearer-link circuit while final
   attestations continue. It builds the circuit inputs and checks the returned public inputs.
4. Join the proof and both correlated final attestations before returning.

Only identity HTTP depends on the token. Session setup and proof initialization
do not. Every provisional branch is observed immediately so a failure aborts
siblings rather than leaving work or a promise rejection behind.

GitHub's [token request](../src/platforms/notarized/requests.ts) includes the
public application credential frozen from Bridge configuration and forwarded in
`ProveIdentity`. The complete request is revealed; the response bearer and every
commitment opening remain private. Both platforms exchange the code through
browser TLSNotary Proxy sessions, without a Bridge token endpoint or ordinary
browser HTTP exchange. The [public-client profile](https://github.com/libid-org/libid/blob/66096eb1d31ea7007c2749ab1e26d15da5714f4d/specs/platform-ceremonies.md)
owns GitHub's request layout; deployed verifiers must accept it.

[X](../src/platforms/x/1/provider.ts) and [GitHub](../src/platforms/github/1/provider.ts)
each declare their browser policy once. [defineNotarizedPlatform](../src/platforms/notarized/provider.ts)
combines that policy with the released profile to produce the catalog entry
and inputs for the lazy prover. X rejects an issuer and selects the identity
under `data`. GitHub requires its exact issuer and selects the root object.

The shared [request builder](../src/platforms/notarized/requests.ts) reads the
session URLs, form field order, identity keys and ID type directly from the
released contract profile. It checks the redirect URI, PKCE verifier and bearer width.
The [token](../src/notary/oauth/token.ts) and [identity](../src/notary/oauth/identity.ts)
selectors preserve the original bytes, including integer IDs beyond JavaScript's
safe range. Each response reveals its `HTTP/1.1 200 ` status and the end of its head;
the identity response also reveals the anchors around the ID and handle.
The circuit opens both commitments and outputs their nodes. Delivery includes
the proof, both attestations and a convenience view of the identity.

## Adding a platform

For a v1 notarized PKCE platform using the bearer-link circuit, start with
the [X definition](../src/platforms/x/1/provider.ts). The contract package must
already supply the platform table entry, both sessions and the proof lifetime.

1. **Define the provider** in `platforms/<id>/1/provider.ts`. Supply the platform
   key, profile and proof lifetime from the contract package. Set the authorization
   endpoint, scope and any leading query fields. Set `issuer` to the exact value
   required on both success and error, or to `null` to reject `iss`. Set
   `loginIsolatesWindow` for a login page that severs the opener through COOP.
   Set `requiresClientCredential` only for a public credential. Registration
   rejects a mismatch with `client_secret` in the disclosed form. Supply the
   identity headers and use `selectIdentity` to locate the record in the response.
2. **Register the entry** in [the catalog](../src/platforms/index.ts) with
   `[provider.platform]: provider.entry`, aliasing the import for that platform.
   The helper supplies the [validators](../src/platforms/notarized/validation.ts),
   events, weights and [asset schedule](../src/platforms/notarized/profile.ts).
   The schedule uses the authorization code lifetime. Proof retention uses the
   separate released proof lifetime.
3. **Register the lazy prover** by copying [the adapter](../src/platforms/x/1/prover.ts)
   unchanged into the new directory and adding its dynamic import to
   [provers.ts](../src/platforms/provers.ts). The build checks the emitted
   `<id>/<version>/prover.ts` entry against the catalog and asset profiles.
4. **Add independent fixtures** to [the conformance table](../src/platforms/conformance/fixtures.ts)
   for the URL and return rules, form bytes, response shape, proof lifetime,
   expected token priority and actual expiry response. The shared suite tests
   the same selectors the prover uses. Include the lazy module in the
   [document test doubles](../src/ccdp/documents/prover.test.ts). Add browser cases to
   [e2e/platforms.ts](../e2e/platforms.ts) and [e2e/runtime.ts](../e2e/runtime.ts).
   Configure the platform's OAuth registration in the Bridge and its presentation
   in the [dev app](../../../apps/dev/README.md). The Distribution publishes
   versions. Bridge configuration names the client used by every version.
5. **Measure code lifetime** before release. Redeem real codes at increasing
   ages, from the moment the platform
   redirects back, to bracket how long a code stays redeemable, and record the
   platform's exact answer to an expired code (HTTP status, OAuth `error` and
   `error_description`). Declare both in `provider.ts` as `expiredCode`, with the
   measurement date, and match the description too where `error` alone also names other
   failures. Without them a slow connection's expired code fails as an unexplained
   refusal instead of `authorization-expired`. A documented lifetime stands in only until
   measured, and says so.
6. **Verify the integration.** Run `pnpm -C ts --filter @libid/ceremony typecheck`
   and `pnpm -C ts --filter @libid/ceremony exec vitest run src/platforms`
   from the repository root for a first check.
   Add canonical vectors, malformed-return/input cases, selected-asset/native-loader
   checks, actual-popup browser flows and released-key-verified real proofs.
   Map applicable [stable test IDs](test-plan.md) in [traceability](traceability.md).
   Complete authenticated-service/device qualification before claiming support.

For a different proof flow, provide its own authorization and return rules,
validators, events, [asset set](../src/platforms/platforms.assets.ts) and prover.
For another version of an existing platform, add its leaf and the same catalog,
prover and asset registrations. Type checking enforces table coverage; the build
checks that the emitted prover chunks and asset profiles match the published
catalog. Client and Prefetch remain free of execution imports.

`acceptReturn` checks each request against its own version's return rules.
