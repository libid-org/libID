/// Onboard a libID web wallet through the relayer: one relayed transaction
/// creates the wallet, links the identity with the genesis key as admin, binds
/// the identity privately, claims the handle's escrow into the wallet and
/// repays the relayer from it. Sign a new key in to an existing wallet the same
/// way, repaid from the wallet's ETH, and relay a limited session's batches.
/// Wire format: the README of libid-org/relayer, "HTTP API".

import {
  AUTHORIZED_MODE,
  authorizedData,
  belowQuorumHash,
  bindOperation,
  type Call,
  calls,
  DIRECT_NONCE_KEY,
  encodeOperationList,
  executeDigest,
  handleEscrowAbi,
  LINK_IDENTITY_DOMAIN,
  type SessionPolicy,
  walletFactoryAbi,
  walletRegistryAbi,
  walletSalt,
  walletTransactionData,
  webWalletAbi,
} from '@libid/contracts'
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  parseAbiParameters,
  serializeTransaction,
  zeroAddress,
  zeroHash,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import {
  type agentPolicy,
  feeCapOf,
  feePercentOf,
  MAX_GAS_LIMIT,
  NATIVE_TOKEN,
  type ScopeLeaf,
  surchargeCap,
  ZeroRefundLeaf,
} from './agent.js'
import {
  ClaimTooSmall,
  escrowHoldings,
  type Holding,
  quoteSwap,
  SWAP_ROUTES,
  type SwapPlan,
  type SwapRoute,
  shortfall,
  swapCalls,
  withSlippage,
} from './swap.js'
import { under } from './url.js'

export * from './agent.js'
export * from './swap.js'

/// `GET /v1/config`, the fields the client reads.
export type RelayerConfig = {
  chainId: number
  relayer: Address
  factory: Address
  /// The wallets' `WalletRegistry`.
  registry: Address
  inclusionWindowSeconds: number
  quoteValiditySeconds: number
  /// How long a request may wait queued: its deadline may run this much later.
  queueWaitSeconds: number
  /// The most surcharge a quote may add, in percent of `minRefund`.
  feePercent: number
  /// The most gas of a session batch, and of a repay batch.
  sessionGasLimit: number
  repayGasLimit: number
}

/// `POST /v1/quote`: sign `callGas` and a refund of at least the batch's value
/// plus `minRefund`, `surcharge` and `debt`, for a send at `gasLimit`, before
/// `validUntil` (Unix seconds).
export type Quote = {
  /// The least gas each call gets, one floor per call.
  callGas: number[]
  gasLimit: number
  maxFeePerGas: bigint
  l1FeeBound: bigint
  minRefund: bigint
  /// What the relayer adds while it is behind; 0 otherwise.
  surcharge: bigint
  /// The identity's debt; 0 when none.
  debt: bigint
  validUntil: number
}

/// What `onboard`, `signIn` and `relaySession` accept from a quote before they
/// sign its refund.
export type QuoteBounds = {
  /// The most the batch may refund the relayer, in wei, its link or login fee,
  /// surcharge and debt included. Unset, only the other bounds hold.
  maxRefund?: bigint
  /// The most `maxFeePerGas` may be, as a multiple of the latest base fee plus
  /// the node's priority fee estimate; 10 by default, at least `MIN_FEE_CAP`.
  maxFeeMultiple?: number
  /// The most `maxFeePerGas` may be, in wei. Unset, only `maxFeeMultiple` holds.
  maxFeePerGas?: bigint
  /// The most `gasLimit` may be; `MAX_GAS_LIMIT` by default.
  maxGasLimit?: number
  /// The most `surcharge` may be, in percent of `minRefund`; by default the
  /// relayer's `feePercent`, at most `FEE_PERCENT`.
  feePercent?: number
  /// The most `l1FeeBound` may be, in wei. Unset, only `l1Margin` holds.
  l1Fee?: bigint
  /// The most `l1FeeBound` may be, as a multiple of the chain's
  /// `GasPriceOracle.getL1FeeUpperBound` for the relayer's transaction; 2 by
  /// default. 0 where the oracle has no code.
  l1Margin?: number
}

/// A quote the client will not sign: its `field` is `quoted` where the client
/// allows `bound`.
export class QuoteOutOfBounds extends Error {
  override readonly name = 'QuoteOutOfBounds'
  constructor(
    readonly field:
      | 'gasLimit'
      | 'maxFeePerGas'
      | 'minRefund'
      | 'l1FeeBound'
      | 'surcharge'
      | 'debt'
      | 'refund'
      | 'callGas',
    readonly quoted: bigint,
    readonly bound: bigint,
  ) {
    super(`the quote's ${field} is ${quoted}, the client allows ${bound}`)
  }
}

