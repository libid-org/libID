---
title: About libID
description: What libID is, who builds it, how it is licensed, and where its specification, packages, and source code live.
---

libID builds primitives and protocols for new economies built around familiar
social identities. Applications use it to verify that a user controls an
existing social account, today on Google, X, GitHub, or Telegram, and to use that
account as an entry point to payments, ownership, and programmable incentives
across verifiable ledgers. Users keep the accounts and platforms they already use
instead of creating a new identity.

## What the project publishes

- The [protocol specification](/specs/): proposed normative rules for identity
  ceremonies, browser transport, services, chain profiles, and ENS names.
- TypeScript packages on npm:
  [`@libid/popup`](https://www.npmjs.com/package/@libid/popup) for cross-site
  communication,
  [`@libid/ceremony`](https://www.npmjs.com/package/@libid/ceremony) for
  identity ceremonies that run in the user's browser,
  [`@libid/ens`](https://www.npmjs.com/package/@libid/ens) for reading a handle
  as an ENS name, and
  [`@libid/ledger`](https://www.npmjs.com/package/@libid/ledger) for ledger
  interactions, still under construction.
- Source code in the [libid-org](https://github.com/libid-org) GitHub
  organization: the [main repository](https://github.com/libid-org/libID) and
  repositories for Rust backends, smart contracts, zero-knowledge circuits, the
  OAuth bridge, and the TLSNotary-based notary.

[handles.link](https://handles.link/) is a separate application built on libID.

## Who builds it

libID is made by [Grounded Systems](https://grndd.systems) (Grounded Systems
FZCO). The project is in early development: read each specification's status
before treating it as implemented. See [Contact](/contact/) to reach the team.

## License

The code is dual-licensed under the
[MIT license](https://github.com/libid-org/libID/blob/main/LICENSE-MIT) and the
[Apache License, Version 2.0](https://github.com/libid-org/libID/blob/main/LICENSE-APACHE).
The specification is dedicated to the public domain under
[CC0 1.0](https://github.com/libid-org/libID/blob/main/specs/LICENSE).
