# libID Formal Verification Suite

Machine-checked formal models of the highest-risk protocol layers of the normative `libid` specifications (`specs/`), in one folder per topic. Each folder has its own README with what is proved, what is not, and how to run it:

| Folder | Topic | Provers |
| :--- | :--- | :--- |
| [`ceremony/`](./ceremony/) | **1A — End-to-End Identity Ceremony Protocol** across all four launch profiles | Tamarin, ProVerif |
| [`popup/`](./popup/) | **1B — Browser Popup Transport + CCDP Cross-Document Protocol** | Tamarin, Quint |
| [`vault/`](./vault/) | **Key vault** of `@libid/vault` ([`specs/vault.md`](../specs/vault.md)): its locks across tabs and changed storage, and the cryptography that seals its keys | Quint, Tamarin |

The container recipes of the first two are shared, in [`containers/`](./containers/); the vault's scripts pull a published Tamarin image.

---

## Policy: When to Use (and Not Use) Formal Verification

These models are **not run in CI** (provers do not read `specs/*.md`, so re-running them on spec edits without model updates gives false green confidence, and full Tamarin 1A runs take ~29 min). Keep formal coverage disciplined and focused on high-leverage protocol invariants:

### When to add or update formal models
Update the relevant model(s) and re-run the affected prover locally (commands in the README of its folder) when a change modifies:
- **Core security properties or trust boundaries (`SP-*`, `ASM-*`):** changes to OAuth/PKCE flows, Bridge relay, Notary pinning, JWKS trust, nullifier/replay domains, digest or Operation-List bindings, `MessagePort` handshakes, `PortKeeper` continuity, or CCDP origin/phase gates.
- **New protocol surfaces:** adding a new identity platform profile or a new transport carrier (for example, the WebRTC fallback carrier) that introduces new cross-origin states or authentication assumptions.
- **Cross-component security bugs:** reproducing a protocol-level bug as an attack witness or proving that a protocol-level mitigation closes it.

### When NOT to add formal models
Do **not** expand external shadow models (`formal/`) for:
- **Implementation details that preserve the modeled spec contract:** caching, retries, download scheduling, warm-page preloading, telemetry, UI copy/layout, or packaging changes.
- **Low-level parsing, framing, and arithmetic:** byte-offset checks, UTF-8/ASCII charset validation, case-folding, HTTP header framing, or fixed-width arithmetic bounds. Cover these with unit/property/E2E tests—or, for Noir circuits and Solidity/Rust components, with proof-carrying tools that verify directly against compiled artifacts (e.g., Lean 4, Verus) rather than external shadow models.
- **Monolithic whole-system composition in one model checker:** external symbolic/state-space provers scale poorly when unrelated primitives are merged into one global state space. Keep each layer scoped to its core protocol invariants with explicit assume/guarantee boundaries (see `Explicitly Out of Scope` in the README of each folder).

### Choosing the right prover
- **Tamarin Prover:** unbounded multi-session authentication, injectivity, single-use redemption, nullifier/replay uniqueness, mix-up resistance, and trust blast radius.
- **ProVerif:** cryptographic observational equivalence (unlinkability, commitment/bearer hiding) and `weaksecret` offline dictionary confirmation boundaries.
- **Quint:** asynchronous browser / Service Worker interleavings, FIFO ordering across handoffs, endpoint retirement lifecycles, and fast scripted trace regressions.

**Where does Lean 4 fit?** Lean 4 is not the right tool for 1A/1B Dolev-Yao network/browser trace protocols, but is high-value for a separate **implementation-level verification phase**: Noir ZK circuit constraint soundness (`libid-circuits`: UTF-8/ASCII charset checks, case-folding, SHA-256 node derivation, delimiter counting) and Solidity arithmetic/governance invariants (`libid-contracts`: `GoogleJwtRoots`/`TelegramJwtRoots` generation eviction + 30-day & 2-hour grace caps, `HandleEscrow` state/fee accounting).

---

## Out of Scope for Every Model

- **Operational confidentiality & cryptographic primitives:** Proxy Notary operator confidentiality (`specs/platform-ceremonies.md:2445-2449`), Notary signature/transcript honesty (`ASM-NOTARY-01`), browser/OS/WASM supply chain (`ASM-CCDP-01`), and cryptographic soundness of underlying SNARK / SHA-256 / Keccak-256 / RSA / TLS primitives.

---

## Container Build Recipes

Build recipes with pinned base image digests and exact prover version equality assertions are tracked under [`containers/`](./containers/):
- [`tamarin.Containerfile`](./containers/tamarin.Containerfile) pins the `archlinux` base image digest (`sha256:ff915a70...`) and asserts exact `tamarin-prover` version `= "1.12.0"` (Arch package resolution remains rolling-repo unless mirrored to an Arch Archive snapshot, so builds are version-checked rather than bit-for-bit reproducible once Arch updates `tamarin-prover`).
- [`proverif.Containerfile`](./containers/proverif.Containerfile) pins `docker.io/ocaml/opam` (`alpine-ocaml-4.14`, `@sha256:9954ad01...`), installs exact `opam` package `proverif.2.05`, and asserts exact `proverif -help` banner version `= "2.05"`.

```bash
docker build -t libid-tamarin:1.12.0 -f formal/containers/tamarin.Containerfile formal/containers
docker build -t libid-proverif:2.05 -f formal/containers/proverif.Containerfile formal/containers
```

*(Podman users can substitute `podman` for `docker` and append `,Z` to the `:ro` volume mounts on SELinux hosts.)*