/// A refusal: the HTTP status and the relayer's `{name, message, args}`.
export class RelayerError extends Error {
  constructor(
    readonly status: number,
    override readonly name: string,
    message: string,
    readonly args: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

/// The relayer sponsors no onboarding on its network.
export class OnboardingUnsponsored extends RelayerError {
  constructor(status: number, message: string, args?: Record<string, unknown>) {
    super(status, 'OnboardingUnsponsored', message, args)
  }
}

/// The genesis key, wherever it lives: `key` is its session key (an ECDSA
/// key's 20-byte address), `sign` returns its 65-byte signature of `digest`.
export type Signer = { key: Hex; sign(digest: Hex): Promise<Hex> }

/// What the ceremony's proof commits under `OPERATIONS_DOMAIN`: bind the
/// identity to `wallet`, and link it there with `key` under `policy`.
export function onboardingTransactionData(p: {
  chainId: number | bigint
  wallet: Address
  key: Hex
  policy: SessionPolicy
}): Hex {
  const link = walletTransactionData(p.chainId, p.wallet, p.wallet, p.key, p.policy)
  return encodeOperationList([
    bindOperation(p.wallet),
    { domain: LINK_IDENTITY_DOMAIN, data: link },
  ])
}

/// The wallet `factory` creates for the identity at `salt`.
export function walletAddress(
  client: PublicClient,
  factory: Address,
  platformId: Hex,
  idNode: Hex,
  salt = 0n,
): Promise<Address> {
  return client.readContract({
    address: factory,
    abi: walletFactoryAbi,
    functionName: 'walletAddress',
    args: [platformId, idNode, salt],
  })
}

export type Execution = { target: Address; value: bigint; callData: Hex }

const EXECUTIONS = parseAbiParameters('(address target, uint256 value, bytes callData)[]')

/// `executionCalldata` of an `AUTHORIZED_MODE` batch: `abi.encode(Execution[])`.
export function encodeExecutions(executions: readonly Execution[]): Hex {
  return encodeAbiParameters(EXECUTIONS, [executions])
}

export type Onboarding = {
  relayerUrl: string
  client: PublicClient
  proof: { platformId: Hex; verifierVersion: number; payload: Hex }
  idNode: Hex
  salt?: bigint
  signer: Signer
  policy: SessionPolicy
  identityRegistry: Address
  escrow: Address
  handleNode: Hex
  /// A second key the batch adds under `policy`, for the genesis identity,
  /// active from the next second.
  session?: { key: Hex; policy: SessionPolicy }
  /// Approved tokens by chain id; `SWAP_ROUTES` by default.
  routes?: Record<number, readonly SwapRoute[]>
  /// The most a swap may pay over its quote, in basis points; 100 by default.
  slippageBps?: number
  bounds?: QuoteBounds
}

/// Link, add `session` when set, bind privately, claim `tokens` into the
/// wallet, swap when `swap` is set, then repay `refund` to the relayer.
export function onboardingBatch(
  o: Pick<
    Onboarding,
    'proof' | 'idNode' | 'policy' | 'identityRegistry' | 'escrow' | 'handleNode' | 'session'
  >,
  b: { wallet: Address; fee: bigint; relayer: Address; tokens: readonly Address[] },
  refund: bigint,
  deadline: number,
  swap?: SwapPlan,
): Execution[] {
  const { platformId, verifierVersion, payload } = o.proof
  const { wallet } = b
  const swaps = swap ? swapCalls(swap, wallet, deadline) : []
  const identity = identityOf(platformId, o.idNode)
  const session = o.session
    ? [calls.webWallet.addSession(wallet, identity, o.session.key, o.session.policy)]
    : []
  return [
    calls.webWallet.linkIdentity(wallet, b.fee, platformId, verifierVersion, payload, o.policy),
    ...session,
    calls.identityRegistry.bindPrivately(
      o.identityRegistry,
      0n,
      platformId,
      verifierVersion,
      payload,
      0n,
      zeroAddress,
    ),
    calls.handleEscrow.claim(o.escrow, o.handleNode, b.tokens, wallet),
    ...swaps,
    { to: b.relayer, value: refund, data: '0x' as Hex },
  ].map(execution)
}

/// The wallet's id of a linked identity: `identityOf` of `WalletStorage.sol`.
function identityOf(platformId: Hex, idNode: Hex): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [platformId, idNode]),
  )
}

function execution(c: Call): Execution {
  return { target: c.to, value: c.value ?? 0n, callData: c.data }
}

/// `GET /v1/config`: among others, the factory `walletAddress` reads.
export async function relayerConfig(relayerUrl: string): Promise<RelayerConfig> {
  return (await relayerHttp(relayerUrl)('GET', '/v1/config')) as RelayerConfig
}

/// A relayed onboarding: the request, the wallet, the quote it was signed
/// under, and what the refund is made of.
export type Onboarded = {
  id: Hex
  wallet: Address
  /// The genesis session key, admin once the onboarding lands.
  key: Hex
  /// `Onboarding.session`'s key.
  session?: Hex
  quote: Quote
  /// The batch's deadline, in Unix seconds: until then it may still land.
  deadline: number
  /// `HandleEscrow.NATIVE`, the chain's coin among `tokens`.
  native: Address
  /// The tokens the batch claims into the wallet.
  tokens: Address[]
  linkFee: bigint
  gasRefund: bigint
  surcharge: bigint
  debt: bigint
  /// Each swap's tokens in, and the least ETH it must return.
  swapped: { token: Address; amountIn: bigint; ethOutMin: bigint }[]
}

