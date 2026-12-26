/// Connect a libID web wallet through the relayer with one login: one relayed
/// transaction finds or creates the identity's wallet, adds the new key's
/// session, links the handle and claims what waits for it, and repays the
/// relayer. And relay a limited session's batches.
/// Wire format: the README of libid-org/relayer, "HTTP API".

import {
  ADD_SESSION_DOMAIN,
  AUTHORIZED_MODE,
  authorizedData,
  BIND_DOMAIN,
  belowQuorumHash,
  bindOperation,
  bindWalletOperation,
  type Call,
  calls,
  DIRECT_NONCE_KEY,
  encodeOperationList,
  executeDigest,
  handleEscrowAbi,
  identityRegistryAbi,
  LINK_IDENTITY_DOMAIN,
  type Operation,
  OPERATIONS_DOMAIN,
  RELEASE_IDENTITY_DOMAIN,
  REMOVE_SESSIONS_DOMAIN,
  type SessionPolicy,
  WALLET_BIND_DOMAIN,
  walletFactoryAbi,
  walletRegistryAbi,
  walletSalt,
  walletTransactionData,
  webWalletAbi,
} from '@libid/contracts'
import {
  type Address,
  CallExecutionError,
  ContractFunctionExecutionError,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  keccak256,
  numberToHex,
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
  /// The contracts the relayer sends for. `connect` refuses any but the page's
  /// registry and its factory.
  factory: Address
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

/// What `connect` and `relaySession` accept from a quote before they sign its
/// refund.
export type QuoteBounds = {
  /// The most the batch may refund the relayer, in wei, its login fee,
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

/// The relayer opens no new wallet on this network: offer another network, or a
/// first transaction from an account with ETH.
export class OnboardingClosed extends RelayerError {
  constructor(status: number, message: string, args?: Record<string, unknown>) {
    super(status, 'OnboardingClosed', message, args)
  }
}

/// The registry refuses the batch: the identity's wallet on this chain is
/// `wallet`, another one. Or, before anything is signed, `wallet` is no factory
/// wallet, which the relayer sends for alone.
export class IdentityElsewhere extends Error {
  override readonly name = 'IdentityElsewhere'
  constructor(readonly wallet: Address) {
    super(`the identity's wallet is ${wallet}`)
  }
}

/// `wallet` is not the first one of any of the logins' accounts, or that account
/// has used its next one, or it is a `replacement` that had a session, or the
/// page expects another: `Connect.wallet` confirms it. Until then the login's
/// payload goes to nobody: the owner of a wallet the account was tricked into
/// could take the handle, and what waits for it, with the payload alone.
export class WalletUnconfirmed extends Error {
  override readonly name = 'WalletUnconfirmed'
  constructor(readonly wallet: Address) {
    super(`the page has not confirmed that the user's wallet is ${wallet}`)
  }
}

/// The registry names no wallet: its owner has not run `setFactory`, or it is
/// a release without `walletFor`.
export class RegistryWithoutFactory extends Error {
  override readonly name = 'RegistryWithoutFactory'
  constructor(readonly registry: Address) {
    super(`the WalletRegistry ${registry} has no wallet factory: its owner runs setFactory first`)
  }
}

/// `wallet` takes logins of `threshold` platforms, and these give `counted`:
/// `needed` more, of other platforms linked to it, come in `Connect.more`, in a
/// call that starts before `until`, in Unix seconds, or one of these expires
/// first. `linked` is how many platforms the wallet has: it does not say which.
export class MoreSignersNeeded extends Error {
  override readonly name = 'MoreSignersNeeded'
  readonly needed: number
  constructor(
    readonly wallet: Address,
    readonly threshold: number,
    readonly counted: Hex[],
    readonly linked: number,
    readonly until?: number,
  ) {
    super(
      `the wallet ${wallet} takes logins of ${threshold} of its ${linked} platforms, ` +
        `these give ${counted.length}: logins of one platform count once`,
    )
    this.needed = threshold - counted.length
  }
}

/// Every new key has its session at `wallet` already: an earlier batch of these
/// logins landed, its answer lost.
export class AlreadyConnected extends Error {
  override readonly name = 'AlreadyConnected'
  constructor(readonly wallet: Address) {
    super(`the keys are already connected to the wallet ${wallet}`)
  }
}

/// The logins go to different wallets, each to its own of `logins`: an account
/// linked to no wallet goes to the one it would start.
export class DifferentWallets extends Error {
  override readonly name = 'DifferentWallets'
  constructor(readonly logins: { platformId: Hex; wallet: Address }[]) {
    super(`the logins go to different wallets: ${logins.map((l) => l.wallet).join(', ')}`)
  }
}

/// A login expires at `expiresAt`, in Unix seconds, before its batch must have
/// landed: the account logs in again.
export class LoginExpired extends Error {
  override readonly name = 'LoginExpired'
  constructor(
    readonly platformId: Hex,
    readonly expiresAt: number,
  ) {
    super(`a login of ${platformId} expires at ${expiresAt}, before its batch must have landed`)
  }
}

/// The new key, wherever it lives: `key` is its session key (an ECDSA
/// key's 20-byte address), `sign` returns its 65-byte signature of `digest`.
export type Signer = { key: Hex; sign(digest: Hex): Promise<Hex> }

/// What the login commits under `OPERATIONS_DOMAIN`: a session of `key` under
/// `policy`, and the handle's link. Neither names a wallet: both go to the one
/// `registry`, the page's own, gives the identity that logs in.
/// A `replacement` is named by both, so that the wallet the registry still gives
/// can spend neither.
/// The policy must be admin: only such keys sign a connect.
export function connectTransactionData(p: {
  chainId: number | bigint
  registry: Address
  key: Hex
  policy: SessionPolicy
  replacement?: Replacement
}): Hex {
  return encodeOperationList(connectOperations(p))
}

function connectOperations(p: Parameters<typeof connectTransactionData>[0]): Operation[] {
  if (!p.policy.admin) throw new Error('a connect takes an admin policy')
  const wallet = p.replacement?.wallet ?? zeroAddress
  return [
    {
      domain: ADD_SESSION_DOMAIN,
      data: walletTransactionData(p.chainId, wallet, wallet, p.key, p.policy),
    },
    p.replacement ? bindOperation(wallet) : bindWalletOperation(p.chainId, p.registry),
  ]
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

/// The wallet a login of the identity goes to: the one it is linked to, else
/// the one `connect` creates for it.
export async function walletFor(
  client: PublicClient,
  registry: Address,
  platformId: Hex,
  idNode: Hex,
): Promise<Address> {
  const read = { address: registry, abi: walletRegistryAbi, functionName: 'walletFor' } as const
  const wallet = await answered(client.readContract({ ...read, args: [platformId, idNode] }))
  if (wallet === undefined) throw new RegistryWithoutFactory(registry)
  return wallet
}

/// The factory of `registry`'s wallets.
async function factoryOf(client: PublicClient, registry: Address): Promise<Address> {
  const read = { address: registry, abi: walletRegistryAbi, functionName: 'factory' } as const
  const factory = await answered(client.readContract(read))
  if (!factory || isAddressEqual(factory, zeroAddress)) throw new RegistryWithoutFactory(registry)
  return factory
}

/// The wallet the identity has on each of `networks`, one entry per network
/// that has one: `connect` on another would create a second wallet, where a
/// link from this one is wanted. Rejects when any network cannot be read.
export async function walletsOf(
  networks: readonly { client: PublicClient; registry: Address }[],
  platformId: Hex,
  idNode: Hex,
): Promise<{ chainId: number; wallet: Address }[]> {
  const found = networks.map(async ({ client, registry }) => {
    const [chainId, wallet, factory] = await Promise.all([
      client.getChainId(),
      walletFor(client, registry, platformId, idNode),
      factoryOf(client, registry),
    ])
    // `walletFor` also names the wallet a first login would create, which anyone may deploy.
    const first = await walletAddress(client, factory, platformId, idNode)
    const has = !isAddressEqual(wallet, first) || (await hadSession(client, wallet))
    return has ? [{ chainId, wallet }] : []
  })
  return (await Promise.all(found)).flat()
}

/// The contract in the identity's entry that a login may release, so that the
/// identity can start a wallet or be linked to one; undefined when there is
/// none. A wallet of the factory's stays, and so does an EIP-7702 account while
/// it links the identity: released, it would keep the identity's sessions.
export async function releasable(o: {
  client: PublicClient
  registry: Address
  platformId: Hex
  idNode: Hex
}): Promise<Address | undefined> {
  const { client, registry, platformId, idNode } = o
  const factory = await factoryOf(client, registry)
  const [entry, first] = await Promise.all([
    walletFor(client, registry, platformId, idNode),
    walletAddress(client, factory, platformId, idNode),
  ])
  if (isAddressEqual(entry, first) || (await genesisOf(client, factory, entry))) {
    return undefined
  }
  // An account runs a wallet's code by EIP-7702; any other contract is none, whatever it says.
  const code = (await client.getCode({ address: entry })) ?? '0x'
  if (!code.startsWith('0xef0100')) return entry
  const read = { address: entry, abi: webWalletAbi, functionName: 'isLinked' } as const
  const args = [identityOf(platformId, idNode)] as const
  return (await answered(client.readContract({ ...read, args }), HALTED)) ? undefined : entry
}

/// The wallet at `salt` of a user who leaves the one the registry gives them.
export type Replacement = { salt: bigint; wallet: Address }

/// The `replacement` of a login by a user who lost their wallet: their first one
/// that never had a session, so that nobody holds a key of it. With `salt`, the
/// wallet there, whoever holds its keys: the way back to one the user knows,
/// after a phished login moved them off it. `Connect.wallet` then names it too.
export async function replacementWallet(o: {
  client: PublicClient
  registry: Address
  platformId: Hex
  idNode: Hex
  salt?: bigint
}): Promise<Replacement> {
  const factory = await factoryOf(o.client, o.registry)
  for (let salt = o.salt ?? 0n; ; salt++) {
    const wallet = await walletAddress(o.client, factory, o.platformId, o.idNode, salt)
    if (o.salt !== undefined) return { salt, wallet }
    if (!(await hadSession(o.client, wallet))) return { salt, wallet }
  }
}

/// One account's login, and the new key it commits.
export type Login = {
  proof: { platformId: Hex; verifierVersion: number; payload: Hex }
  /// The ceremony result's `oauthProof.expiresAt`, in Unix seconds. Unset, an
  /// expired login is the relayer's refusal.
  expiresAt?: number
  /// The ceremony result's `identity.idNode` and `identity.handleNode`.
  idNode: Hex
  handleNode: Hex
  signer: Signer
  policy: SessionPolicy
}

export type Connect = Login & {
  relayerUrl: string
  client: PublicClient
  /// The network's `WalletRegistry`, from the page's own settings: the relayer
  /// could name one that gives the account a stranger's wallet.
  registry: Address
  /// Logins of further platforms, for a wallet that takes more than one, each
  /// with a key of its own.
  more?: readonly Login[]
  /// The wallet the page expects: needed for one that is not the first of any of
  /// the logins' accounts, and for a `replacement` that had a session, after
  /// `WalletUnconfirmed`.
  wallet?: Address
  /// The one the login names. One that had a session needs `wallet` too.
  replacement?: Replacement
  identityRegistry: Address
  escrow: Address
  /// A second key the batch adds under `policy`, for the same identity,
  /// active from the next second.
  session?: { key: Hex; policy: SessionPolicy }
  /// Approved tokens by chain id; `SWAP_ROUTES` by default.
  routes?: Record<number, readonly SwapRoute[]>
  /// The most a swap may pay over its quote, in basis points; 100 by default.
  slippageBps?: number
  bounds?: QuoteBounds
}

/// A login, its fee, and what the batch does for its handle: `bind` links it,
/// and `holdings` are claimed for it.
type PlannedLogin = Login & {
  fee: bigint
  handle: HandleLink
  bind: boolean
  holdings: Holding[]
}

/// The logins at the head, so that their keys sign the batch, `session` when
/// set, the link of the one handle to be linked, the claim for each handle into
/// the wallet, the swap when `swap` is set, then `refund` to the relayer.
/// The proof verifier takes the proof it verified last again for free, so the
/// login whose handle is linked goes last.
function connectBatch(
  o: Pick<Connect, 'proof' | 'idNode' | 'identityRegistry' | 'escrow' | 'session'>,
  b: { wallet: Address; relayer: Address; logins: readonly PlannedLogin[] },
  refund: bigint,
  deadline: number,
  swap?: SwapPlan,
): Execution[] {
  const { wallet } = b
  const { webWallet, identityRegistry, handleEscrow } = calls
  const proofOf = ({ proof: p }: Login) => [p.platformId, p.verifierVersion, p.payload] as const
  const linked = b.logins.filter((l) => l.bind)
  const batch = [...b.logins.filter((l) => !l.bind), ...linked].map((l) =>
    webWallet.addSessionByLogin(wallet, l.fee, ...proofOf(l), l.policy),
  )
  if (o.session) {
    const identity = identityOf(o.proof.platformId, o.idNode)
    batch.push(webWallet.addSession(wallet, identity, o.session.key, o.session.policy))
  }
  for (const l of linked) {
    batch.push(
      identityRegistry.bindPrivately(o.identityRegistry, 0n, ...proofOf(l), 0n, zeroAddress),
    )
  }
  for (const { handleNode, holdings } of b.logins) {
    const tokens = holdings.map((h) => h.token)
    if (tokens.length > 0) batch.push(handleEscrow.claim(o.escrow, handleNode, tokens, wallet))
  }
  if (swap) batch.push(...swapCalls(swap, wallet, deadline))
  return [...batch, { to: b.relayer, value: refund, data: '0x' as Hex }].map(execution)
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

/// `GET /v1/config`.
export async function relayerConfig(relayerUrl: string): Promise<RelayerConfig> {
  return (await relayerHttp(relayerUrl)('GET', '/v1/config')) as RelayerConfig
}

/// Where payments to the handle go once a connect lands: `linked`, to this
/// wallet; `elsewhere`, to the address the identity is linked to, left as it
/// is; `unlinked`, to the escrow, as this network's IdentityRegistry takes no
/// link that names no wallet, or the batch links another login's handle.
export type HandleLink = 'linked' | 'elsewhere' | 'unlinked'

/// A relayed connect: the request, the wallet, the quote it was signed under,
/// and what the refund is made of.
export type Connected = {
  id: Hex
  wallet: Address
  /// Whether the batch creates the wallet.
  created: boolean
  handle: HandleLink
  /// The new session key.
  key: Hex
  /// `Connect.session`'s key.
  session?: Hex
  /// `Connect.more`'s keys, and where payments to each handle go.
  more: { key: Hex; handle: HandleLink }[]
  quote: Quote
  /// The batch's deadline, in Unix seconds: until then it may still land.
  deadline: number
  /// `HandleEscrow.NATIVE`, the chain's coin among `tokens`.
  native: Address
  /// The tokens the batch claims into the wallet.
  tokens: Address[]
  /// Every login's fee.
  loginFee: bigint
  gasRefund: bigint
  surcharge: bigint
  debt: bigint
  /// Each swap's tokens in, and the least ETH it must return.
  swapped: { token: Address; amountIn: bigint; ethOutMin: bigint }[]
}

/// Finds the identity's wallet, or creates it, and quotes, signs and relays the
/// batch that connects the key to it; `waitFor` follows it on chain. Before
/// quoting it throws `DifferentWallets` for logins that do not share a wallet,
/// `IdentityElsewhere` for one that is no factory wallet, `WalletUnconfirmed`
/// for one the page must confirm, `AlreadyConnected`, `LoginExpired`, and
/// `MoreSignersNeeded` when the logins' keys cannot sign for it. It throws
/// `BalanceTooLow` when the wallet's ETH and what it claims cannot repay the
/// relayer; and `QuoteOutOfBounds`, before signing, for a quote outside `bounds`.
export async function connect(o: Connect): Promise<Connected> {
  const http = relayerHttp(o.relayerUrl)
  const { config, chainId } = await sameChain(o)
  const { registry } = o
  const factory = await sameFactory(o, config)
  const { platformId } = o.proof
  const given: Login[] = [o, ...(o.more ?? [])]
  for (const l of given) commits(l, { chainId, registry }, l === o ? o.replacement : undefined)
  const { wallet, salt, left } = await sharedWallet(o, given, factory)
  const keys = [...given.map((l) => l.signer.key), ...(o.session ? [o.session.key] : [])]
  if ((await landedAt(o.client, wallet, keys)) !== undefined) throw new AlreadyConnected(wallet)
  const read = { address: o.escrow, abi: handleEscrowAbi, functionName: 'NATIVE' } as const
  const coin = await o.client.readContract(read)
  const created = !(await hasCode(o.client, wallet))
  const { block, at, domain, nonce, held } = created
    ? await newWalletState(o.client, chainId, wallet, factory)
    : await walletState(o.client, chainId, wallet)
  const lands = deadlineOf(config, { validUntil: at + config.quoteValiditySeconds })
  landUnexpired(given, lands)
  if (!created) await reachesThreshold(o.client, wallet, given, lands - at)
  // The first to see a payload is the node that answers this.
  const fees = await Promise.all(given.map((l) => feeOf(o.client, registry, l)))
  const routes = (o.routes ?? SWAP_ROUTES)[chainId] ?? []
  // From the chain: an indexer misses the deposits it has not indexed.
  const candidates = [coin, ...routes.map((r) => r.token)]
  const links = await Promise.all(
    given.map((l) => handleLink(o, l, registry, wallet, l === o ? left : undefined)),
  )
  // One link a batch: a second one would verify its login's proof again.
  const linking = links.findIndex((l) => l.bind)
  const logins = await Promise.all(
    given.map(async (l, n): Promise<PlannedLogin> => {
      const bind = n === linking
      const handle = links[n].bind && !bind ? 'unlinked' : links[n].handle
      const holdings =
        handle === 'linked'
          ? await escrowHoldings(o.client, o.escrow, candidates)(l.handleNode, chainId)
          : []
      return { ...l, fee: fees[n], handle, bind, holdings: holdings.filter((h) => h.amount > 0n) }
    }),
  )
  const fee = fees.reduce((sum, f) => sum + f)
  const heldOf = (token: Address) =>
    logins
      .flatMap((l) => l.holdings)
      .filter((h) => isAddressEqual(h.token, token))
      .reduce((sum, h) => sum + h.amount, 0n)
  const coins = heldOf(coin)
  const eth = held + coins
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
  const claimed = [...(coins > 0n ? [coin] : []), ...approved.map((r) => r.route.token)]
  const b = { wallet, relayer: config.relayer, logins }

  const authorize = async (
    refund: bigint,
    callGas: readonly number[] | undefined,
    deadline: number,
    signers: readonly Signer[],
    swap?: SwapPlan,
  ) => {
    const batch = connectBatch(o, b, refund, deadline, swap)
    const message = { value: fee, at, nonce, deadline, callGas }
    return authorized(batch, message, domain, signers)
  }
  const signers = given.map((l) => l.signer)
  const create = created ? { platformId, idNode: o.idNode, salt: salt.toString() } : undefined
  const quoteDraft = await quoter(
    { ...o, http, chainId, block, fee, feePercent: config.feePercent, body: { wallet, create } },
    created
      ? (data) => ({
          to: factory,
          data: encodeFunctionData({
            abi: walletFactoryAbi,
            functionName: 'createAndExecute',
            args: [platformId, o.idNode, salt, AUTHORIZED_MODE, data],
          }),
        })
      : executeOn(wallet),
  )
  // The draft: well-formed, at zero floors, signed by throwaway keys under the real
  // key bytes.
  const quoted = async (swap?: SwapPlan) =>
    quoteDraft(await authorize(0n, undefined, at + DRAFT_SECONDS, signers.map(throwaway), swap))
  // The swap of the best token that returns at least what the wallet's ETH lacks.
  const planned = async (refund: bigint): Promise<SwapPlan | undefined> => {
    const minOut = shortfall(refund, eth)
    if (minOut === 0n) return undefined
    valued ??= value()
    const best = await valued
    if (!best) throw new BalanceTooLow(wallet, eth, refund, logins[0].handle)
    const quotedIn = await quoteSwap(o.client, best.route, { out: minOut })
    if (quotedIn > best.held) {
      throw new BalanceTooLow(wallet, eth + best.worth, refund, logins[0].handle)
    }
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
    landUnexpired(given, deadline)
    const data = await authorize(refundOf(fee, quote), quote.callGas, deadline, signers, swap)
    const id = await postRelay(http, { wallet, create, data, gasLimit: quote.gasLimit })
    return {
      id,
      wallet,
      created,
      handle: logins[0].handle,
      key: o.signer.key,
      session: o.session?.key,
      more: logins.slice(1).map((l) => ({ key: l.signer.key, handle: l.handle })),
      quote,
      deadline,
      native: coin,
      tokens: claimed,
      loginFee: fee,
      gasRefund: quote.minRefund,
      surcharge: quote.surcharge,
      debt: quote.debt,
      swapped: swap
        ? [{ token: swap.route.token, amountIn: swap.amountIn, ethOutMin: swap.minOut }]
        : [],
    }
  })
}

/// The factory of the page's `registry`, once the relayer sends for both.
async function sameFactory(
  { client, registry }: Pick<Connect, 'client' | 'registry'>,
  config: RelayerConfig,
): Promise<Address> {
  const factory = await factoryOf(client, registry)
  for (const [name, own] of [['registry', registry] as const, ['factory', factory] as const]) {
    if (!isAddressEqual(config[name], own)) {
      throw new Error(`the relayer's ${name} is ${config[name]}, the chain's is ${own}`)
    }
  }
  return factory
}

/// The first fields of every platform's payload.
const PAYLOAD = parseAbiParameters(
  '(uint16 ceremonyVersion, bytes32 operationDomain, bytes32 authorizationNonce, bytes transactionData)',
)
const OPERATION_LIST = parseAbiParameters('(bytes32 domain, bytes data)[]')
/// The operations whose data starts with their chain's id: all but `BIND_DOMAIN`'s, which counts on every chain.
const CHAIN_DOMAINS: Hex[] = [
  WALLET_BIND_DOMAIN,
  ADD_SESSION_DOMAIN,
  LINK_IDENTITY_DOMAIN,
  REMOVE_SESSIONS_DOMAIN,
  RELEASE_IDENTITY_DOMAIN,
]

/// The operations that `payload` commits, or none where a chain would refuse its list.
function operationsIn(payload: Hex): readonly Operation[] {
  try {
    const [{ operationDomain, transactionData }] = decodeAbiParameters(PAYLOAD, payload)
    const [list] = decodeAbiParameters(OPERATION_LIST, transactionData)
    const canonical = encodeOperationList(list) === transactionData
    return operationDomain === OPERATIONS_DOMAIN && canonical ? list : []
  } catch {
    return []
  }
}

/// Throws unless `l`'s proof carries, for this chain, exactly the operations of
/// `connectTransactionData`: whoever sees the payload can spend any other first.
function commits(
  { proof, signer, policy }: Login,
  on: { chainId: number; registry: Address },
  replacement?: Replacement,
) {
  const list = operationsIn(proof.payload)
  const here = numberToHex(on.chainId, { size: 32 })
  const carried = list.filter(
    ({ domain, data }) =>
      domain === BIND_DOMAIN || (CHAIN_DOMAINS.includes(domain) && data.startsWith(here)),
  )
  const own = connectOperations({ ...on, key: signer.key, policy, replacement })
  const has = ({ domain, data }: Operation) =>
    carried.some((c) => c.domain === domain && c.data === data.toLowerCase())
  const login = `the login of ${proof.platformId}`
  if (!own.every(has)) throw new Error(`${login} does not commit this key, policy and replacement`)
  if (carried.length > own.length)
    throw new Error(`${login} commits more on this chain than connectTransactionData gives`)
  // No operation may name a wallet beside its chain's bind to whichever it has: until that one
  // lands, the old wallet could use the bind. Stricter than REQ-CHAIN-07N, which allows a login
  // that names the current wallet: other chains are not read here.
  const chainOf = ({ data }: Operation) => data.slice(0, 66)
  const binds = list.filter((c) => c.domain === WALLET_BIND_DOMAIN).map(chainOf)
  const beside = list
    .filter((c) => c.domain !== WALLET_BIND_DOMAIN && CHAIN_DOMAINS.includes(c.domain))
    .filter((c) => c.data.slice(66, 130) !== zeroHash.slice(2))
    .find((c) => binds.includes(chainOf(c)))
  if (beside) {
    const chain = BigInt(chainOf(beside))
    throw new Error(`${login} names a wallet of chain ${chain} beside a bind to whichever it has`)
  }
}

/// The wallet that the logins share, its salt when they create it, and `left`,
/// the one they leave for a replacement. Reads nothing that shows a login.
async function sharedWallet(
  o: Connect,
  given: readonly Login[],
  factory: Address,
): Promise<{ wallet: Address; salt: bigint; left?: Address }> {
  const { client, registry, replacement } = o
  const { platformId } = o.proof
  const [entries, firsts] = await Promise.all([
    Promise.all(given.map((l) => walletFor(client, registry, l.proof.platformId, l.idNode))),
    Promise.all(given.map((l) => walletAddress(client, factory, l.proof.platformId, l.idNode))),
  ])
  const { salt, wallet } = replacement ?? { salt: 0n, wallet: entries[0] }
  if (replacement) {
    // The login lets that address take the handle, so it is never the page's word alone.
    const own = await walletAddress(client, factory, platformId, o.idNode, salt)
    if (!isAddressEqual(own, wallet)) {
      throw new Error(`the replacement ${wallet} is not the account's wallet at salt ${salt}`)
    }
  }
  const goes = given.map((l, n) => ({
    platformId: l.proof.platformId,
    wallet: n === 0 ? wallet : entries[n],
  }))
  if (goes.some((g) => !isAddressEqual(g.wallet, wallet))) throw new DifferentWallets(goes)
  // The registry replaces only a wallet that the identity opened itself.
  const identity = identityOf(platformId, o.idNode)
  const genesis = isAddressEqual(entries[0], firsts[0])
    ? identity
    : await genesisOf(client, factory, entries[0])
  if (!genesis || (replacement && genesis !== identity)) throw new IdentityElsewhere(entries[0])
  const left = replacement && entries[0]
  // Used, maybe since the page chose it: someone may hold a key of it, and can add any other.
  if (replacement && !o.wallet && (await hadSession(client, wallet))) {
    throw new WalletUnconfirmed(wallet)
  }
  const known = o.wallet ?? replacement?.wallet
  if (known) {
    if (!isAddressEqual(known, wallet)) throw new WalletUnconfirmed(wallet)
    return { wallet, salt, left }
  }
  // A person who leaves their first wallet goes to their next.
  const opener = given.find((_, n) => isAddressEqual(firsts[n], wallet))
  if (!opener) throw new WalletUnconfirmed(wallet)
  const next = await walletAddress(client, factory, opener.proof.platformId, opener.idNode, 1n)
  if (await hadSession(client, next)) throw new WalletUnconfirmed(wallet)
  return { wallet, salt }
}

/// Throws `LoginExpired` for a login that ends by `deadline`.
function landUnexpired(logins: readonly Login[], deadline: number) {
  for (const { expiresAt, proof } of logins) {
    if (expiresAt !== undefined && expiresAt <= deadline) {
      throw new LoginExpired(proof.platformId, expiresAt)
    }
  }
}

/// Throws `MoreSignersNeeded` unless the keys of `logins` may sign `wallet`'s
/// batch: keys of as many platforms as its threshold. A batch lands within
/// `landing` seconds of the call.
async function reachesThreshold(
  client: PublicClient,
  wallet: Address,
  logins: readonly Login[],
  landing: number,
) {
  const read = { address: wallet, abi: webWalletAbi } as const
  const threshold = await client.readContract({ ...read, functionName: 'threshold' })
  const counted = [...new Set(logins.map((l) => l.proof.platformId))]
  if (counted.length >= threshold) return
  const linked = await client.readContract({ ...read, functionName: 'linkedPlatforms' })
  const expiries = logins.flatMap((l) => l.expiresAt ?? [])
  const until = expiries.length > 0 ? Math.min(...expiries) - landing : undefined
  throw new MoreSignersNeeded(wallet, threshold, counted, linked, until)
}

/// Where the identity's handle goes, and whether the batch links it to `wallet`.
/// An identity linked to another address stays there, unless that is `left`,
/// the wallet that the login leaves for its replacement.
async function handleLink(
  o: Pick<Connect, 'client' | 'identityRegistry'>,
  l: Login,
  registry: Address,
  wallet: Address,
  left?: Address,
): Promise<{ handle: HandleLink; bind: boolean }> {
  const read = { address: o.identityRegistry, abi: identityRegistryAbi } as const
  const [[idHolder], [handleHolder], linksFor] = await Promise.all([
    o.client.readContract({ ...read, functionName: 'idBinding', args: [l.idNode] }),
    o.client.readContract({ ...read, functionName: 'handleBinding', args: [l.handleNode] }),
    // A replacement's login names the wallet: every IdentityRegistry takes it.
    left ? registry : answered(o.client.readContract({ ...read, functionName: 'walletRegistry' })),
  ])
  if ([idHolder, handleHolder].every((h) => isAddressEqual(h, wallet))) {
    return { handle: 'linked', bind: false }
  }
  if (![zeroAddress, wallet, left ?? wallet].some((h) => isAddressEqual(h, idHolder))) {
    return { handle: 'elsewhere', bind: false }
  }
  const bind = linksFor !== undefined && isAddressEqual(linksFor, registry)
  return { handle: bind ? 'linked' : 'unlinked', bind }
}

/// Whether a login ever added a session at `wallet`; undefined where there is no wallet.
const hadSession = (client: PublicClient, wallet: Address) =>
  answered(client.readContract({ address: wallet, abi: webWalletAbi, functionName: 'hadSession' }))

/// The identity that opened `wallet`; undefined when it is no wallet of `factory`'s.
async function genesisOf(client: PublicClient, factory: Address, wallet: Address) {
  const read = { address: wallet, abi: webWalletAbi, functionName: 'genesisIdentity' } as const
  const genesis = await answered(client.readContract(read), HALTED)
  if (!genesis) return undefined
  const [platformId, idNode] = genesis
  const itself = isAddressEqual(await walletAddress(client, factory, ...genesis), wallet)
  return itself ? identityOf(platformId, idNode) : undefined
}

/// `read`'s answer; undefined when the contract has no such function, answers
/// something else, or fails as `failed` words it. Throws when the node cannot say.
async function answered<T>(read: Promise<T>, failed = /revert/): Promise<T | undefined> {
  try {
    return await read
  } catch (e) {
    if (!(e instanceof ContractFunctionExecutionError)) throw e
    // With none, the call went through and its answer did not decode.
    const refused = e.walk((c) => c instanceof CallExecutionError)
    // A node reports a revert as code 3, or by its message alone.
    const reverted = e.walk((c) => (c as { code?: number }).code === 3)
    if (!refused || reverted || failed.test(e.details ?? '')) return undefined
    throw e
  }
}

/// How anvil and geth word the end of anyone's code: a revert, all its gas
/// burnt, or an instruction that cannot run.
const HALTED =
  /revert|EVM error|out of gas|gas uint64 overflow|invalid (opcode|jump)|stack (underflow|limit)/

/// What the registry charges for the login. viem's errors quote the arguments,
/// here the payload, so only their summary is thrown.
async function feeOf(client: PublicClient, registry: Address, { proof: p }: Login) {
  const read = { address: registry, abi: walletRegistryAbi, functionName: 'quoteFor' } as const
  const args = [p.platformId, p.verifierVersion, p.payload] as const
  return client.readContract({ ...read, args }).catch((e) => {
    throw new Error(e.shortMessage ?? 'the fee of the login cannot be read')
  })
}

/// The ETH of `wallet`, with what a connect claims, cannot pay the batch's
/// value and repay the relayer: `held` and `required` in wei. ETH sent to
/// `wallet` counts, before it exists too.
export class BalanceTooLow extends Error {
  override readonly name = 'BalanceTooLow'
  constructor(
    readonly wallet: Address,
    readonly held: bigint,
    readonly required: bigint,
    /// A connect's: unless `linked`, what waits in the escrow is not in `held`.
    readonly handle?: HandleLink,
  ) {
    super(`the wallet ${wallet} holds ${held} wei, the batch needs ${required}`)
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
      `the identity owes ${debt} wei, the session may repay ${cap}: a connect carrying the debt in its refund must repay it`,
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
    return authorized(batch, message, domain, [signer], session.scope)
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
      const draft = await authorize(batch, undefined, state.at + DRAFT_SECONDS, throwaway(o.signer))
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
    if (state.held < required) throw new BalanceTooLow(wallet, state.held, required)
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
function deadlineOf(config: RelayerConfig, quote: Pick<Quote, 'validUntil'>): number {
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

/// `walletState` of a wallet `factory` has yet to create: its latest release,
/// at nonce 0, under the domain salt of epoch 0.
async function newWalletState(
  client: PublicClient,
  chainId: number,
  wallet: Address,
  factory: Address,
): ReturnType<typeof walletState> {
  const [block, [, version], held] = await Promise.all([
    client.getBlock(),
    client.readContract({ address: factory, abi: walletFactoryAbi, functionName: 'latest' }),
    client.getBalance({ address: wallet }),
  ])
  const domain = { chainId, wallet, version, salt: walletSalt(zeroHash, 0) }
  return { block, at: Number(block.timestamp), domain, nonce: 0n, held }
}

async function hasCode(client: PublicClient, address: Address, blockNumber?: bigint) {
  return ((await client.getCode({ address, blockNumber })) ?? '0x') !== '0x'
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

/// `execute(AUTHORIZED_MODE, data)`'s data for `batch`, signed by `signers`;
/// without `callGas`, at a zero floor per call. With `below`, signed below
/// quorum by the first, each call proved by that scope.
async function authorized(
  batch: Execution[],
  m: { value: bigint; at: number; nonce: bigint; deadline: number; callGas?: readonly number[] },
  d: { chainId: number; wallet: Address; version: bigint; salt: Hex },
  signers: readonly Signer[],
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
  const hash = below ? belowQuorumHash(digest, m.at, signers[0].key) : digest
  const signatures = await Promise.all(
    signers.map(async (s) => ({ key: s.key, signature: await s.sign(hash) })),
  )
  const calls = below ? below.calls(batch) : []
  return authorizedData(message, { signatures, calls, domainProof: [], paymasterProof: [] })
}

type Landed = {
  txHashes: Hex[]
  blockNumber: number
  holdings: Holding[]
}

type WaitOptions = {
  intervalMs?: number
  timeoutMs?: number
  client?: PublicClient
  connected?: Pick<Connected, 'wallet' | 'key' | 'session' | 'native' | 'tokens' | 'deadline'> &
    Partial<Pick<Connected, 'more'>>
}

/// `GET /v1/relay/{id}` every `intervalMs` until the request settles, through
/// network errors, `408` and `5xx` answers, for at most `timeoutMs` in all:
/// past it, an unanswered request is aborted and it throws. A failure and a
/// cancellation throw; so does an inclusion that reverted, unless the chain
/// shows it landed anyway, as below for a dropped request. With `client` and
/// `connected`, also the wallet's `holdings` of its claimed tokens at the
/// inclusion block, net of the swap and the refund.
/// A request the relayer dropped, past its receipt's lag, is `UnknownRequest`:
/// with `client` and `connected` the chain answers instead, settled once the
/// wallet has code and each key its session, at the latest block, with no
/// hashes; otherwise it throws `RequestDropped` at once.
/// A cancelled batch may still land, sent by anyone, until its deadline: with
/// `client` and `connected` the chain answers once a block is past it;
/// otherwise `Cancelled` throws at once, its `args.deadline` the batch's.
export async function waitFor(
  relayerUrl: string,
  id: Hex,
  options: WaitOptions = {},
): Promise<Landed> {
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
  { intervalMs = 500, timeoutMs = 120_000, client, connected }: WaitOptions,
  signal: AbortSignal,
): Promise<Landed> {
  const http = relayerHttp(relayerUrl, signal)
  const landed = async (): Promise<RelayStatus | undefined> => {
    if (!client || !connected) return undefined
    const { wallet, key, session, more = [] } = connected
    const keys = [key, ...(session ? [session] : []), ...more.map((l) => l.key)]
    const at = await landedAt(client, wallet, keys)
    return at === undefined ? undefined : { status: 'included', txHashes: [], blockNumber: at }
  }
  const pause = () => new Promise((r) => setTimeout(r, intervalMs))
  const reach = async (block: bigint, end: number) => {
    while (client && connected && (await client.getBlockNumber()) < block) {
      if (Date.now() >= end) throw timedOut(id, timeoutMs)
      await pause()
    }
  }
  for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
    const s = await (http('GET', `/v1/relay/${id}`) as Promise<RelayStatus>).catch(
      async (e): Promise<RelayStatus | undefined> => {
        if (transient(e)) return undefined
        const unknown = e instanceof RelayerError && e.name === 'UnknownRequest'
        if (!unknown || !client || !connected) throw e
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
      const deadline = connected?.deadline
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
  async function included(s: RelayStatus, end: number): Promise<Landed> {
    const blockNumber = s.blockNumber as number
    if (client && connected) await reach(BigInt(blockNumber), end)
    const holdings =
      client && connected ? await balances(client, connected, BigInt(blockNumber)) : []
    return { txHashes: s.txHashes, blockNumber, holdings }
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

/// The latest block once `wallet` has code and each of `keys` a session.
async function landedAt(
  client: PublicClient,
  wallet: Address,
  keys: readonly Hex[],
): Promise<number | undefined> {
  const blockNumber = await client.getBlockNumber()
  if (!(await hasCode(client, wallet, blockNumber))) return undefined
  const read = { address: wallet, abi: webWalletAbi, functionName: 'sessionOf' } as const
  const of = (key: Hex) => client.readContract({ ...read, args: [key], blockNumber })
  const sessions = await Promise.all(keys.map(of))
  return sessions.every((s) => s.identity !== zeroHash) ? Number(blockNumber) : undefined
}

/// `wallet`'s balance of ETH (`native`) and of each of `tokens` at `blockNumber`.
function balances(
  client: PublicClient,
  { wallet, native, tokens }: Pick<Connected, 'wallet' | 'native' | 'tokens'>,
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

/// A request the relayer no longer holds, its key not connected.
function dropped(id: Hex): RelayerError {
  const why = 'it failed and a later request of the identity replaced it, or it was dropped'
  return new RelayerError(
    404,
    'RequestDropped',
    `request ${id} is gone and the key is not connected: ${why}`,
  )
}

function throwaway({ key }: Signer): Signer {
  const account = privateKeyToAccount(generatePrivateKey())
  return { key, sign: (hash) => account.sign({ hash }) }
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
  // A session's debt may be a lost connect's, over the grant's gas.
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

/// A refusal body's `{name, message, args?}` as an error. A revert carries its
/// data: the WalletRegistry's `IdentityElsewhere` is one of ours.
export function refusal(status: number, error: unknown): RelayerError | IdentityElsewhere {
  const e = (error ?? {}) as { name?: string; message?: string; args?: Record<string, unknown> }
  const message = e.message ?? `HTTP ${status}`
  if (e.name === 'OnboardingClosed') return new OnboardingClosed(status, message, e.args)
  const wallet = elsewhereOf(e.args?.data)
  if (wallet) return new IdentityElsewhere(wallet)
  return new RelayerError(status, e.name ?? 'Unknown', message, e.args)
}

/// The wallet revert `data` names as the identity's; undefined when it has none.
function elsewhereOf(data: unknown): Address | undefined {
  try {
    const e = decodeErrorResult({ abi: walletRegistryAbi, data: data as Hex })
    const named = e.errorName === 'IdentityElsewhere' && !isAddressEqual(e.args[0], zeroAddress)
    return named ? e.args[0] : undefined
  } catch {
    return undefined
  }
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
