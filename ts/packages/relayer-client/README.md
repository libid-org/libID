# @libid/relayer-client

Connects a user to their libID web wallet with one login, in one relayed
transaction, and relays a limited session's batches (see "An agent's
session"). The transaction creates the wallet if the identity has none, adds a
session of a new key, links the identity's handle to the wallet in the
`IdentityRegistry`, claims the handle's `HandleEscrow` funds into the wallet,
swaps an approved token for ETH when the wallet's ETH falls short, and repays
the relayer in ETH.

## Use

The login commits the new key and its policy, and no wallet: the page needs to
know neither who signs in nor whether they have a wallet.

```ts
import { connect, connectTransactionData, waitFor } from '@libid/relayer-client'

// The network's contracts, from the page's own settings.
const contracts = { registry, identityRegistry, escrow }

// 1. Before the ceremony: what the login commits.
const chainId = await client.getChainId()
const transactionData = connectTransactionData({ chainId, registry, key, policy })
// ... run the ceremony with `transactionData` under OPERATIONS_DOMAIN ...

// 2. After it: `idNode` and `handleNode` are the ceremony result's `identity`,
// and `expiresAt` its `oauthProof.expiresAt`.
const connected = await connect({
  ...contracts,
  relayerUrl,
  client,
  proof: { platformId, verifierVersion, payload },
  expiresAt,
  idNode,
  handleNode,
  signer: { key, sign: (digest) => kms.sign(digest) },
  policy,
})
const { holdings } = await waitFor(relayerUrl, connected.id, { client, connected })
```

`client` is a viem `PublicClient` on the relayer's chain. `key` is the new
session key, 20 bytes for ECDSA, and `sign` returns a 65-byte signature of the
digest. The client never sees a private key.

Take the contracts from the page's own settings, never from the relayer: a
`WalletRegistry` of its choice could give the account a stranger's wallet, which
takes the handle and its escrow. `connect` reads the wallet factory from
`registry` and refuses a relayer whose config names another of either. The page
also trusts its RPC node: one that lies about the registry can do what a false
registry does.

The relayer still names its fee, the address its refund goes to, and how long a
signed batch may wait to land. `connect` bounds the refund before it signs (step
4 of "What `connect` does"), but the page sees the amount only in its result,
once the batch is signed and sent. To cap it yourself, set `bounds.maxRefund`,
in wei.

The new key signs the batch, so its policy is admin, which
`connectTransactionData` checks before anyone logs in. `connect` refuses a
login whose proof does not carry the operations that `connectTransactionData`
commits for its `signer`, `policy` and `replacement`, before it shows the login
to anyone. Operations of other chains or apps may stand beside them, but no
other wallet operation of this chain and no second bind: whoever sees the login
could spend that one first. On every chain the login names, a bind to the wallet
(`bindWalletOperation`) may stand only beside a session that names no wallet.

The wallet is the one the `WalletRegistry` gives the identity (`walletFor`):

| The identity                                           | The wallet                              |
| ------------------------------------------------------ | --------------------------------------- |
| is new                                                 | its first address, created by the batch |
| has its first wallet                                   | that wallet; see below if it used more  |
| has another wallet, or is linked to another identity's | that wallet, once the page confirms it  |

`created` says which.

Any wallet but the first may be the user's own, or a thief's. One phished login
is enough: it links the account to a stranger's wallet, or moves it to another
of its own wallets, past the first one's threshold, with the thief's key there.
So `connect` throws `WalletUnconfirmed { wallet }`, unless that is the first
wallet of one of the logins' accounts. It throws it for the first one too once
that account has used its next wallet, at salt 1: the person may have left the
first one, and a phished login brought it back. And it throws it for a
`replacement`, below, that had a session: someone may hold a key of it. Ask the
user whether `wallet` is theirs, and only then call again with `wallet` set to
it. Until then `connect` has shown the login's payload to nobody, the RPC node
included.
A page that knows the user's wallet sets `wallet` from the start, and any other
one is refused.