/// Quote, sign and relay the onboarding. Returns the request's id, the wallet,
/// and the quote it was signed under; `waitFor` follows it on chain. Throws
/// `ClaimTooSmall` when the holdings cannot repay the relayer, and
/// `QuoteOutOfBounds`, before signing, for a quote outside `bounds`.
export async function onboard(o: Onboarding): Promise<Onboarded> {
  const http = relayerHttp(o.relayerUrl)
  const { config, chainId } = await sameChain(o)
  const { platformId, verifierVersion, payload } = o.proof
  const salt = o.salt ?? 0n
  const [wallet, [, version], fee, block, coin] = await Promise.all([
    walletAddress(o.client, config.factory, platformId, o.idNode, salt),
    o.client.readContract({
      address: config.factory,
      abi: walletFactoryAbi,
      functionName: 'latest',
    }),
    o.client.readContract({
      address: config.registry,
      abi: walletRegistryAbi,
      functionName: 'quoteFor',
      args: [platformId, verifierVersion, payload],
    }),
    o.client.getBlock(),
    o.client.readContract({ address: o.escrow, abi: handleEscrowAbi, functionName: 'NATIVE' }),
  ])
  const routes = (o.routes ?? SWAP_ROUTES)[chainId] ?? []
  // From the chain: an indexer misses the deposits it has not indexed.
  const candidates = [coin, ...routes.map((r) => r.token)]
  const holdings = await escrowHoldings(o.client, o.escrow, candidates)(o.handleNode, chainId)
  const heldOf = (token: Address) =>
    holdings.find((h) => isAddressEqual(h.token, token) && h.amount > 0n)?.amount ?? 0n
  const eth = heldOf(coin)
  // Every approved token held is claimed; the one worth the most ETH to the
  // quoter pays the swap, valued only once one is needed.
  const approved = routes
    .map((route) => ({ route, held: heldOf(route.token) }))
    .filter((r) => r.held > 0n)
  const value = async () => {
    const valued = approved.map(async (r) => ({
      ...r,
      worth: await quoteSwap(o.client, r.route, { in: r.held }),
    }))
    const worth = (await Promise.all(valued)).filter((r) => r.worth > 0n)
    return worth.sort((x, y) => (y.worth > x.worth ? 1 : -1))[0]
  }
  let valued: ReturnType<typeof value> | undefined
  const claimed = [...(eth > 0n ? [coin] : []), ...approved.map((r) => r.route.token)]
  if (claimed.length === 0) throw new ClaimTooSmall(0n, fee)
  const b = { wallet, fee, relayer: config.relayer, tokens: claimed }

  const at = Number(block.timestamp)
  // A wallet not yet created signs at nonce 0 under the domain salt of epoch 0.
  const authorize = async (
    refund: bigint,
    callGas: readonly number[] | undefined,
    deadline: number,
    signer: Signer,
    swap?: SwapPlan,
  ) => {
    const batch = onboardingBatch(o, b, refund, deadline, swap)
    const message = { value: fee, at, nonce: 0n, deadline, callGas }
    const domain = { chainId, wallet, version, salt: walletSalt(zeroHash, 0) }
    return authorized(batch, message, domain, o.signer.key, signer)
  }
  const create = { platformId, idNode: o.idNode, salt: salt.toString() }
  const quoteDraft = await quoter(
    { ...o, http, chainId, block, fee, feePercent: config.feePercent, body: { wallet, create } },
    (data) => ({
      to: config.factory,
      data: encodeFunctionData({
        abi: walletFactoryAbi,
        functionName: 'createAndExecute',
        args: [platformId, o.idNode, salt, AUTHORIZED_MODE, data],
      }),
    }),
  )
  // The draft: well-formed, at zero floors, signed by a throwaway key under the real
  // key bytes.
  const quoted = async (swap?: SwapPlan) =>
    quoteDraft(await authorize(0n, undefined, at + DRAFT_SECONDS, throwaway(), swap))
  // The swap of the best token that returns at least what the claimed ETH lacks.
  const planned = async (refund: bigint): Promise<SwapPlan | undefined> => {
    const minOut = shortfall(refund, eth)
    if (minOut === 0n) return undefined
    valued ??= value()
    const best = await valued
    if (!best) throw new ClaimTooSmall(eth, refund)
    const quotedIn = await quoteSwap(o.client, best.route, { out: minOut })
    if (quotedIn > best.held) throw new ClaimTooSmall(eth + best.worth, refund)
    // The slippage bound, at most all it holds; `minOut` still bounds the price.
    let amountIn = withSlippage(quotedIn, o.slippageBps ?? 100)
    if (amountIn > best.held) amountIn = best.held
    return { route: best.route, amountIn, minOut }
  }
  // A quote, and the swap its refund needs. Quoted without a swap first; a
  // shortfall drafts the swap and quotes again, so only a needed swap is priced.
  // A swap drafted stays, so the batch keeps the calls its quote priced.
  const priced = async () => {
    let quote = await quoted()
    let swap = await planned(refundOf(fee, quote))
    if (swap) {
      quote = await quoted(swap)
      swap = (await planned(refundOf(fee, quote))) ?? swap
    }
    return { quote, swap }
  }
  return relayed(priced, async ({ quote, swap }) => {
    const deadline = deadlineOf(config, quote)
    const data = await authorize(refundOf(fee, quote), quote.callGas, deadline, o.signer, swap)
    const id = await postRelay(http, { wallet, create, data, gasLimit: quote.gasLimit })
    return {
      id,
      wallet,
      key: o.signer.key,
      session: o.session?.key,
      quote,
      deadline,
      native: coin,
      tokens: claimed,
      linkFee: fee,
      gasRefund: quote.minRefund,
      surcharge: quote.surcharge,
      debt: quote.debt,
      swapped: swap
        ? [{ token: swap.route.token, amountIn: swap.amountIn, ethOutMin: swap.minOut }]
        : [],
    }
  })
}

/// What a login's proof commits under `ADD_SESSION_DOMAIN`, not an operation
/// list: add `key` to `wallet` under `policy`, sent by the wallet's own batch.
export function signInTransactionData(p: {
  chainId: number | bigint
  wallet: Address
  key: Hex
  policy: SessionPolicy
}): Hex {
  return walletTransactionData(p.chainId, p.wallet, p.wallet, p.key, p.policy)
}

export type SignIn = {
  relayerUrl: string
  client: PublicClient
  wallet: Address
  proof: { platformId: Hex; verifierVersion: number; payload: Hex }
  /// The new key, the batch's only signer.
  signer: Signer
  policy: SessionPolicy
  bounds?: QuoteBounds
}

/// The wallet's login of the new key at the head, so the key signs the batch,
/// then `refund` to the relayer.
export function signInBatch(
  o: Pick<SignIn, 'proof' | 'policy'>,
  b: { wallet: Address; fee: bigint; relayer: Address },
  refund: bigint,
): Execution[] {
  const { platformId, verifierVersion, payload } = o.proof
  return [
    calls.webWallet.addSessionByLogin(
      b.wallet,
      b.fee,
      platformId,
      verifierVersion,
      payload,
      o.policy,
    ),
    { to: b.relayer, value: refund, data: '0x' as Hex },
  ].map(execution)
}

