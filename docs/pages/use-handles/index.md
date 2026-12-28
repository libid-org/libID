---
title: Use handles
description: Which call to use to find, show, pay or admit someone by their handle, and why an id is stable and a handle is not.
---

Once an account is linked, your app or contract reads it straight from the
chain: with no API key, and for free. The [Quickstart](/docs/get-started/quickstart/)
does it in one short program.

## What to use when

| You want to | Use | Guide |
| --- | --- | --- |
| Let a user type a handle to pay | `resolveHandle` | [Resolve a handle](/docs/use-handles/resolve-handle/) |
| Show who an address is | `primaryHandleOf`, or `identitiesOf` for the [nodes](/docs/link-accounts/platforms/#nodes) of every identity | [Look up a wallet](/docs/use-handles/lookup-wallet/) |
| Remember a person across renames | their [id node](/docs/link-accounts/platforms/#nodes), a hash of the id: `resolveId` | [Ids stay](#ids-stay) |
| Check a handle still leads to the person you paid before | `resolveHandleAndId` with the saved id node | [Notice a new holder](/docs/use-handles/resolve-handle/#notice-a-new-holder) |
| Pay someone who has not joined yet | the handle, through `HandleEscrow` | [Send funds to a handle](/docs/use-handles/pay-a-handle/) |
| Let only verified accounts call your contract | `handleBinding` or `idBinding` | [Gate a contract](/docs/use-handles/gate-contract/) |
| Follow new bindings and payments | `IdentityBound`, `Deposited` and the other events | [Listen to events](/docs/use-handles/events/) |
| Take a name from any wallet that supports ENS | `octocat.github.handles.link` | [ENS names](/docs/use-handles/ens/names/) |

## Identities and handles

An identity is a platform account proved to a holder: the address it is bound
to. Each identity has an id, which never changes, and a handle, which can.
Your app should know which of the two it relies on.

![1: Alice links her account: the handle alice and the id 1001 lead to address A. The id never changes; the handle can. 2: Alice renames and links again: alice2 and the id 1001 lead to address A, and alice leads to nobody. 3: Bob takes the name alice and links: alice and the id 2002 lead to address B. Paying alice now pays Bob. Alice's id still leads to her.](../diagrams/identities-and-handles.svg)
![1: Alice links her account: the handle alice and the id 1001 lead to address A. The id never changes; the handle can. 2: Alice renames and links again: alice2 and the id 1001 lead to address A, and alice leads to nobody. 3: Bob takes the name alice and links: alice and the id 2002 lead to address B. Paying alice now pays Bob. Alice's id still leads to her.](../diagrams/identities-and-handles.dark.svg)

Alice's identity keeps id 1001 through steps 1 and 2. In step 3 the handle
`alice` moves to Bob's identity, id 2002.
`resolveHandle('alice')` returns address A, then nobody, then address B.

## Ids stay

An id is fixed for the life of the platform account. If you need to remember
a person, remember their id node: store it, count it, or key a mapping by it.
`identitiesOf` and the `IdentityBound` event give it, and `idNode` in the
TypeScript package computes it from an id. The
[airdrop example](/docs/use-handles/gate-contract/#an-airdrop-once-per-identity)
does this.

## Handles move

A handle is the name a platform lets an account use for now. It can change in
three ways:

- The identity renames itself. When it proves its new handle, the old one
  stops resolving, and `HandleRetired` is emitted.
- The platform gives an old handle to a new account. When that identity proves
  it, the handle points to the new holder. So do payments to the handle,
  and funds still waiting for it in `HandleEscrow` can then be claimed only
  by the new holder.
- The identity moves to another holder by proving itself from that address.
  The handle follows the identity.

Until someone proves a handle again, libID still points it at the last
identity that did. libID only knows what someone has proved.

## One holder, many identities

A holder can prove any number of identities, on the same platform or on
different ones. Each identity has one holder at a time. `identitiesOf` lists
them by their nodes.

`resolveHandleAndId` asks whether the given id is the identity that last
proved the handle, not whether the two have the same holder. If one holder's
two identities pass a handle between them, the earlier identity's id no
longer agrees.

## Reference

[IdentityRegistry](/docs/reference/identity-registry/),
[HandleEscrow](/docs/reference/handle-escrow/),
[Packages](/docs/reference/packages/).