If the wallet is not theirs, drop the login and send its payload nowhere: with
it alone the wallet's owner takes the handle and what waits for it. Then the
way out is a new login:

- from another wallet of the same account, the one for a `replacement`, below. To
  go back to a wallet the user knows, take that wallet's own salt;
- from a stranger's wallet, one for that wallet's `removeSessionsByLogin`, with
  no key, sent by the submitter it names. The next login must be newer: ask for
  it once the first has landed.

When the registry names a contract that is no wallet of
the factory's, `connect` throws `IdentityElsewhere { wallet }` before it
quotes: the relayer sends for those wallets alone, and the login goes nowhere
else. The registry refuses a proof that would give the identity a second
wallet with the same error, from `connect`, `waitFor` or any relayed link.

An entry can name a contract that is no wallet, after a phished link, or an
EIP-7702 account that is one no more. `releasable({ client, registry,
platformId, idNode })` returns that address when a login may release it, and
`undefined` otherwise: do not offer a release then. An EIP-7702 account that
still links the identity is a wallet in use, and keeps its sessions if
released. Its own code says so, and a hostile one can lie: offer the release
also when a removal by login there left `walletFor` unchanged.

The release is a login of its own, alone in its proof, under
`RELEASE_IDENTITY_DOMAIN` with `walletTransactionData(chainId, entry,
submitter, '0x', policy)` of `@libid/contracts`. The page sends it to
`WalletRegistry.release` from `submitter`: the relayer does not.

A release, or a removal by login, reverts with `ReleaseRefused` or
`IdentityElsewhere` of the zero address when the contract cleared the entry
itself a moment before. The account is free then: ask for its next login at
once, before another phished link enters.

`RegistryWithoutFactory { registry }` is a network's setup, not the user's: the
`WalletRegistry`'s owner runs `setFactory` before the first `connect` there.

### A wallet that takes several logins

A wallet's `threshold` is how many platforms must sign for it. One login is
enough until the user raises it; above that `connect` throws `MoreSignersNeeded
{ wallet, threshold, needed, counted, linked, until }` before it quotes. The page
then asks for a login of another platform linked to that wallet, with a new key
of its own, and calls again with all it has:

```ts
const logins = [{ proof, expiresAt, idNode, handleNode, signer, policy }]
for (;;) {
  const [first, ...more] = logins
  try {
    return await connect({ ...network, ...first, more })
  } catch (e) {
    if (!(e instanceof MoreSignersNeeded)) throw e
    // e.needed more, each of a platform not in e.counted.
    logins.push(await logIn(anotherPlatform(e)))
  }
}
```

Every login goes in one batch, which every new key signs. A further login
commits its own `connectTransactionData`, of its own key and policy, so the page
may also ask for all of them before it calls again.

- For a wallet the page has yet to confirm, `WalletUnconfirmed` comes first.
- Logins of one platform count once.
- The wallet does not say which platforms it has, only how many: `linked`. When
  that is the `threshold`, the user needs every one of them.
- `DifferentWallets { logins }`: they do not share a wallet. An account linked
  to no wallet is one of them, with the address it would start. Drop that login
  and keep the others.
- `LoginExpired { platformId, expiresAt }`: a login ends before the batch must
  have landed. Ask for that one again and keep the others. `expiresAt` is the
  ceremony result's `oauthProof.expiresAt`, about an hour after the login;
  without it an expired login is the relayer's refusal, `ProofExpired`.
- `until` is when the last call has to start for the first of the logins to
  expire, about a minute and a half before it does. The seconds that the call
  itself takes count too, so do not wait for the last moment.

`more` in the result has each further key and where its handle goes.
`loginFee` is the sum of the logins' fees.

### The handle

`handle` says where payments to the handle go once the batch lands:

- `linked`: to this wallet. The batch links it, unless it already is, and
  claims what waits in the escrow.