/// The wallet's ETH cannot pay the batch's value and repay the relayer: `held`
/// and `required` in wei.
export class BalanceTooLow extends Error {
  override readonly name = 'BalanceTooLow'
  constructor(
    readonly held: bigint,
    readonly required: bigint,
  ) {
    super(`the wallet holds ${held} wei, the batch needs ${required}`)
  }
}

/// A debt over what a session's repay may pay, `cap`: its native allowance a
/// period less the repay's own refund. Both in wei.
export class DebtTooLarge extends Error {
  override readonly name = 'DebtTooLarge'
  constructor(
    readonly debt: bigint,
    readonly cap: bigint,
  ) {
    super(
      `the identity owes ${debt} wei, the session may repay ${cap}: a sign-in carrying the debt in its refund must repay it`,
    )
  }
}

/// The refund calls a batch needs kept growing as it was quoted again.
export class RefundCallsUnsettled extends Error {
  override readonly name = 'RefundCallsUnsettled'
  constructor(
    readonly drafted: number,
    readonly needed: number,
  ) {
    super(`drafted ${drafted} refund calls, the quote needs ${needed}`)
  }
}

/// A relayed sign-in: the request, the quote it was signed under, and the
/// refund's parts, `loginFee` and `gasRefund`.
export type SignedIn = {
  id: Hex
  wallet: Address
  /// The new session key.
  key: Hex
  quote: Quote
  /// The batch's deadline, in Unix seconds: until then it may still land.
  deadline: number
  loginFee: bigint
  gasRefund: bigint
  surcharge: bigint
  debt: bigint
}

/// Quote, sign with the new key alone and relay the sign-in; `waitFor` with
/// `signedIn` follows it. Its refund carries the identity's debt, so it repays
/// one. Throws `BalanceTooLow`, before relaying, when the
/// wallet's ETH is under the refund, and `QuoteOutOfBounds`, before signing, for
/// a quote outside `bounds`.
export async function signIn(o: SignIn): Promise<SignedIn> {
  const http = relayerHttp(o.relayerUrl)
  const { config, chainId } = await sameChain(o)
  const { wallet } = o
  const { platformId, verifierVersion, payload } = o.proof
  const [fee, { block, at, domain, nonce, held }] = await Promise.all([
    o.client.readContract({
      address: config.registry,
      abi: walletRegistryAbi,
      functionName: 'quoteFor',
      args: [platformId, verifierVersion, payload],
    }),
    walletState(o.client, chainId, wallet),
  ])
  const b = { wallet, fee, relayer: config.relayer }
  const authorize = (
    refund: bigint,
    callGas: readonly number[] | undefined,
    deadline: number,
    signer: Signer,
  ) => {
    const message = { value: fee, at, nonce, deadline, callGas }
    return authorized(signInBatch(o, b, refund), message, domain, o.signer.key, signer)
  }
  const { feePercent } = config
  const quoteDraft = await quoter(
    { ...o, http, chainId, block, fee, feePercent, body: { wallet } },
    executeOn(wallet),
  )
  const quoted = async () =>
    quoteDraft(await authorize(0n, undefined, at + DRAFT_SECONDS, throwaway()))
  return relayed(quoted, async (quote) => {
    const refund = refundOf(fee, quote)
    if (held < refund) throw new BalanceTooLow(held, refund)
    const deadline = deadlineOf(config, quote)
    const data = await authorize(refund, quote.callGas, deadline, o.signer)
    const id = await postRelay(http, { wallet, data, gasLimit: quote.gasLimit })
    return {
      id,
      wallet,
      key: o.signer.key,
      quote,
      deadline,
      loginFee: fee,
      gasRefund: quote.minRefund,
      surcharge: quote.surcharge,
      debt: quote.debt,
    }
  })
}

/// What `agentPolicy` granted a limited session.
export type SessionGrant = Pick<
  ReturnType<typeof agentPolicy>,
  'policy' | 'scope' | 'refund' | 'bounds'
>

export type SessionBatch = {
  relayerUrl: string
  client: PublicClient
  wallet: Address
  /// The session's key, the batch's only signer.
  signer: Signer
  session: SessionGrant
  executions: readonly Execution[]
  /// The session's own bounds override these field by field.
  bounds?: QuoteBounds
}

/// A relayed session batch: the request, the quote it was signed under, and
/// the calls signed, refunds included.
export type SessionRelayed = {
  id: Hex
  wallet: Address
  key: Hex
  quote: Quote
  /// The batch's deadline, in Unix seconds: until then it may still land.
  deadline: number
  executions: Execution[]
  /// The identity owed a debt: this request repays it, and the caller's
  /// executions were not sent.
  repay: boolean
}

