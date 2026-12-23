# Noir and Barretenberg proving

[src/barretenberg](../src/barretenberg/) owns the dedicated proof worker and
circuit adapters. [Platform provers](provers.md) prepare inputs and compose
it with notarization; the Prover page owns the browser connection and delivery.
The engine has no popup, ledger or transaction-submission dependency.

## Worker lifecycle

[ProofEngine](../src/barretenberg/engine.ts) boots once, accepts one input map,
and returns one proof. Platform owners call `destroy()` in `finally` to cover
abandoned or failed work. Aborting a pending proof terminates its worker immediately.

On success the worker releases the backend and posts the proof without waiting
for bb.js to finish caching decompressed BN254 points in IndexedDB. The worker
closes itself when the write settles or one second after posting the result,
whichever comes first. A cache failure or early page close can leave the next
ceremony to decompress the points again.

[BearerLinkCircuit](../src/barretenberg/circuits/bearer-link/circuit.ts) owns the
bearer circuit/key selection, circuit input preparation and public-input check. Its
constructor starts the engine before token exchange; `prove()` consumes the
selected private openings and returns proof bytes. The shared platform flow
joins those bytes with both final attestations and destroys the prover in `finally`.

[engine.worker.ts](../src/barretenberg/engine.worker.ts) starts three independent
branches together: circuit/released-key loading, explicit ACVM/ABI WASM loading,
and Barretenberg initialization. Noir/input readiness permits witness execution
while bb continues preparing. Proof generation joins witness and backend readiness.
`zk-proof-preparation` therefore may overlap `zk-proof-generation`; these events
are not exclusive timing stages.

When everything is ready before a proof is requested, as in X's flow, the worker
loads the circuit into ACVM without inputs, which shortens the first witness in a
fresh browser. That run stops at once, reports no event, and a failure is ignored.

The worker requires isolation and shared memory. It caps the requested proof
threads at four and its own hardware concurrency, then requires at least two
before starting bb.js. Missing hardware concurrency counts as one. Either check fails
as `zk-proof-preparation`, which the notarized prover observes at once, retiring its
sessions rather than finishing them first.

The engine supplies each circuit's matching released verification key to
`circuitProve`, avoiding local key generation. Missing or empty keys fail.
The settings explicitly match bb.js's `verifierTarget: 'evm'` ZK-Honk/Keccak mode.
This is the released circuit's proof format, not a blockchain adapter or a
runtime choice based on ledger identity. Browser code does not verify final
proofs; [the Node harness](../e2e/verify.ts) verifies browser-generated proofs
against released keys and rejects altered public inputs.

## Circuits

| Owner | Use |
|---|---|
| [oidc_google](../src/barretenberg/circuits/oidc_google/) | The released Google OIDC circuit's ABI encoding; the Google platform owns JWT extraction, identity and semantic public inputs. |
| [oidc_telegram](../src/barretenberg/circuits/oidc_telegram/) | The released Telegram OIDC circuit's ABI encoding; the Telegram platform owns JWT extraction, identity and semantic public inputs. |
| [bearer_link](../src/barretenberg/circuits/bearer-link/) | One private bearer opening the token and identity commitments, and the committed id and handle hashed into their nodes under the platform's tags; shared by X/GitHub. |

The circuit repository owns the relation and ABI. Owner asset declarations pin
compiled circuits and their keys together. Each circuit’s `parameters.ts` owns
its fixed dimensions; input modules and independent vectors encode that ABI. They
do not define a second proof format. Google result values are semantic fields;
X/GitHub verifier inputs come from signed attestations.
The private Google public-input helper also rebuilds the expected fields during
Client acceptance. This checks result binding, not cryptographic proof validity.

## Dependency asset resolution

[barretenberg.assets.ts](../src/barretenberg/barretenberg.assets.ts) is the single
source for ACVM/ABI WASM, bb WASM and native CRS requests. Circuit and notary
assets compose independently. Prefetch and execution resolve the same handles.

ACVM and ABI receive explicit absolute WASM URLs; bundled worker `import.meta.url`
cannot safely infer their original sibling paths. Noir reuses those initialized
module instances. The build emits decoded bb WASM and removes unused embedded
WASM copies through the compiler plugin. HTTP compression belongs to SWS.

**CRS requests name Aztec's CDN, and the CCDP origin answers them.** The engine
already passes the declared CRS base as `crsPath`, but the pinned bb.js browser
loaders ignore it until a pending upstream patch lands, and request Aztec's
primary and fallback URLs. So the CRS is declared external at exactly those URLs
and ranges, with the pin of each response. The build mirrors those bytes under
`/ccdp/assets/mirror/<sha256>/`, and the root worker fills each request's cache
entry from its mirror, on the connection the rest of the profile already uses.
bb.js's requests then hit that cache. Without a controlling worker, bb.js still
reaches Aztec's hosts, which CSP keeps admitting.

**Only the BN254 SRS loads.** bb.js's own setup also fetches 4 MiB of Grumpkin
points, which these ZK-Honk/Keccak proofs never read. The engine starts bb.js
without its SRS and repeats the BN254 half of that setup; the loader probe fails
when bb.js changes it.

Exact URL/range/fallback declarations live beside the dependency pin, the one
request table. [parameters.ts](../src/barretenberg/parameters.ts)
owns the shared proving settings and browser-loader dimensions; each circuit's
`parameters.ts` declares the `SRS_POINTS` its profiles fetch and prove under.
[Capacity checks](../build/circuits.ts) inspect the released circuits without
downloading CRS; negative real-proof capacity qualification remains a separate gate.

## Upgrade checklist

1. Change installed dependency pins, the corresponding asset mounts and matching
   circuit/key release together. Preserve previously published immutable URLs.
2. Run [native-loader tests](../build/loaders.test.ts). They execute the installed
   loaders and observe actual URLs, ranges, fallback, cache modes and explicit
   ACVM/ABI initialization. Comparing two copied request lists is insufficient.
3. Rebuild and check emitted scripts, nested workers, WASM policies and compression.
   Run the [browser suite](testing.md#browser-tests) from empty and warm caches,
   blocking unlisted external asset hosts. A successful typecheck cannot establish
   worker startup or dependency-loader compatibility.
4. Verify real browser-generated proofs against the matching released key. Repeat
   live CDN/isolation and matched-notary concurrency qualification where affected.
   Keep [remaining release gates](qualification.md#remaining-qualification) explicit.

Fine-grained engine events are declared in
[barretenberg/events.ts](../src/barretenberg/events.ts). They share the
[operation feed](metrics.md); they do not add a second progress protocol.