- `elsewhere`: the identity is linked to another address and stays there, and
  the escrow is not claimed. The user still connects.
- `unlinked`: this network's `IdentityRegistry` takes no link from a login that
  names no wallet: it has no `walletRegistry()`, or another one. The user still
  connects, and payments keep waiting in the escrow. A batch of several logins
  links one handle, as each further link verifies its login's proof again: the
  others are `unlinked` until the next `connect`.

### Repaying the relayer

The refund comes from the wallet's own ETH, what the batch claims, and a swap
of one approved token when those fall short; the user pays nothing up front.
An identity with nothing waiting and no ETH at its wallet's address cannot
repay: `connect` throws `BalanceTooLow { wallet, held, required, handle }`, the
amounts in wei, before relaying. ETH sent to that `wallet` counts, before the
wallet exists too. Send to no other address: `walletFor` can name a stranger's
wallet, which `connect` refuses or has the page confirm first.

With `handle` `unlinked`, on a network whose `IdentityRegistry` takes no link
from a login that names no wallet, the money may be in the escrow, which such a
login cannot claim. A login that names the wallet can, on any network:

```ts
// The account's first wallet; `salt: 0n` also names it once it is in use.
const replacement = await replacementWallet({ client, registry, platformId, idNode, salt: 0n })
```

When `replacement.wallet` is the `wallet` of the error, ask for a login that
commits it, as in "Leaving a lost wallet", and pass it to `connect`, with
`wallet` set to it too, as it may be in use. When it is not, the login would
move the user to it: ask them for ETH instead.

### Other networks

Each network has its own registry, so an identity linked to a wallet on one is
new on another. Before a `connect` that would create a wallet, ask the others:

```ts
const elsewhere = await walletsOf(networks, platformId, idNode) // [{ chainId, wallet }]
```

`networks` is a `{ client, registry }` per network. It rejects when one cannot
be read: unknown is not "none".

For a login that names several networks, the first `connect` shows the
operations of all, but checks its own network alone. So before it, have the user
confirm any wallet that `walletsOf` finds on the others: a stranger's could take
the handle there.

The check can be raced: a phished link login, not used yet, may enter after it
and before the batch. The batch then reverts with its payload public, and the
stranger's wallet can take a handle that was linked nowhere.

### A second key

`session: {key, policy}` adds a second key in the same batch, right after the
login: the wallet's `addSession` for the same identity, active from the next
second. A server that holds both keys keeps the second, under a limited policy,
and drops the login's key once the batch lands. `connect` returns its key as
`session`; `waitFor` settles a dropped request only once that session exists
too.

### Leaving a lost wallet

A user whose wallet is in someone else's hands starts a new one, their first
that never had a session. The login names it, so the page knows the identity
beforehand:

```ts
const replacement = await replacementWallet({ client, registry, platformId, idNode })
// Both take it: `connectTransactionData({ ..., replacement })`, `connect({ ..., replacement })`.
```

The lost wallet's sessions keep signing after the move, and then no login can
remove them. So first offer to remove the account's sessions there, with
`removeSessionsByLogin` at the old wallet, and only then the move, unless the
user has given that wallet up. The removal takes a login of its own, and
`connect` does not send it. Ask for the login of the move once it has landed.

The login takes the handle's link along from the lost wallet, the one the
registry gives the identity until then. A link to any other address stays, and
`handle` is `elsewhere`. No other `connect` moves a link. When the registry
names a wallet that another account opened, or a contract that is no wallet,
`connect` throws `IdentityElsewhere`.

With `salt`, `replacementWallet` returns the wallet there, whoever holds its
keys. Use it only to go back to a wallet the user knows, after a phished login
moved them off it; without `salt` they would start another, empty one. Set
`wallet` to that wallet too, or `connect` throws `WalletUnconfirmed`: a
`replacement` that had a session needs it. If the page gave no `salt`, the
wallet was used after the page chose it: by an earlier `connect` whose answer
was lost, or by someone else. Ask the user. If it is theirs, call again with
`wallet`, which is `AlreadyConnected` when that `connect` landed. If not, call
`replacementWallet` again and ask for a new login.