/// Quote, sign below quorum with the session's key alone and relay
/// `executions`, then refunds of the quote split at the refund leaf's
/// `maxValue`. When the quote has a debt, or the relay is `DebtOwed`, relays the
/// repay batch instead: refunds alone, covering the debt and their own cost. If
/// that quote has no debt left, relays `executions` after all, and a debt by then
/// throws `DebtOwed`.
/// Throws `QuoteOutOfBounds`, before signing, for a quote outside the session's
/// bounds, a debt over one batch's cost at `MAX_GAS_LIMIT` or a refund call
/// over the leaf; `DebtTooLarge` for a debt that, with
/// the repay's own refund, is over the grant's native allowance a period;
/// `ZeroRefundLeaf` for a leaf of 0 wei; and `BalanceTooLow`, before relaying.
export async function relaySession(o: SessionBatch): Promise<SessionRelayed> {
  const http = relayerHttp(o.relayerUrl)
  const { config, chainId } = await sameChain(o)
  const { wallet, session } = o
  const leaf = session.refund
  if (!isAddressEqual(leaf.target, config.relayer)) {
    throw new Error(`the session refunds ${leaf.target}, the relayer is ${config.relayer}`)
  }
  if (leaf.maxValue <= 0n) throw new ZeroRefundLeaf('maxValue')
  let state = await walletState(o.client, chainId, wallet)
  const authorize = (
    batch: Execution[],
    callGas: readonly number[] | undefined,
    deadline: number,
    signer: Signer,
  ) => {
    const { at, domain, nonce } = state
    for (const e of batch) {
      if (isRefund(e, leaf) && e.value > leaf.maxValue) {
        throw new QuoteOutOfBounds('refund', e.value, leaf.maxValue)
      }
    }
    const message = { value: 0n, at, nonce, deadline, callGas }
    return authorized(batch, message, domain, o.signer.key, signer, session.scope)
  }
  const bounds = { ...o.bounds, ...session.bounds }
  const { block } = state
  const q = { ...o, bounds, http, chainId, block, fee: 0n, feePercent: config.feePercent }
  const allowance =
    session.policy.rules.allowances.find((a) => isAddressEqual(a.token, NATIVE_TOKEN))?.amount ?? 0n
  const quoteDraft = await quoter({ ...q, body: { wallet }, allowance }, executeOn(wallet))
  // Quotes `head` with one refund call, and again with as many as its refund
  // needs. A repay carries a debt, and nothing else does.
  const priced = (head: readonly Execution[], repay: boolean) => async () => {
    const screen = (quote: Quote) => {
      if (repay && quote.debt === 0n) throw new Settled()
      if (repay || quote.debt === 0n) return
      const args = { debt: `${quote.debt}` }
      throw new RelayerError(402, 'DebtOwed', 'the identity owes a debt', args)
    }
    let n = 1
    for (let round = 1; ; round++) {
      const batch = [...head, ...refunds(leaf, 0n, n)]
      const draft = await authorize(batch, undefined, state.at + DRAFT_SECONDS, throwaway())
      const quote = await quoteDraft(draft, screen)
      const needed = refundCalls(leaf, refundOf(0n, quote))
      if (needed <= n) return { quote, n }
      if (round === REDRAFTS) throw new RefundCallsUnsettled(n, needed)
      n = needed
    }
  }
  const send = async (head: readonly Execution[], repay: boolean, quote: Quote, n: number) => {
    const refund = refundOf(0n, quote)
    const required = head.reduce((sum, e) => sum + e.value, refund)
    if (state.held < required) throw new BalanceTooLow(state.held, required)
    const batch = [...head, ...refunds(leaf, refund, n)]
    const deadline = deadlineOf(config, quote)
    const data = await authorize(batch, quote.callGas, deadline, o.signer)
    const id = await postRelay(http, { wallet, data, gasLimit: quote.gasLimit })
    return { id, wallet, key: o.signer.key, quote, deadline, executions: batch, repay }
  }
  const relay = (head: readonly Execution[], repay: boolean) =>
    relayed(priced(head, repay), (p) => send(head, repay, p.quote, p.n))
  try {
    return await relay(o.executions, false)
  } catch (e) {
    if (!(e instanceof RelayerError) || e.name !== 'DebtOwed') throw e
  }
  try {
    return await relay([], true)
  } catch (e) {
    if (!(e instanceof Settled)) throw e
  }
  // The batch that settled the debt may be this wallet's, its nonce now used.
  state = await walletState(o.client, chainId, wallet)
  return relay(o.executions, false)
}

/// The most quotes of one batch while its refund calls grow.
const REDRAFTS = 3

/// How long after the chain's time a draft's deadline is.
const DRAFT_SECONDS = 3600

/// The latest a batch signed under `quote` may land: the quote's validity, then
/// the queue's wait and the inclusion window.
function deadlineOf(config: RelayerConfig, quote: Quote): number {
  return quote.validUntil + config.queueWaitSeconds + config.inclusionWindowSeconds
}

/// The latest block and its time, and an existing wallet's EIP-712 domain,
/// direct nonce and ETH.
async function walletState(client: PublicClient, chainId: number, wallet: Address) {
  const read = { address: wallet, abi: webWalletAbi } as const
  const [block, [, , version, , , salt], nonce, held] = await Promise.all([
    client.getBlock(),
    client.readContract({ ...read, functionName: 'eip712Domain' }),
    client.readContract({ ...read, functionName: 'getNonce', args: [DIRECT_NONCE_KEY] }),
    client.getBalance({ address: wallet }),
  ])
  const domain = { chainId, wallet, version: BigInt(version), salt }
  return { block, at: Number(block.timestamp), domain, nonce, held }
}

/// A repay's quote with no debt left to repay.
class Settled extends Error {}

/// A plain transfer to the refund leaf's target.
function isRefund(e: Execution, leaf: ScopeLeaf): boolean {
  return isAddressEqual(e.target, leaf.target) && e.callData === '0x'
}

/// How many refund calls of at most `leaf.maxValue` pay `amount`; at least one.
function refundCalls(leaf: ScopeLeaf, amount: bigint): number {
  return Math.max(1, Number((amount + leaf.maxValue - 1n) / leaf.maxValue))
}

/// `n` refund calls paying `amount`, each at most `leaf.maxValue` but the last.
function refunds(leaf: ScopeLeaf, amount: bigint, n: number): Execution[] {
  return Array.from({ length: n }, (_, i) => {
    const rest = amount - BigInt(i) * leaf.maxValue
    const value = rest <= 0n ? 0n : i === n - 1 || rest < leaf.maxValue ? rest : leaf.maxValue
    return { target: leaf.target, value, callData: '0x' as Hex }
  })
}

/// What a batch of `value` refunds the relayer under `quote`.
function refundOf(value: bigint, quote: Quote): bigint {
  return value + quote.minRefund + quote.surcharge + quote.debt
}

/// The relayer's call of a wallet's own batch.
function executeOn(wallet: Address) {
  return (data: Hex) => ({
    to: wallet,
    data: encodeFunctionData({
      abi: webWalletAbi,
      functionName: 'execute',
      args: [AUTHORIZED_MODE, data],
    }),
  })
}

/// `send` of what `price` priced; on `GasLimitTooLow`, `send` once more of a new price.
async function relayed<P, R>(price: () => Promise<P>, send: (priced: P) => Promise<R>): Promise<R> {
  const first = await price()
  try {
    return await send(first)
  } catch (e) {
    if (!(e instanceof RelayerError) || e.name !== 'GasLimitTooLow') throw e
    return send(await price())
  }
}

/// Posts a draft to `/v1/quote` and returns its quote, refusing one outside
/// `q.bounds`, or `screen`'s, before anything is signed. `outer` is the
/// relayer's call of a batch's data, whose L1 fee the bound prices.
async function quoter(
  q: QuoteLimits & {
    client: PublicClient
    http: ReturnType<typeof relayerHttp>
    chainId: number
    block: { baseFeePerGas: bigint | null }
    body: Record<string, unknown>
  },
  outer: (data: Hex) => { to: Address; data: Hex },
) {
  const tip = await q.client.estimateMaxPriorityFeePerGas()
  const market = (q.block.baseFeePerGas ?? 0n) + tip
  return async (draft: Hex, screen?: (quote: Quote) => void): Promise<Quote> => {
    const quote = parseQuote(await q.http('POST', '/v1/quote', { ...q.body, data: draft }))
    screen?.(quote)
    const call = { ...outer(draft), value: q.fee }
    const l1 = await l1Cap(q.client, q.chainId, call, quote.gasLimit, q.bounds)
    checkQuote(quote, q, market, l1)
    return quote
  }
}

/// The relayer's config, once the client is on its chain.
async function sameChain(o: { relayerUrl: string; client: PublicClient }) {
  const config = await relayerConfig(o.relayerUrl)
  const chainId = await o.client.getChainId()
  if (chainId !== config.chainId) {
    throw new Error(`the client is on chain ${chainId}, the relayer on ${config.chainId}`)
  }
  return { config, chainId }
}

/// `execute(AUTHORIZED_MODE, data)`'s data for `batch`, `signer` signing as
/// `key`; without `callGas`, at a zero floor per call. With `below`, signed
/// below quorum, each call proved by that scope.
async function authorized(
  batch: Execution[],
  m: { value: bigint; at: number; nonce: bigint; deadline: number; callGas?: readonly number[] },
  d: { chainId: number; wallet: Address; version: bigint; salt: Hex },
  key: Hex,
  signer: Signer,
  below?: SessionGrant['scope'],
): Promise<Hex> {
  if (m.callGas && m.callGas.length !== batch.length) {
    throw new QuoteOutOfBounds('callGas', BigInt(m.callGas.length), BigInt(batch.length))
  }
  const message = {
    ...m,
    executionCalldata: encodeExecutions(batch),
    callGas: m.callGas ? m.callGas.map(BigInt) : batch.map(() => 0n),
  }
  const digest = executeDigest(message, d.chainId, d.wallet, d.version, d.salt)
  const hash = below ? belowQuorumHash(digest, m.at, key) : digest
  const signatures = [{ key, signature: await signer.sign(hash) }]
  const calls = below ? below.calls(batch) : []
  return authorizedData(message, { signatures, calls, domainProof: [], paymasterProof: [] })
}

type WaitOptions = {
  intervalMs?: number
  timeoutMs?: number
  client?: PublicClient
  onboarded?: Pick<Onboarded, 'wallet' | 'key' | 'session' | 'native' | 'tokens' | 'deadline'>
  signedIn?: Pick<SignedIn, 'wallet' | 'key' | 'deadline'>
}

/// `GET /v1/relay/{id}` every `intervalMs` until the request settles, through
/// network errors, `408` and `5xx` answers, for at most `timeoutMs` in all:
/// past it, an unanswered request is aborted and it throws. A failure and a
/// cancellation throw; so does an inclusion that reverted, unless the chain
/// shows it landed anyway, as below for a dropped request. With `client` and
/// an onboarding, also what the new wallet holds of its claimed tokens at the
/// inclusion block: what it received, net of the swap and the refund.
/// A request the relayer dropped, past its receipt's lag, is `UnknownRequest`:
/// with `client` and an onboarding the chain answers instead, settled once the
/// wallet has code and the genesis key is its admin session, at the latest
/// block, with no hashes; otherwise it throws `RequestDropped` at once.
/// A cancelled batch may still land, sent by anyone, until its deadline: with
/// `client` and an onboarding the chain answers once a block is past it;
/// otherwise `Cancelled` throws at once, its `args.deadline` the onboarding's.
/// With `signedIn` in place of an onboarding, the chain settles it once the new
/// key has a login's session, and `received` is empty.
export async function waitFor(
  relayerUrl: string,
  id: Hex,
  options: WaitOptions = {},
): Promise<{ txHashes: Hex[]; blockNumber: number; received: Holding[] }> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Past the timer's 2^31 - 1 ms limit, the polling loop's own deadline applies.
  const expiry = new Promise<never>((_, reject) => {
    if (timeoutMs <= MAX_TIMER_MS)
      timer = setTimeout(() => reject(timedOut(id, timeoutMs)), timeoutMs)
  })
  const settling = settle(relayerUrl, id, { ...options, timeoutMs }, stop.signal)
  settling.catch(() => {})
  try {
    return await Promise.race([settling, expiry])
  } finally {
    clearTimeout(timer)
    stop.abort()
  }
}