The first wallet's salt is `0n`. A later wallet's is the third value its
`genesisIdentity()` returns. Its address is the ID's holder, `idBinding(idNode)`
of the `IdentityRegistry`, unless the phished login took that link too: then try
`1n` and up, and have the user recognise the address.

### What `connect` does

1. Reads the relayer's config, checks its registry and factory, then reads the
   wallet and its state, the login fee
   (`WalletRegistry.quoteFor`), the handle's link, the chain's time, and what
   the escrow holds for the handle of the chain's coin and each approved token
   (`HandleEscrow.escrowed`).
2. Claims the escrow's ETH and every approved token held; the one the quoter
   values highest pays the swap. Tokens outside the table stay in the escrow.
3. Drafts the batch at zero call gas floors and no refund, signed by a
   throwaway key for each login, and quotes it. When the wallet's ETH, with
   what it claims, is under the refund `R` (the login fee plus the quote's
   `minRefund`, `surcharge` and `debt`), it drafts the swap that covers the
   difference and quotes again, so a swap is priced only when it runs. A
   swap drafted stays in the batch, even when the second quote's `R` no
   longer needs it.
4. Checks the quote before signing it, else throws `QuoteOutOfBounds {field,
   quoted, bound}`:
   - `gasLimit` at most `bounds.maxGasLimit`, 2^24 (EIP-7825) by default;
   - `maxFeePerGas` at most `bounds.maxFeeMultiple` (10 by default) times the
     latest base fee plus the node's priority fee estimate, or `MIN_FEE_CAP`
     (0.1 gwei) when that is less (`feeCapOf`). A cap under 0.1 gwei limits
     nothing worth protecting, and on a chain whose base fee is a few wei the
     relayer's quote, grown over its validity, is far over ten times it;
   - `maxFeePerGas` at most `bounds.maxFeePerGas` wei, when set;
   - `minRefund` at most `gasLimit × maxFeePerGas + l1FeeBound`;
   - `surcharge`, what the relayer adds while it is behind, at most
     `bounds.feePercent` percent of `minRefund`; by default the config's
     `feePercent`, at most `FEE_PERCENT` (10). Only `bounds.feePercent`
     allows more;
   - `l1FeeBound` at most `bounds.l1Margin` (2 by default) times the chain's
     `GasPriceOracle.getL1FeeUpperBound` for the relayer's transaction of the
     quoted draft, sized as the relayer sizes it; 0 where the oracle has no
     code. The relayer quotes 1.3 times the oracle, and the client reads it
     later, so the default leaves room for the L1 fee to fall in between;
     and at most `bounds.l1Fee` wei, when set;
   - `debt` at most one batch's cost at those bounds: the gas limit bound
     times the `maxFeePerGas` bound, plus the `l1FeeBound` bound, the most a
     lost batch's gas costs. A debt also holds the value a batch fronted when
     its refund was skipped; `bounds.maxRefund` bounds the refund with it;
   - `R` at most `bounds.maxRefund`, when the page sets one. On Ethereum, the
     default gas bounds allow about 0.17 ETH a batch at a 1 gwei market, and
     as much again of debt, so a page there sets it;
   - one floor per call of the batch it signs.
5. Signs the quoted floors (`callGas`, one per call) and `R`, valid until
   `validUntil` plus the queue's wait and the inclusion window. The swap sells the token amount the quoter asks for the
   shortfall, plus `slippageBps` (100 by default) up to what the escrow holds,
   for at least the shortfall in ETH. It approves exactly that amount, which the swap spends whole, so no
   allowance is left. The surplus ETH stays in the wallet. When the token
   amount the quoter asks for is over what the escrow holds, it throws `BalanceTooLow`.