/// [`waitFor`]'s polling, its requests aborted by `signal`.
async function settle(
  relayerUrl: string,
  id: Hex,
  { intervalMs = 500, timeoutMs = 120_000, client, onboarded, signedIn }: WaitOptions,
  signal: AbortSignal,
): Promise<{ txHashes: Hex[]; blockNumber: number; received: Holding[] }> {
  const http = relayerHttp(relayerUrl, signal)
  const landing = onboarded ?? signedIn
  const landed = async (): Promise<RelayStatus | undefined> => {
    if (!client || !landing) return undefined
    const extra: Settles[] = onboarded?.session
      ? [[onboarded.session, (s) => s.identity !== zeroHash]]
      : []
    const sessions: Settles[] = onboarded
      ? [[onboarded.key, (s) => s.admin], ...extra]
      : [[landing.key, (s) => s.byProof]]
    const at = await landedAt(client, landing.wallet, sessions)
    return at === undefined ? undefined : { status: 'included', txHashes: [], blockNumber: at }
  }
  const pause = () => new Promise((r) => setTimeout(r, intervalMs))
  const reach = async (block: bigint, end: number) => {
    while (client && landing && (await client.getBlockNumber()) < block) {
      if (Date.now() >= end) throw timedOut(id, timeoutMs)
      await pause()
    }
  }
  for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
    const s = await (http('GET', `/v1/relay/${id}`) as Promise<RelayStatus>).catch(
      async (e): Promise<RelayStatus | undefined> => {
        if (transient(e)) return undefined
        const unknown = e instanceof RelayerError && e.name === 'UnknownRequest'
        if (!unknown || !client || !landing) throw e
        const settled = await landed()
        if (!settled) throw dropped(id)
        return settled
      },
    )
    if (!s) {
      await pause()
      continue
    }
    if (s.status === 'cancelled') {
      const deadline = landing?.deadline
      const cancelled = () =>
        new RelayerError(200, 'Cancelled', 'the relayer cancelled it', { deadline })
      if (!client || deadline === undefined) throw cancelled()
      while (Number((await client.getBlock()).timestamp) <= deadline) {
        if (Date.now() >= end) throw timedOut(id, timeoutMs)
        await pause()
      }
      const settled = await landed()
      if (!settled) throw cancelled()
      return included(settled, end)
    }
    if (s.status === 'included' && !s.reverted) return included(s, end)
    if (s.status === 'included') {
      // Anyone may send a copy of the signed batch; the relayer's reverts once one landed,
      // at or before its block, which the client's chain must reach first.
      await reach(BigInt(s.blockNumber as number), end)
      const settled = await landed()
      if (!settled) throw new RelayerError(200, 'Reverted', 'the batch reverted')
      return included(settled, end)
    }
    if (s.status === 'failed') throw refusal(200, s.error)
    await pause()
  }
  throw timedOut(id, timeoutMs)

  // The balances are read at the batch's block, which the client's chain must reach first.
  async function included(s: RelayStatus, end: number) {
    const blockNumber = s.blockNumber as number
    if (client && onboarded) await reach(BigInt(blockNumber), end)
    const received =
      client && onboarded ? await balances(client, onboarded, BigInt(blockNumber)) : []
    return { txHashes: s.txHashes, blockNumber, received }
  }
}

/// The longest delay `setTimeout` keeps; a longer one fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1

function timedOut(id: Hex, timeoutMs: number): Error {
  return new Error(`request ${id} did not settle in ${timeoutMs} ms`)
}

/// A network error, or a `408` or `5xx` answer: the same request may succeed again.
function transient(e: unknown): boolean {
  if (!(e instanceof RelayerError)) return e instanceof TypeError
  return e.status === 408 || e.status >= 500
}

/// How often, and how far apart, the same relay is posted.
const POSTS = 3
const REPOST_MS = 1_000

/// Posts `body` to `/v1/relay`, again while it fails [`transient`]ly, at most
/// `POSTS` times in all; the request's id.
async function postRelay(http: ReturnType<typeof relayerHttp>, body: object): Promise<Hex> {
  for (let n = 1; ; n++) {
    try {
      return ((await http('POST', '/v1/relay', body)) as { id: Hex }).id
    } catch (e) {
      if (n >= POSTS || !transient(e)) throw e
      await new Promise((r) => setTimeout(r, REPOST_MS))
    }
  }
}

type Session = { identity: Hex; admin: boolean; byProof: boolean }
/// A key, and when its session counts as landed.
type Settles = [Hex, (session: Session) => boolean]

/// The latest block once `wallet` has code and each key's session settles.
async function landedAt(
  client: PublicClient,
  wallet: Address,
  sessions: Settles[],
): Promise<number | undefined> {
  const blockNumber = await client.getBlockNumber()
  const code = await client.getCode({ address: wallet, blockNumber })
  if (!code || code === '0x') return undefined
  const read = { address: wallet, abi: webWalletAbi, functionName: 'sessionOf' } as const
  const of = (key: Hex) => client.readContract({ ...read, args: [key], blockNumber })
  const settled = await Promise.all(sessions.map(async ([key, settles]) => settles(await of(key))))
  return settled.every(Boolean) ? Number(blockNumber) : undefined
}

/// `wallet`'s balance of ETH (`native`) and of each of `tokens` at `blockNumber`.
function balances(
  client: PublicClient,
  { wallet, native, tokens }: Pick<Onboarded, 'wallet' | 'native' | 'tokens'>,
  blockNumber: bigint,
): Promise<Holding[]> {
  const of = (token: Address) =>
    isAddressEqual(token, native)
      ? client.getBalance({ address: wallet, blockNumber })
      : client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [wallet],
          blockNumber,
        })
  const all = [native, ...tokens.filter((t) => !isAddressEqual(t, native))]
  return Promise.all(all.map(async (token) => ({ token, amount: await of(token) })))
}

type RelayStatus = {
  status: 'queued' | 'sent' | 'included' | 'cancelled' | 'failed'
  txHashes: Hex[]
  blockNumber?: number
  reverted?: boolean
  error?: unknown
}

/// A request the relayer no longer holds, its wallet not onboarded.
function dropped(id: Hex): RelayerError {
  const why = 'it failed and a later request of the identity replaced it, or it was dropped'
  return new RelayerError(
    404,
    'RequestDropped',
    `request ${id} is gone and the wallet is not onboarded: ${why}`,
  )
}

function throwaway(): Signer {
  const account = privateKeyToAccount(generatePrivateKey())
  return { key: account.address, sign: (hash) => account.sign({ hash }) }
}

/// OP Stack's `GasPriceOracle` predeploy.
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F'
const gasPriceOracleAbi = parseAbi([
  'function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)',
])

/// `bounds.l1Margin` times the oracle's L1 fee bound for the relayer's `call` at
/// `gasLimit`, sized at the largest nonce and fees as the relayer sizes it; 0
/// where the oracle has no code.
async function l1Cap(
  client: PublicClient,
  chainId: number,
  call: { to: Address; value: bigint; data: Hex },
  gasLimit: number,
  bounds: QuoteBounds = {},
): Promise<bigint> {
  const code = await client.getCode({ address: GAS_PRICE_ORACLE })
  if (!code || code === '0x') return 0n
  const most = 2n ** 128n - 1n
  const unsigned = serializeTransaction({
    type: 'eip1559',
    chainId,
    nonce: Number.MAX_SAFE_INTEGER,
    maxFeePerGas: most,
    maxPriorityFeePerGas: most,
    gas: BigInt(gasLimit),
    ...call,
  })
  // The relayer sizes at nonce 2^64 - 1, one byte longer than a safe integer.
  const size = BigInt((unsigned.length - 2) / 2 + 1)
  const bound = await client.readContract({
    address: GAS_PRICE_ORACLE,
    abi: gasPriceOracleAbi,
    functionName: 'getL1FeeUpperBound',
    args: [size],
  })
  return (bound * BigInt(Math.round((bounds.l1Margin ?? 2) * 100))) / 100n
}

/// What `checkQuote` holds a quote to: the batch's `fee`, the relayer's
/// `feePercent`, the caller's `bounds` and, for a session, its native
/// `allowance` a period, which also bounds a debt.
type QuoteLimits = {
  fee: bigint
  feePercent: number
  bounds?: QuoteBounds
  allowance?: bigint
}

/// Refuses a quote outside what a relayer may ask for: a gas limit, fee or L1
/// bound over `bounds`, over the fee cap at the `market` fee (`feeCapOf`), or
/// over the oracle's `l1`; a `minRefund` over what its gas, fee and L1 bound price; a
/// surcharge over the surcharge bound (`feePercentOf`) of `minRefund`; a debt
/// over one batch's cost at those bounds, a session's at `MAX_GAS_LIMIT`, or
/// with `allowance`, a debt that with the quote's own refund is over it, as
/// `DebtTooLarge`; or a refund with `fee` over `bounds.maxRefund`.
function checkQuote(quote: Quote, limits: QuoteLimits, market: bigint, l1: bigint) {
  const { fee, feePercent, bounds = {}, allowance } = limits
  const over = (field: QuoteOutOfBounds['field'], quoted: bigint, bound: bigint) => {
    if (quoted > bound) throw new QuoteOutOfBounds(field, quoted, bound)
  }
  const least = (bound: bigint, set?: bigint) => (set !== undefined && set < bound ? set : bound)
  const maxGasLimit = BigInt(bounds.maxGasLimit ?? MAX_GAS_LIMIT)
  const maxFeePerGas = least(feeCapOf(market, bounds.maxFeeMultiple), bounds.maxFeePerGas)
  const l1Fee = least(l1, bounds.l1Fee)
  const gasLimit = BigInt(quote.gasLimit)
  over('gasLimit', gasLimit, maxGasLimit)
  over('maxFeePerGas', quote.maxFeePerGas, maxFeePerGas)
  over('minRefund', quote.minRefund, gasLimit * quote.maxFeePerGas + quote.l1FeeBound)
  over('l1FeeBound', quote.l1FeeBound, l1Fee)
  const ceiling = surchargeCap(quote.minRefund, feePercentOf(feePercent, bounds.feePercent))
  over('surcharge', quote.surcharge, ceiling)
  // A session's debt may be a lost onboarding's, over the grant's gas.
  const batchGas = allowance === undefined ? maxGasLimit : BigInt(MAX_GAS_LIMIT)
  over('debt', quote.debt, batchGas * maxFeePerGas + l1Fee)
  if (allowance !== undefined && quote.debt > 0n) {
    const cap = allowance - quote.minRefund - quote.surcharge
    if (quote.debt > cap) throw new DebtTooLarge(quote.debt, cap)
  }
  if (bounds.maxRefund !== undefined) over('refund', refundOf(fee, quote), bounds.maxRefund)
}

function parseQuote(q: unknown): Quote {
  const r = q as Record<string, string | number> & { callGas: number[] }
  return {
    callGas: r.callGas.map(Number),
    gasLimit: Number(r.gasLimit),
    maxFeePerGas: BigInt(r.maxFeePerGas),
    l1FeeBound: BigInt(r.l1FeeBound),
    minRefund: BigInt(r.minRefund),
    surcharge: BigInt(r.surcharge),
    debt: BigInt(r.debt),
    validUntil: Number(r.validUntil),
  }
}

/// A refusal body's `{name, message, args?}` as a `RelayerError`.
export function refusal(status: number, error: unknown): RelayerError {
  const e = (error ?? {}) as { name?: string; message?: string; args?: Record<string, unknown> }
  const message = e.message ?? `HTTP ${status}`
  if (e.name === 'OnboardingUnsponsored') return new OnboardingUnsponsored(status, message, e.args)
  return new RelayerError(status, e.name ?? 'Unknown', message, e.args)
}

/// JSON over `fetch`; a non-2xx answer throws its `RelayerError`.
function relayerHttp(base: string, signal?: AbortSignal) {
  return async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(under(base, path), {
      method,
      signal,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    const json =
      text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : {}
    if (!response.ok) throw refusal(response.status, json.error ?? { message: text || undefined })
    return json
  }
}