6. Relays it, posting the same body again, up to three times in all, after a
   network error or a `408` or `5xx` answer: a lost answer leaves no request
   without its id. On `GasLimitTooLow` it prices again from step 3, swap
   included, and signs once more.

It returns the request `id`, the `wallet`, `created`, `handle`, the session
`key`, `more`, the `quote`, the batch's `deadline` (Unix seconds), the claimed `tokens`
(`native` is the chain's coin), and the refund's parts: `loginFee`, `gasRefund`
(`minRefund`), `surcharge`, `debt` and `swapped` (`{token, amountIn,
ethOutMin}`). With `client` and `connected`, `waitFor` also returns `holdings`:
what the wallet holds of ETH and of each claimed token at the inclusion block,
net of the swap and the refund. The relayer drops a paid request
`receipt_lag_blocks` after its receipt: polled later, the id is
`UnknownRequest`, and `waitFor` with `client` and `connected` reads the chain
instead, settled once the wallet has code and each new key its session (at the latest
block, with no `txHashes`). While it has not, `waitFor` throws `RequestDropped`
at once: the request failed and a later one of the identity replaced it, or it
was dropped. Relay again. `waitFor` polls through network errors and `408` or
`5xx` answers until its timeout. A cancelled batch may still land, sent by
anyone, until its deadline: with `client` and `connected`, `waitFor` waits for
a block past it, then settles from the chain as above or throws `Cancelled`;
without them it throws `Cancelled` at once. `args.deadline` is the one in
`connected`.

`AlreadyConnected { wallet }`: every new key has its session there. An earlier
`connect` with these logins landed, and its answer was lost: go on with
`wallet`.

A refusal throws `RelayerError` with the HTTP `status` and the relayer's
`name`, `message` and `args`; `IdentityBusy` carries the request in flight as
`args.id`. `DeadlineTooFar` means the batch was signed to expire after
`args.max`, which `connect`'s deadline, `validUntil` plus the config's
`queueWaitSeconds` and `inclusionWindowSeconds`, does not. `SignInMissing`
means the batch is neither a login nor a session-only batch of an existing
wallet. `OnboardingClosed` (HTTP 400), its own subclass of `RelayerError`, means
the relayer opens no new wallet on this network, as on Ethereum: offer another
network, or a first transaction from an account with ETH. It comes with the
first login, as only a wallet in use can require more. An identity with a debt may still connect: the quote's `debt` is part of `R`, so the batch
repays it. `StaleProof` means the login is not newer than the account's last
removal, or than the link or login that gave it its wallet: log in again. So a
page asks for a login only once a link or a removal has landed. Two devices
that log in to a new account at once can meet it too.
`DigestSpent` means the login was used before, and `SessionExists` that a key
is in the wallet: the batch of an earlier `connect` landed in the meantime, so
the next call is `AlreadyConnected`, or the page used a login or a key twice.
`AppNotListed` means the wallet takes logins of that account from other apps
only: this page cannot connect to it until its owner lists the page's app.
`waitFor` throws on a reverted inclusion, a failure or a
cancellation. The relayer holds one request per identity: right after an
earlier one, `connect` is `IdentityBusy` until that request's row is dropped,
`receipt_lag_blocks` after its receipt.

### Holdings

`connect` reads the escrow from the chain with
`escrowHoldings(client, escrow, tokens)`. `indexerHoldings(url)` reads the
usernames-indexer's `GET /v1/escrow/node/{node}?chain=`, every page, for a
page that lists what a handle holds; it lags the chain and misses the
deposits it has not indexed.

### Approved tokens

`SWAP_ROUTES` lists them by chain id; `routes` replaces the table. A swap is
an `approve` of the router and SwapRouter02's `multicall(deadline, …)` of
`exactInputSingle` (to the router) and `unwrapWETH9(minOut, wallet)`.

All routes on Base (8453) use Uniswap v3's SwapRouter02
`0x2626664c2603336E57B271c5C0b26F421741e481`, QuoterV2
`0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` and WETH
`0x4200000000000000000000000000000000000006`.

| Token                                                   | Address                                      | Pool fee |
| ------------------------------------------------------- | -------------------------------------------- | -------- |
| USDC, issued by Circle                                  | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 0.05%    |
| USDT, bridged from Ethereum by the Base standard bridge | `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2` | 0.05%    |

Tether does not issue USDT on Base: its
[supported protocols](https://tether.to/en/supported-protocols/) leave Base
out. The Base USDT is the standard-bridge token the
[Superchain token list](https://github.com/ethereum-optimism/ethereum-optimism.github.io/blob/master/data/USDT/data.json)
names; on chain its `l1Token()` is Ethereum's USDT
`0xdAC17F958D2ee523a2206206994597C13D831ec7` and its `l2Bridge()` the
L2StandardBridge `0x4200000000000000000000000000000000000010`. Its value
rests on that bridge, not on Tether.

Sources: Uniswap's [v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments)
(router, quoter, WETH), Circle's [USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)
(USDC). The ABIs follow `IV3SwapRouter`, `IMulticallExtended` and
`IPeripheryPaymentsWithFeeExtended` of
[Uniswap/swap-router-contracts](https://github.com/Uniswap/swap-router-contracts),
and `IQuoterV2` of [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery).
The fee tiers are the ones QuoterV2 priced best for 0.001 ETH when the routes
were added. `test/swap.fork.test.ts` runs every route on a fork of
`BASE_RPC_URL` (`BASE_RPC_URL=… pnpm -C ts/packages/relayer-client test:fork`;
needs anvil), and skips without it. `test` leaves it out, and libID CI does not
run it.

## An agent's session

`agentPolicy` is a limited policy for an agent that tips handles from the
user's wallet, for `connect`'s `session`, and the grant `relaySession` sends
its batches under:

```ts
const config = await relayerConfig(relayerUrl)
const now = Number((await client.getBlock()).timestamp)
const agent = agentPolicy({
  escrow,
  now,
  relayer: config,
  maxFeePerGas: parseGwei('0.05'),
  l1Fee: parseEther('0.00001'),
  tokens: [{ token: usdc, amount: 10_000_000n }],
})
await connect({ ...login, session: { key: agentKey, policy: agent.policy } })

// Later, each batch:
const sent = await relaySession({
  relayerUrl,
  client,
  wallet,
  signer: { key: agentKey, sign: (digest) => kms.sign(digest) },
  session: agent,
  executions: [deposit],
})
```

The policy is non-admin, takes one signature, and ends 30 days after `now`
(`validUntil` overrides). Its scope allows `HandleEscrow.deposit` and
`depositToHandle`, each with at most `native` wei, `approve` with no value
on each listed token, and the refund: a plain transfer to the relayer
(`config.relayer`, selector `0x00000000`) of at most one batch's cost,

    (maxGasLimit × maxFeePerGas + l1Fee) × (100 + feePercent) / 100

`maxFeePerGas` and `l1Fee` are the agent's caps, in wei (`l1Fee` is 0 on
Ethereum); `feeCapOf(baseFee + tip)` is the fee cap `connect` holds a quote
to by default; `maxGasLimit` and `feePercent` are the config's
`sessionGasLimit`, at most 2^24, and `feePercent`, at most `FEE_PERCENT`, at
grant time unless set. Its
allowances, each a `period`, are `native` plus that refund of
`NATIVE_TOKEN`, and each token's `amount`. So each period
pays one batch at those caps. Deposits and refunds share the native allowance: tips that
spend it all leave no room for the refund until the next period, and the
agent may deposit up to `native` plus the refund in a period.

Defaults (`AGENT_DEFAULTS`): 0.01 ETH a day for deposits; a token's amount has
no default, its units being the token's.
`approve` charges its amount to the token's allowance, whatever the spender.
An approval outlives the session: after `revokeSession` or `validUntil`, the
spender can still pull what the agent last approved. To revoke an agent, also
set to 0 the allowances it granted; the wallet's `Approval` logs name the
spenders.

The escrow pulls a token deposit with `transferFrom`, which the session does
not charge. A wallet with an agent session keeps no escrow allowance beyond
what the agent approves, or the agent can deposit all of it in one batch.

Keep what `agentPolicy` returned: `relaySession` needs its `policy`, `scope`,
`refund` and `bounds`, and rebuilding it from a later config changes the scope root if
the config's `feePercent` changed. The refund leaf names the relayer's
sending key: a relayer that rotates it breaks every session's refund.

`relaySession` signs the batch below quorum (`belowQuorumHash` of
`@libid/contracts`) with the session's key alone, proves each call under the
scope (a call outside it throws), and relays `executions` followed by the
refund calls, split at the leaf's `maxValue`, which pay the quote's
`minRefund`, `surcharge` and `debt`. It checks the quote as `connect` does,
with the grant's `maxGasLimit`, `maxFeePerGas`, `l1Fee` and `feePercent` in
place of those of the caller's `bounds`, so a later config cannot raise the
surcharge. It refuses to sign a refund call over the leaf's `maxValue`, and
throws `BalanceTooLow` when the wallet's ETH is under the refund plus the
value `executions` send.

When the identity owes the relayer for a batch that did not repay, the
relayer takes only a batch that repays it: a session's repay batch, or a
connect whose refund covers the debt. It answers a quote or a
relay of any other batch `DebtOwed {debt}` (HTTP 402). On that answer, or on a quote with a
`debt`, `relaySession` relays refund calls alone instead, split at the leaf's
`maxValue`, covering the debt and their own cost, and signs nothing for the
caller's `executions`. It quotes again while the refund needs more calls than
it drafted, three quotes at most, then throws `RefundCallsUnsettled`. It
returns that request with `repay: true`; send `executions` again once it
lands.

If the repay's quote has no debt, another batch has settled it: `relaySession`
reads the wallet again and relays `executions` after all, with `repay: false`.
If the identity owes again by then, it throws a `RelayerError` named
`DebtOwed`.

The debt is the identity's, from any of its batches: a lost connect costs up to the relayer's `max_gas_limit` of gas, plus the value it
fronted. `relaySession` refuses a debt over one batch's cost at
`MAX_GAS_LIMIT` gas and the grant's fee and L1 bounds, as `QuoteOutOfBounds`,
so a lost connect can still be repaid. The session pays the debt from its
native allowance: it throws `DebtTooLarge {debt, cap}` when the debt plus the
repay's own refund is over the native allowance a period, `cap` being that
allowance less the repay's own refund. What is left of the allowance this period is the wallet's to
enforce; the relayer simulates each batch before sending it and refuses one
the wallet would revert. A debt too large for a session is repaid by a
`connect`, whose refund includes it. A grant whose refund leaf is 0
wei throws `ZeroRefundLeaf`; `agentPolicy` refuses a `maxFeePerGas`,
`maxGasLimit` or `sessionGasLimit` of 0.
`waitFor(relayerUrl, sent.id)` follows either request; it has no chain
fallback for them. After
a repay batch that fails, the relayer refuses every batch of the identity as
`RepayFailed`.

## Known limits

- Once the relayer drops a request's row, `waitFor` reads the chain, which
  cannot tell its request from another that added the same key, and reads
  `holdings` at the latest block, not the inclusion block.
- `connect` adds a session by login. It does not link a second identity to a
  wallet.

## Install

```sh
npm install @libid/relayer-client viem
```

`viem` is a peer dependency.

## Test

```sh
pnpm -C ts install
pnpm -C ts/packages/relayer-client test   # unit tests
```

The unit tests mock the chain and the relayer. No test in this repository runs
`connect` against the contracts or a real relayer.
