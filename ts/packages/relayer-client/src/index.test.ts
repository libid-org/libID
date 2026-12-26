import {
  ADD_SESSION_DOMAIN,
  belowQuorumHash,
  bindOperation,
  bindWalletOperation,
  calls,
  encodeOidcProof,
  encodeOperationList,
  encodeTlsNotaryProof,
  executeDigest,
  handleEscrowAbi,
  identityRegistryAbi,
  LINK_IDENTITY_DOMAIN,
  type OidcProof,
  type Operation,
  OPERATIONS_DOMAIN,
  RELEASE_IDENTITY_DOMAIN,
  REMOVE_SESSIONS_DOMAIN,
  walletRegistryAbi,
  walletSalt,
  walletTransactionData,
  webWalletAbi,
} from '@libid/contracts'
import {
  type Address,
  BaseError,
  concat,
  createPublicClient,
  custom,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  erc20Abi,
  type Hex,
  keccak256,
  type PublicClient,
  parseAbiParameters,
  recoverAddress,
  size,
  slice,
  toHex,
  toRlp,
  zeroAddress,
  zeroHash,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  AlreadyConnected,
  type AgentPolicyOptions,
  agentPolicy,
  type Connect,
  connect,
  connectTransactionData,
  DifferentWallets,
  type Holding,
  IdentityElsewhere,
  type Login,
  LoginExpired,
  MIN_FEE_CAP,
  MoreSignersNeeded,
  OnboardingClosed,
  type QuoteBounds,
  type Replacement,
  RegistryWithoutFactory,
  RelayerError,
  relayerConfig,
  relaySession,
  releasable,
  replacementWallet,
  swapAbi,
  waitFor,
  WalletUnconfirmed,
  walletsOf,
} from './index.js'

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const [FACTORY, REGISTRY, RELAYER, WALLET, TOKEN, ROUTER] = [a(1), a(2), a(3), a(4), a(7), a(8)]
const NATIVE: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
const FEE = 7n
const NOW = 1_000
/// Token units per ETH: 3000 of a 6-decimal token.
const RATE = 3_000_000_000n
const ETHER = 10n ** 18n
const config = {
  chainId: 31337,
  relayer: RELAYER,
  factory: FACTORY,
  registry: REGISTRY,
  inclusionWindowSeconds: 5,
  quoteValiditySeconds: 10,
  queueWaitSeconds: 60,
  feePercent: 10,
  sessionGasLimit: 1_000_000,
  repayGasLimit: 300_000,
}
/// A quote whose first call's floor is `callGas`, the others' 1, 2, 3 and so on,
/// at the least fee that prices `minRefund` at its gas limit.
const quote = (callGas: number, minRefund = '1000') => ({
  relayer: RELAYER,
  callGas: [callGas, 1, 2, 3],
  gasLimit: 900_000,
  maxFeePerGas: `${(BigInt(minRefund) + 899_999n) / 900_000n}`,
  l1FeeBound: '0',
  minRefund,
  surcharge: '0',
  debt: '0',
  validUntil: NOW + 10,
})

const ID = `0x${'11'.repeat(32)}` as Hex
/// OP Stack's L1 fee oracle.
const ORACLE = '0x420000000000000000000000000000000000000F'
type Read = { address: Address; functionName: string; args?: unknown[] }
/// The contract that has each function.
const HAS: Record<string, Address> = {
  ...{ walletFor: REGISTRY, quoteFor: REGISTRY, factory: REGISTRY },
  ...{ walletAddress: FACTORY, latest: FACTORY },
  ...{ idBinding: a(5), handleBinding: a(5), walletRegistry: a(5) },
  ...{ NATIVE: a(6), escrowed: a(6) },
}
/// Fails a read of `functionName` at any address but its contract's.
const checked = ({ address, functionName }: Read, at = HAS[functionName] ?? address) => {
  if (address !== at) throw new Error(`${functionName} was asked of ${address}, not ${at}`)
}
/// A chain where the identity has no wallet and no linked handle.
const client = {
  getChainId: async () => config.chainId,
  getBlock: async () => ({ timestamp: BigInt(NOW), baseFeePerGas: 10n ** 9n }),
  estimateMaxPriorityFeePerGas: async () => 10n ** 8n,
  // No wallet, and no L1 fee oracle.
  getCode: async () => '0x',
  getBalance: async () => 0n,
  getBlockNumber: async () => 42n,
  readContract: async (c: Read) => {
    checked(c)
    if (c.functionName === 'genesisIdentity') return failedRead() // no wallet of the factory's
    const answers: Record<string, unknown> = {
      walletFor: WALLET,
      factory: FACTORY,
      walletAddress: WALLET,
      latest: [a(9), 1n],
      quoteFor: FEE,
      NATIVE,
      idBinding: [zeroAddress, 0n],
      handleBinding: [zeroAddress, 0n],
      walletRegistry: REGISTRY,
      escrowed: 0n,
      hadSession: false,
    }
    if (!(c.functionName in answers)) throw new Error(`the chain has no ${c.functionName}`)
    return answers[c.functionName]
  },
  simulateContract: async (c: { functionName: string; args: [Record<string, bigint>] }) => {
    const [p] = c.args
    const answers: Record<string, () => unknown> = {
      quoteExactInputSingle: () => [(p.amountIn * ETHER) / RATE],
      quoteExactOutputSingle: () => [(p.amount * RATE + ETHER - 1n) / ETHER],
    }
    return { result: answers[c.functionName]() }
  },
} as unknown as PublicClient

/// How `OidcPlatformVerifierBase` and `TlsNotaryVerifierBase` lay out a payload's first fields.
const PROOF = parseAbiParameters(
  '(uint16 ceremonyVersion, bytes32 operationDomain, bytes32 authorizationNonce, bytes transactionData, bytes proof)',
)
const LIST = parseAbiParameters('(bytes32 domain, bytes data)[]')
const payloadOf = (operationDomain: Hex, transactionData: Hex, id = zeroHash as Hex) =>
  encodeAbiParameters(PROOF, [
    { ceremonyVersion: 1, operationDomain, authorizationNonce: id, transactionData, proof: id },
  ])
/// The operations that a login of `l` commits.
const operationsOf = ({ signer, policy }: Login, replacement?: Replacement) => {
  const p = { chainId: config.chainId, registry: REGISTRY, key: signer.key, policy, replacement }
  return decodeAbiParameters(LIST, connectTransactionData(p))[0]
}
/// `l` once its account logged in for its key and policy, and `replacement` when set; `list` is
/// what the login commits, given the operations of a connect.
const proved = <L extends Login>(
  l: L,
  replacement?: Replacement,
  list = (own: readonly Operation[]) => own,
): L => {
  const transactionData = encodeOperationList(list(operationsOf(l, replacement)))
  const payload = payloadOf(OPERATIONS_DOMAIN, transactionData, l.idNode)
  return { ...l, proof: { ...l.proof, payload } }
}

const k = privateKeyToAccount(generatePrivateKey())
/// `on`, its escrow holding `held` for the handle.
const holding = (held: Holding[], on = client) =>
  ({
    ...on,
    readContract: async (c: Read & { args: [Hex, Address] }) => {
      checked(c)
      return c.functionName === 'escrowed'
        ? (held.find((h) => h.token === c.args[1])?.amount ?? 0n)
        : on.readContract(c as never)
    },
  }) as unknown as PublicClient
const newcomer = (held: Holding[]): Connect =>
  proved({
    relayerUrl: 'http://relayer.test',
    client: holding(held),
    proof: { platformId: zeroHash, verifierVersion: 1, payload: '0x01' },
    idNode: ID,
    signer: { key: k.address, sign: (hash) => k.sign({ hash }) },
    policy: {
      validAfter: 0,
      validUntil: 0,
      admin: true,
      signers: 0,
      rules: {
        scopeRoot: zeroHash,
        domainsRoot: zeroHash,
        paymastersRoot: zeroHash,
        allowances: [],
      },
    },
    registry: REGISTRY,
    identityRegistry: a(5),
    escrow: a(6),
    handleNode: zeroHash,
    routes: { 31337: [{ token: TOKEN, fee: 500, router: ROUTER, quoter: ROUTER, weth: a(11) }] },
  })
const ethOnly = newcomer([{ token: NATIVE, amount: ETHER }])
/// `o` on a chain that answers `reads` by function name, a function by its arguments or, where
/// the contract takes none, by the address asked.
const reading = (o: Connect, reads: Record<string, unknown>): Connect => ({
  ...o,
  client: {
    ...o.client,
    readContract: async (c: Read) => {
      checked(c)
      if (!(c.functionName in reads)) return o.client.readContract(c as never)
      const answer = reads[c.functionName]
      return typeof answer === 'function' ? answer(...(c.args ?? [c.address])) : answer
    },
  } as unknown as PublicClient,
})
/// `o` on a chain that adds to `seen` each function it is shown the login's payload in.
const watched = (o: Connect, seen: string[]): Connect => {
  const readContract = async (c: Read) => {
    if (c.args?.includes(o.proof.payload)) seen.push(c.functionName)
    return o.client.readContract(c as never)
  }
  return { ...o, client: { ...o.client, readContract } as unknown as PublicClient }
}
/// How viem fails a read the node answers with `error`, or with no data.
const failedRead = (error?: { code: number; message: string }) => {
  const request = async () => {
    if (error) throw error
    return '0x'
  }
  return createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }).readContract({
    address: a(5),
    abi: identityRegistryAbi,
    functionName: 'walletRegistry',
  })
}
const REVERTS = { code: 3, message: 'execution reverted' }
/// How nodes answer for code that burns all its gas or runs INVALID: anvil, then geth.
const HALTS = [
  { code: -32003, message: 'EVM error OutOfGas' },
  { code: -32003, message: 'EVM error InvalidFEOpcode' },
  { code: -32000, message: 'out of gas' },
  { code: -32000, message: 'invalid opcode: INVALID' },
]
/// How viem reads `call` of a contract that answers every call with the number `n`, or reverts.
const oddRead = (call: object, n?: bigint) => {
  const request = async () => {
    if (n === undefined) throw REVERTS
    return toHex(n, { size: 32 })
  }
  const on = createPublicClient({ transport: custom({ request }, { retryCount: 0 }) })
  return on.readContract({ address: a(5), ...call } as never)
}
const GENESIS = { abi: webWalletAbi, functionName: 'genesisIdentity' }
const IS_LINKED = { abi: webWalletAbi, functionName: 'isLinked', args: [zeroHash] }

type Answer = [number, unknown]

/// Answers each request with the next `[status, body]` its path has, or what the
/// next function makes of the request's body, status 0 as a network error, and
/// records the bodies.
function relayer(
  answers: Record<string, (Answer | ((body: Record<string, unknown>) => Answer))[]>,
) {
  const sent: Record<string, Record<string, unknown>[]> = {}
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (init.body) {
      sent[path] = [...(sent[path] ?? []), JSON.parse(init.body as string)]
    }
    const next =
      path === '/v1/config' && !answers[path]
        ? ([200, config] as Answer)
        : (answers[path].shift() ?? [500, 'no answer left'])
    const [status, answer] = typeof next === 'function' ? next(sent[path].at(-1) ?? {}) : next
    // A quote has one floor per drafted call: the answer's, then 4, 5 and so on.
    const draft = path === '/v1/quote' && sent[path]?.at(-1)?.data
    const floors = (answer as { callGas?: number[] })?.callGas
    const body =
      draft && floors
        ? {
            ...(answer as object),
            callGas: decoded(draft as Hex).executions.map((_, i) => floors[i] ?? i),
          }
        : answer
    if (status === 0) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  })
  return sent
}

const DATA = parseAbiParameters('bytes, uint256, uint48, uint256[], bytes')
const EXECUTIONS = parseAbiParameters('(address target, uint256 value, bytes callData)[]')
const AUTH = parseAbiParameters(
  '((bytes key, bytes signature)[] signatures, uint48 at, (uint256 maxValue, bytes32[] proof)[] calls, bytes32[] domainProof, bytes32[] paymasterProof)',
)
/// `data` decoded, and its digest under a wallet domain, by default a new wallet's.
function decoded(data: Hex, nonce = 0n, version = 1n, salt = walletSalt(zeroHash, 0)) {
  const [calldata, value, deadline, callGas, auth] = decodeAbiParameters(DATA, data)
  const [executions] = decodeAbiParameters(EXECUTIONS, calldata)
  const [{ signatures, at, calls }] = decodeAbiParameters(AUTH, auth)
  const message = { executionCalldata: calldata, value, at, nonce, deadline, callGas }
  const digest = executeDigest(message, config.chainId, WALLET, version, salt)
  return { executions, value, deadline, callGas, signatures, calls, digest }
}

/// The swap a batch carries: what it approves, buys and unwraps.
function swapOf(executions: readonly { callData: Hex }[]) {
  const approve = decodeFunctionData({ abi: erc20Abi, data: executions[3].callData })
  const multicall = decodeFunctionData({ abi: swapAbi, data: executions[4].callData })
  const [buy, unwrap] = (multicall.args[1] as Hex[]).map((data) =>
    decodeFunctionData({ abi: swapAbi, data }),
  )
  const bought = buy.args[0] as { amountIn: bigint }
  return { approve: approve.args, buy: bought, unwrap: unwrap.args }
}

const SALT = `0x${'5a'.repeat(32)}` as Hex
/// An existing wallet at `nonce` under release 3, holding `held` wei, its identity's handle
/// linked to it.
const existingWallet = (held: bigint, nonce = 5n) =>
  ({
    ...client,
    getCode: async ({ address }: { address: Address }) => (address === WALLET ? '0x01' : '0x'),
    readContract: async (c: Read) => {
      const own: Record<string, unknown> = {
        eip712Domain: ['0x0f', 'WebWallet', '3', 31337n, WALLET, SALT, []],
        getNonce: nonce,
        threshold: 1,
        linkedPlatforms: 4,
        sessionOf: { identity: zeroHash },
      }
      const linked = { idBinding: [WALLET, 1n], handleBinding: [WALLET, 1n] }
      checked(c, c.functionName in own ? WALLET : undefined)
      return { ...own, ...linked }[c.functionName] ?? client.readContract(c as never)
    },
    getBalance: async () => held,
  }) as unknown as PublicClient
/// A body's `data` decoded under `existingWallet`'s domain.
const signedByExisting = (body: Record<string, unknown>, nonce = 5n) =>
  decoded(body.data as Hex, nonce, 3n, SALT)

const GAS_LIMIT_TOO_LOW: Answer = [
  400,
  { error: { name: 'GasLimitTooLow', message: 'm', args: { required: 1 } } },
]
const UNKNOWN_REQUEST: Answer = [
  404,
  { error: { name: 'UnknownRequest', message: 'no such request' } },
]

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('connect', () => {
  test('drafts at no call gas and no refund, then signs the quote', async () => {
    const sent = relayer({
      '/v1/quote': [[200, quote(50_000)]],
      '/v1/relay': [[202, { id: '0xab', status: 'queued' }]],
    })
    const done = await connect(ethOnly)
    expect(done).toMatchObject({ id: '0xab', wallet: WALLET, loginFee: FEE, gasRefund: 1000n })
    expect(done.deadline).toBe(NOW + 75)
    expect(done.swapped).toEqual([])

    const draft = decoded(sent['/v1/quote'][0].data as Hex)
    expect(draft.callGas).toEqual([0n, 0n, 0n, 0n])
    expect(draft.executions.map((e) => [e.target, e.value])).toEqual([
      [WALLET, FEE],
      [a(5), 0n],
      [a(6), 0n],
      [RELAYER, 0n],
    ])
    const claim = decodeFunctionData({ abi: handleEscrowAbi, data: draft.executions[2].callData })
    expect(claim.args).toEqual([zeroHash, [NATIVE], WALLET])
    expect(draft.signatures[0].key).toBe(k.address.toLowerCase())
    const stranger = await recoverAddress({
      hash: draft.digest,
      signature: draft.signatures[0].signature,
    })
    expect(stranger).not.toBe(k.address)

    const relay = sent['/v1/relay'][0]
    expect(relay.gasLimit).toBe(900_000)
    expect(relay.create).toEqual({ platformId: zeroHash, idNode: ID, salt: '0' })
    const signed = decoded(relay.data as Hex)
    expect([signed.value, signed.callGas, signed.deadline]).toEqual([
      FEE,
      [50_000n, 1n, 2n, 3n],
      NOW + 75,
    ])
    expect(signed.executions[3]).toEqual({ target: RELAYER, value: FEE + 1000n, callData: '0x' })
    const signer = await recoverAddress({
      hash: signed.digest,
      signature: signed.signatures[0].signature,
    })
    expect(signer).toBe(k.address)
  })

  test('signs a refund of the login fee, minRefund, surcharge and debt', async () => {
    const owed = { ...quote(1), surcharge: '100', debt: '50' }
    const sent = relayer({ '/v1/quote': [[200, owed]], '/v1/relay': [[202, { id: '0xab' }]] })
    const done = await connect(ethOnly)
    expect(done).toMatchObject({ loginFee: FEE, gasRefund: 1000n, surcharge: 100n, debt: 50n })
    const signed = decoded(sent['/v1/relay'][0].data as Hex)
    expect(signed.executions.at(-1)).toMatchObject({ target: RELAYER, value: FEE + 1150n })
  })

  test('adds the extra session after the login, for the same identity', async () => {
    const sent = relayer({
      '/v1/quote': [[200, quote(50_000)]],
      '/v1/relay': [[202, { id: '0xab', status: 'queued' }]],
    })
    const k3 = privateKeyToAccount(generatePrivateKey())
    const limited = { ...ethOnly.policy, admin: false, validUntil: NOW + 3600 }
    const done = await connect({ ...ethOnly, session: { key: k3.address, policy: limited } })
    expect(done.session).toBe(k3.address)

    const { executions } = decoded(sent['/v1/relay'][0].data as Hex)
    expect(executions.map((e) => e.target)).toEqual([WALLET, WALLET, a(5), a(6), RELAYER])
    const add = decodeFunctionData({ abi: webWalletAbi, data: executions[1].callData })
    const identity = keccak256(
      encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [zeroHash, ID]),
    )
    expect([add.functionName, add.args]).toEqual([
      'addSession',
      [identity, k3.address.toLowerCase(), limited],
    ])
  })

  test('swaps the approved token for at least what the claimed ETH lacks', async () => {
    const priced: [number, unknown] = [200, quote(50_000, `${10n ** 15n}`)]
    const sent = relayer({
      '/v1/quote': [priced, priced],
      '/v1/relay': [[202, { id: '0xab', status: 'queued' }]],
    })
    const held = [
      { token: NATIVE, amount: 4n * 10n ** 14n },
      { token: TOKEN, amount: 5_000_000n },
    ]
    const done = await connect(newcomer(held))

    // Quoted without a swap, then with the one the shortfall needs.
    const [plain, swapping] = sent['/v1/quote'].map((q) => decoded(q.data as Hex).executions)
    expect(plain.map((e) => e.target)).toEqual([WALLET, a(5), a(6), RELAYER])
    expect(swapping.map((e) => e.target)).toEqual([WALLET, a(5), a(6), TOKEN, ROUTER, RELAYER])

    // R = 7 + 10^15 wei, 4·10^14 claimed: sell 1800001 tokens and 1% for at
    // least 600000000000007 wei, approving exactly what the swap spends.
    const signed = swapOf(decoded(sent['/v1/relay'][0].data as Hex).executions)
    expect(signed.approve).toEqual([ROUTER, 1_818_002n])
    expect(signed.buy).toMatchObject({
      tokenIn: TOKEN,
      recipient: a(2),
      amountIn: 1_818_002n,
      amountOutMinimum: 600_000_000_000_007n,
    })
    expect(signed.unwrap).toEqual([600_000_000_000_007n, WALLET])
    expect(done.swapped).toEqual([
      { token: TOKEN, amountIn: 1_818_002n, ethOutMin: 600_000_000_000_007n },
    ])
    expect(done.tokens).toEqual([NATIVE, TOKEN])
  })

  test('keeps the drafted swap when its quote no longer needs one', async () => {
    const dear: [number, unknown] = [200, quote(50_000, `${10n ** 15n}`)]
    const sent = relayer({
      '/v1/quote': [dear, [200, quote(50_000)]],
      '/v1/relay': [[202, { id: '0xab', status: 'queued' }]],
    })
    const held = [
      { token: NATIVE, amount: 4n * 10n ** 14n },
      { token: TOKEN, amount: 5_000_000n },
    ]
    const done = await connect(newcomer(held))
    const signed = decoded(sent['/v1/relay'][0].data as Hex)
    expect(signed.callGas).toHaveLength(6)
    expect(swapOf(signed.executions).buy.amountIn).toBe(1_818_002n)
    expect(done.swapped).toEqual([
      { token: TOKEN, amountIn: 1_818_002n, ethOutMin: 600_000_000_000_007n },
    ])
  })

  test('sells all it holds when slippage would ask for more than that', async () => {
    const priced: [number, unknown] = [200, quote(50_000, `${10n ** 15n}`)]
    relayer({ '/v1/quote': [priced, priced], '/v1/relay': [[202, { id: '0xab' }]] })
    const held = [
      { token: NATIVE, amount: 4n * 10n ** 14n },
      { token: TOKEN, amount: 1_810_000n },
    ]
    const done = await connect(newcomer(held))
    expect(done.swapped).toEqual([
      { token: TOKEN, amountIn: 1_810_000n, ethOutMin: 600_000_000_000_007n },
    ])
  })

  test('quotes no token while the claimed ETH covers the refund', async () => {
    const sent = relayer({
      '/v1/quote': [[200, quote(50_000)]],
      '/v1/relay': [[202, { id: '0xab', status: 'queued' }]],
    })
    const both = [
      { token: NATIVE, amount: ETHER },
      { token: TOKEN, amount: 5_000_000n },
    ]
    const o = newcomer(both)
    const simulateContract = async () => {
      throw new Error('no pool')
    }
    const client = { ...o.client, simulateContract } as unknown as PublicClient
    const done = await connect({ ...o, client })
    expect(done).toMatchObject({ tokens: [NATIVE, TOKEN], swapped: [] })
    expect(sent['/v1/relay']).toHaveLength(1)
  })

  test('refuses a wallet that cannot repay with what it claims, before relaying', async () => {
    const priced: [number, unknown] = [200, quote(50_000, `${10n ** 15n}`)]
    const sent = relayer({ '/v1/quote': [priced, priced, priced], '/v1/relay': [] })
    const required = 10n ** 15n + FEE
    const some = { token: NATIVE, amount: 4n * 10n ** 14n }
    const short = { name: 'BalanceTooLow', wallet: WALLET, required, handle: 'linked' }
    const tokens = { token: TOKEN, amount: 1_000_000n }
    for (const [held, worth] of [
      [[], 0n],
      [[some, tokens], some.amount + 333_333_333_333_333n],
      [[some], some.amount],
    ] as [Holding[], bigint][]) {
      await expect(connect(newcomer(held))).rejects.toMatchObject({ ...short, held: worth })
    }
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test('says that the handle stays unlinked where that keeps the escrow from repaying', async () => {
    relayer({ '/v1/quote': [[200, quote(1)]] })
    const o = reading(ethOnly, { walletRegistry: () => failedRead(REVERTS) })
    const short = { name: 'BalanceTooLow', wallet: WALLET, held: 0n, handle: 'unlinked' }
    await expect(connect(o)).rejects.toMatchObject(short)
  })

  test('repays from the ETH already at the wallet address when nothing waits for the handle', async () => {
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const o = newcomer([])
    const client = { ...o.client, getBalance: async () => FEE + 1000n } as unknown as PublicClient
    await expect(connect({ ...o, client })).resolves.toMatchObject({ created: true, tokens: [] })
    const { executions } = decoded(sent['/v1/relay'][0].data as Hex)
    expect(executions.map((e) => e.target)).toEqual([WALLET, a(5), RELAYER])
  })

  test('quotes again once on GasLimitTooLow', async () => {
    const sent = relayer({
      '/v1/quote': [
        [200, quote(50_000)],
        [200, quote(60_000)],
      ],
      '/v1/relay': [GAS_LIMIT_TOO_LOW, [202, { id: '0xcd', status: 'queued' }]],
    })
    const { quote: used } = await connect(ethOnly)
    expect(used.callGas).toEqual([60_000, 1, 2, 3])
    expect(decoded(sent['/v1/relay'][1].data as Hex).callGas).toEqual([60_000n, 1n, 2n, 3n])

    relayer({
      '/v1/quote': [
        [200, quote(50_000)],
        [200, quote(60_000)],
      ],
      '/v1/relay': [GAS_LIMIT_TOO_LOW, GAS_LIMIT_TOO_LOW],
    })
    await expect(connect(ethOnly)).rejects.toMatchObject({ name: 'GasLimitTooLow' })
  })

  test('the retry prices from scratch, so a refund the swap no longer needs signs no swap', async () => {
    const dear: [number, unknown] = [200, quote(50_000, `${10n ** 15n}`)]
    const sent = relayer({
      '/v1/quote': [dear, dear, [200, quote(60_000)]],
      '/v1/relay': [GAS_LIMIT_TOO_LOW, [202, { id: '0xcd', status: 'queued' }]],
    })
    const held = [
      { token: NATIVE, amount: 4n * 10n ** 14n },
      { token: TOKEN, amount: 5_000_000n },
    ]
    const done = await connect(newcomer(held))
    const [first, retried] = sent['/v1/relay'].map((r) => decoded(r.data as Hex))
    expect(first.callGas).toHaveLength(6)
    expect(retried.executions.map((e) => e.target)).toEqual([WALLET, a(5), a(6), RELAYER])
    expect(retried.callGas).toEqual([60_000n, 1n, 2n, 3n])
    expect(done.swapped).toEqual([])
  })

  test('refuses floors that are not one per call, before relaying', async () => {
    // Not `relayer`, which answers one floor per drafted call.
    const relayed: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      relayed.push(url.pathname)
      const body = url.pathname === '/v1/config' ? config : { ...quote(1), callGas: [1, 2, 3] }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    })
    await expect(connect(ethOnly)).rejects.toMatchObject({
      name: 'QuoteOutOfBounds',
      field: 'callGas',
      quoted: 3n,
      bound: 4n,
    })
    expect(relayed).not.toContain('/v1/relay')
  })

  describe('refuses a quote outside its bounds, before relaying', () => {
    const onlyOracle = async ({ address }: { address: Address }) =>
      address === ORACLE ? '0x01' : '0x'
    const refused = async (q: object, bounds?: QuoteBounds) => {
      const sent = relayer({ '/v1/quote': [[200, q]], '/v1/relay': [] })
      const error = await connect({ ...ethOnly, bounds }).catch((e) => e)
      expect(sent['/v1/relay']).toBeUndefined()
      return error
    }
    test('a gas limit over 2^24, or over maxGasLimit', async () => {
      const big = { ...quote(1), gasLimit: 2 ** 24 + 1 }
      expect(await refused(big)).toMatchObject({ field: 'gasLimit', bound: 2n ** 24n })
      expect(await refused(quote(1), { maxGasLimit: 899_999 })).toMatchObject({
        field: 'gasLimit',
        quoted: 900_000n,
      })
    })
    test('a fee over ten times the base fee and tip, or over maxFeeMultiple', async () => {
      // Base fee 1 gwei, tip 0.1 gwei.
      const dear = { ...quote(1), maxFeePerGas: `${11n * 10n ** 9n + 1n}` }
      expect(await refused(dear)).toMatchObject({ field: 'maxFeePerGas', bound: 11n * 10n ** 9n })
      const fair = { ...quote(1), maxFeePerGas: `${2n * 10n ** 9n}` }
      expect(await refused(fair, { maxFeeMultiple: 1.5 })).toMatchObject({
        field: 'maxFeePerGas',
        bound: 165n * 10n ** 7n,
      })
    })
    test('a fee over ten times the market, when bounds.maxFeePerGas is higher', async () => {
      const between = { ...quote(1), maxFeePerGas: `${11n * 10n ** 9n + 1n}` }
      expect(await refused(between, { maxFeePerGas: 20n * 10n ** 9n })).toMatchObject({
        field: 'maxFeePerGas',
        bound: 11n * 10n ** 9n,
      })
    })
    /// `ethOnly` on a chain whose base fee is `base` and tip `tip`.
    const market = (base: bigint, tip: bigint): Connect => ({
      ...ethOnly,
      client: {
        ...ethOnly.client,
        getBlock: async () => ({ timestamp: BigInt(NOW), baseFeePerGas: base }),
        estimateMaxPriorityFeePerGas: async () => tip,
      } as unknown as PublicClient,
    })
    test('a fee over MIN_FEE_CAP where ten times the market is less, or over maxFeePerGas', async () => {
      // Eden testnet: a 7 wei base fee, no tip, quoted as grown over 12 s of 100 ms blocks.
      const eden = market(7n, 0n)
      const grown = { ...quote(1), maxFeePerGas: '14482410' }
      relayer({ '/v1/quote': [[200, grown]], '/v1/relay': [[202, { id: '0xab' }]] })
      await expect(connect(eden)).resolves.toMatchObject({ id: '0xab' })
      const sent = relayer({
        '/v1/quote': [[200, { ...quote(1), maxFeePerGas: `${MIN_FEE_CAP + 1n}` }]],
        '/v1/relay': [],
      })
      await expect(connect(eden)).rejects.toMatchObject({
        field: 'maxFeePerGas',
        bound: MIN_FEE_CAP,
      })
      expect(sent['/v1/relay']).toBeUndefined()
      relayer({ '/v1/quote': [[200, grown]], '/v1/relay': [] })
      const lower = { ...eden, bounds: { maxFeePerGas: 10n ** 7n } }
      await expect(connect(lower)).rejects.toMatchObject({
        field: 'maxFeePerGas',
        bound: 10n ** 7n,
      })
    })
    test('a fee over ten times the market where that is over MIN_FEE_CAP', async () => {
      // Base: a 0.01 gwei base fee and a 0.001 gwei tip.
      relayer({
        '/v1/quote': [[200, { ...quote(1), maxFeePerGas: `${11n * 10n ** 7n + 1n}` }]],
        '/v1/relay': [],
      })
      await expect(connect(market(10n ** 7n, 10n ** 6n))).rejects.toMatchObject({
        field: 'maxFeePerGas',
        bound: 11n * 10n ** 7n,
      })
    })
    test('a refund over what its gas, fee and L1 bound price', async () => {
      const inflated = { ...quote(1), maxFeePerGas: '1', l1FeeBound: '5', minRefund: '900006' }
      expect(await refused(inflated)).toMatchObject({
        name: 'QuoteOutOfBounds',
        field: 'minRefund',
        quoted: 900_006n,
        bound: 900_005n,
      })
    })
    test("an L1 bound over twice the chain's oracle, or over l1Margin times it", async () => {
      const sizes: bigint[] = []
      const oracle = {
        ...ethOnly,
        client: {
          ...ethOnly.client,
          getCode: onlyOracle,
          readContract: async (c: { functionName: string; args: [bigint] }) => {
            if (c.functionName !== 'getL1FeeUpperBound')
              return ethOnly.client.readContract(c as never)
            sizes.push(c.args[0])
            return 1000n
          },
        } as unknown as PublicClient,
      }
      const l1 = (bound: number) => ({
        ...quote(1),
        maxFeePerGas: '1',
        l1FeeBound: `${bound}`,
        minRefund: `${900_000 + bound}`,
      })
      relayer({ '/v1/quote': [[200, l1(2001)]], '/v1/relay': [] })
      await expect(connect(oracle)).rejects.toMatchObject({
        field: 'l1FeeBound',
        quoted: 2001n,
        bound: 2000n,
      })
      const sent = relayer({ '/v1/quote': [[200, l1(2000)]], '/v1/relay': [[202, { id: '0xab' }]] })
      await expect(connect(oracle)).resolves.toMatchObject({ id: '0xab' })
      // The relayer's unsigned transaction at nonce 2^64 - 1 and fees 2^128 - 1, its
      // data the draft's `createAndExecute`: selector, five heads, the draft's length
      // and its padded bytes.
      const draft = (sent['/v1/quote'][0].data as string).length / 2 - 1
      const most = toHex(2n ** 128n - 1n)
      const fields = [
        toHex(config.chainId),
        toHex(2n ** 64n - 1n),
        most,
        most,
        toHex(900_000),
        FACTORY,
        toHex(FEE),
        toHex(new Uint8Array(4 + 6 * 32 + Math.ceil(draft / 32) * 32)),
        [],
      ]
      expect(sizes[1]).toBe(BigInt(1 + size(toRlp(fields as Hex[]))))
      relayer({ '/v1/quote': [[200, l1(1500)]], '/v1/relay': [] })
      await expect(connect({ ...oracle, bounds: { l1Margin: 1.3 } })).rejects.toMatchObject({
        field: 'l1FeeBound',
        bound: 1300n,
      })
    })
    test('any L1 bound where the chain has no oracle', async () => {
      const l1 = {
        ...quote(1),
        maxFeePerGas: '1',
        l1FeeBound: `${ETHER}`,
        minRefund: `${900_000n + ETHER}`,
      }
      expect(await refused(l1)).toMatchObject({ field: 'l1FeeBound', quoted: ETHER, bound: 0n })
    })
    test('a refund, with the login fee, surcharge and debt, over maxRefund', async () => {
      expect(await refused(quote(1), { maxRefund: FEE + 999n })).toMatchObject({
        field: 'refund',
        quoted: FEE + 1000n,
        bound: FEE + 999n,
      })
      const owed = { ...quote(1), surcharge: '100', debt: '50' }
      expect(await refused(owed, { maxRefund: FEE + 1149n })).toMatchObject({
        field: 'refund',
        quoted: FEE + 1150n,
      })
    })
    test("a surcharge over the config's feePercent of minRefund, or over bounds.feePercent", async () => {
      const dear = { ...quote(1), surcharge: '101' }
      expect(await refused(dear)).toMatchObject({ field: 'surcharge', quoted: 101n, bound: 100n })
      const fair = { ...quote(1), surcharge: '60' }
      expect(await refused(fair, { feePercent: 5 })).toMatchObject({
        field: 'surcharge',
        bound: 50n,
      })
    })
    test('a surcharge over 10% of minRefund, whatever the config, unless bounds.feePercent raises it', async () => {
      const raised = { ...config, feePercent: 50 }
      const dear = { ...quote(1), surcharge: '101' }
      relayer({ '/v1/config': [[200, raised]], '/v1/quote': [[200, dear]], '/v1/relay': [] })
      await expect(connect(ethOnly)).rejects.toMatchObject({
        name: 'QuoteOutOfBounds',
        field: 'surcharge',
        quoted: 101n,
        bound: 100n,
      })
      relayer({
        '/v1/config': [[200, raised]],
        '/v1/quote': [[200, dear]],
        '/v1/relay': [[202, { id: '0xab' }]],
      })
      const bounds = { feePercent: 50 }
      await expect(connect({ ...ethOnly, bounds })).resolves.toMatchObject({ id: '0xab' })
    })
    test('a debt over one batch at the gas, fee and L1 bounds', async () => {
      // 2^24 gas at ten times the 1.1 gwei market, no L1 fee.
      const most = 2n ** 24n * 11n * 10n ** 9n
      expect(await refused({ ...quote(1), debt: `${most + 1n}` })).toMatchObject({
        name: 'QuoteOutOfBounds',
        field: 'debt',
        quoted: most + 1n,
        bound: most,
      })
    })
    test("a debt over one batch, its L1 bound twice the chain's oracle", async () => {
      const oracle = {
        ...ethOnly.client,
        getCode: onlyOracle,
        readContract: async (c: { functionName: string }) =>
          c.functionName === 'getL1FeeUpperBound' ? 1000n : ethOnly.client.readContract(c as never),
      } as unknown as PublicClient
      const most = 2n ** 24n * 11n * 10n ** 9n + 2000n
      relayer({ '/v1/quote': [[200, { ...quote(1), debt: `${most + 1n}` }]], '/v1/relay': [] })
      await expect(connect({ ...ethOnly, client: oracle })).rejects.toMatchObject({
        field: 'debt',
        quoted: most + 1n,
        bound: most,
      })
    })
  })

  test('posts the same relay again after a 502 or a network error', async () => {
    const sent = relayer({
      '/v1/quote': [[200, quote(1)]],
      '/v1/relay': [
        [502, 'bad gateway'],
        [0, null],
        [202, { id: '0xab', status: 'queued' }],
      ],
    })
    await expect(connect(ethOnly)).resolves.toMatchObject({ id: '0xab' })
    const [first, ...again] = sent['/v1/relay']
    expect(again).toEqual([first, first])

    relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': Array(3).fill([503, {}]) })
    await expect(connect(ethOnly)).rejects.toMatchObject({ status: 503 })
  }, 10_000)

  test('refuses a relayer of another registry or factory, which gets no payload', async () => {
    // Its factory would name a stranger's contract as the account's first wallet.
    const seen: string[] = []
    for (const [name, own] of Object.entries({ registry: REGISTRY, factory: FACTORY })) {
      const sent = relayer({ '/v1/config': [[200, { ...config, [name]: a(50) }]] })
      const refused = `the relayer's ${name} is ${a(50)}, the chain's is ${own}`
      await expect(connect(watched(ethOnly, seen))).rejects.toThrow(refused)
      expect([sent, seen]).toEqual([{}, []])
    }
  })

  test.each([
    ['no wallet', client],
    ['a wallet that never had a session', existingWallet(ETHER)],
  ])('one login is enough for OnboardingClosed, with %s', async (_, on) => {
    const closed = { name: 'OnboardingClosed', message: 'not on this network' }
    const sent = relayer({ '/v1/quote': [[400, { error: closed }]] })
    const refused = await connect({ ...ethOnly, client: on }).catch((e) => e)
    expect(refused).toBeInstanceOf(OnboardingClosed)
    expect(refused).toBeInstanceOf(RelayerError)
    expect(refused).toMatchObject({ status: 400, name: 'OnboardingClosed' })
    expect(Object.keys(sent)).toEqual(['/v1/quote'])
  })

  test('a refusal is a RelayerError with its status, name and args', async () => {
    relayer({
      '/v1/quote': [[200, quote(1)]],
      '/v1/relay': [
        [409, { error: { name: 'IdentityBusy', message: 'busy', args: { id: '0xef' } } }],
      ],
    })
    const refused = await connect(ethOnly).catch((e) => e)
    expect(refused).toBeInstanceOf(RelayerError)
    expect(refused).toMatchObject({
      status: 409,
      name: 'IdentityBusy',
      message: 'busy',
      args: { id: '0xef' },
    })
  })
})

test('keeps the path of a relayer URL', async () => {
  const asked: string[] = []
  vi.stubGlobal('fetch', async (url: URL) => {
    asked.push(url.href)
    return Response.json(config)
  })
  await relayerConfig('http://relayer.test/api')
  await relayerConfig('http://relayer.test/api/')
  expect(asked).toEqual(['http://relayer.test/api/v1/config', 'http://relayer.test/api/v1/config'])
})

describe('waitFor', () => {
  /// A chain where the wallet has `code` and, if `live`, `key`'s session.
  const chain = (code: Hex, live: boolean) =>
    ({
      getBlockNumber: async () => 42n,
      getCode: async () => code,
      readContract: async () => ({ identity: live ? ID : zeroHash }),
      getBalance: async () => ETHER,
    }) as unknown as PublicClient
  const connected = {
    wallet: WALLET,
    key: k.address,
    native: NATIVE,
    tokens: [NATIVE],
    deadline: NOW + 2,
  }
  const wait = (client?: PublicClient) =>
    waitFor('http://relayer.test', ID, { intervalMs: 1, timeoutMs: 50, client, connected })
  const path = `/v1/relay/${ID}`
  const included = [200, { status: 'included', txHashes: ['0x01'], blockNumber: 7 }]

  test('polls through a 502, a 408 and a network error', async () => {
    relayer({
      [path]: [[502, 'bad gateway'], [408, {}], [0, null], included] as [number, unknown][],
    })
    await expect(wait()).resolves.toEqual({ txHashes: ['0x01'], blockNumber: 7, holdings: [] })
  })

  test('a reverted inclusion and a failure throw', async () => {
    const reverted = [200, { status: 'included', txHashes: [], blockNumber: 7, reverted: true }]
    relayer({ [path]: [reverted as [number, unknown]] })
    await expect(wait()).rejects.toMatchObject({ name: 'Reverted' })
    const error = { name: 'RefundTooLow', message: 'm', args: { refund: '1' } }
    relayer({ [path]: [[200, { status: 'failed', txHashes: [], error }]] })
    await expect(wait()).rejects.toMatchObject({ name: 'RefundTooLow', args: { refund: '1' } })
  })

  test('a reverted inclusion settles from the chain once the batch landed anyway', async () => {
    // Another sender's copy of the signed batch landed first; the relayer's own transaction reverted.
    const reverted = [
      200,
      { status: 'included', txHashes: ['0x02'], blockNumber: 7, reverted: true },
    ]
    relayer({ [path]: [reverted as [number, unknown]] })
    await expect(wait(chain('0x01', true))).resolves.toMatchObject({
      txHashes: [],
      blockNumber: 42,
    })
    relayer({ [path]: [reverted as [number, unknown]] })
    await expect(wait(chain('0x01', false))).rejects.toMatchObject({ name: 'Reverted' })
  })

  test('a reverted inclusion waits for the client to reach its block before reading the chain', async () => {
    // The client's RPC is one block behind the relayer's receipt; the landing is in that block.
    const heads = [6n, 7n]
    const behind = {
      getBlockNumber: async () => heads.shift() ?? 7n,
      getCode: async ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber >= 7n ? '0x01' : '0x',
      readContract: async () => ({ identity: ID }),
      getBalance: async () => ETHER,
    } as unknown as PublicClient
    const reverted = [
      200,
      { status: 'included', txHashes: ['0x02'], blockNumber: 7, reverted: true },
    ]
    relayer({ [path]: [reverted as [number, unknown]] })
    await expect(wait(behind)).resolves.toMatchObject({ txHashes: [], blockNumber: 7 })
  })

  test('a landed batch waits for the client to reach its block before reading balances', async () => {
    const heads = [6n, 7n]
    const behind = {
      getBlockNumber: async () => heads.shift() ?? 7n,
      getBalance: async ({ blockNumber }: { blockNumber: bigint }) => {
        if (blockNumber > 7n - BigInt(heads.length)) throw new Error('block not found')
        return ETHER
      },
    } as unknown as PublicClient
    relayer({ [path]: [included as [number, unknown]] })
    await expect(wait(behind)).resolves.toMatchObject({ blockNumber: 7 })
  })

  test('a timeoutMs past the timer limit still waits for the relayer', async () => {
    relayer({ [path]: [[502, 'bad gateway'], included] as [number, unknown][] })
    const options = { intervalMs: 5, timeoutMs: 2 ** 31 }
    await expect(waitFor('http://relayer.test', ID, options)).resolves.toMatchObject({
      blockNumber: 7,
    })
  })

  test('timeoutMs bounds a request the relayer never answers, and aborts it', async () => {
    let aborted = false
    vi.stubGlobal('fetch', (_: URL, init: RequestInit) => {
      init.signal?.addEventListener('abort', () => {
        aborted = true
      })
      return new Promise(() => {})
    })
    await expect(waitFor('http://relayer.test', ID, { timeoutMs: 20 })).rejects.toThrow(
      'did not settle in 20 ms',
    )
    expect(aborted).toBe(true)
  })

  test('a cancellation throws with its deadline, after it once a client reads the chain', async () => {
    const cancelled: [number, unknown] = [200, { status: 'cancelled', txHashes: [] }]
    relayer({ [path]: [cancelled] })
    await expect(wait()).rejects.toMatchObject({ name: 'Cancelled', args: { deadline: NOW + 2 } })
    // Blocks at NOW + 1, + 2, + 3: only the last is past the deadline.
    const passing = (live: boolean) => {
      let time = NOW
      const reads = { time: 0 }
      const c = {
        ...chain('0x01', live),
        getBlock: async () => {
          reads.time = ++time
          return { timestamp: BigInt(time) }
        },
      } as unknown as PublicClient
      return { c, reads }
    }
    const late = passing(true)
    relayer({ [path]: [cancelled] })
    await expect(wait(late.c)).resolves.toMatchObject({ txHashes: [], blockNumber: 42 })
    expect(late.reads.time).toBe(NOW + 3)
    relayer({ [path]: [cancelled] })
    await expect(wait(passing(false).c)).rejects.toMatchObject({ name: 'Cancelled' })
  })

  test('once dropped, settles from the chain once the key has its session', async () => {
    relayer({ [`/v1/relay/${ID}`]: [UNKNOWN_REQUEST] })
    await expect(wait(chain('0x01', true))).resolves.toEqual({
      txHashes: [],
      blockNumber: 42,
      holdings: [{ token: NATIVE, amount: ETHER }],
    })
  })

  test('once dropped, throws RequestDropped while the wallet has no code or the key no session', async () => {
    for (const client of [chain('0x', true), chain('0x01', false)]) {
      relayer({ [`/v1/relay/${ID}`]: Array(100).fill(UNKNOWN_REQUEST) })
      await expect(wait(client)).rejects.toMatchObject({ status: 404, name: 'RequestDropped' })
    }
  })

  test('once dropped, a request with further keys settles once each has its session', async () => {
    const extra = privateKeyToAccount(generatePrivateKey()).address
    const chain = (identity: Hex) =>
      ({
        getBlockNumber: async () => 42n,
        getCode: async () => '0x01',
        readContract: async ({ args: [key] }: { args: [Hex] }) =>
          key === extra ? { identity } : { identity: ID },
        getBalance: async () => ETHER,
      }) as unknown as PublicClient
    const further = [{ session: extra }, { more: [{ key: extra, handle: 'linked' as const }] }]
    for (const keys of further) {
      const settled = (identity: Hex) => {
        relayer({ [path]: [UNKNOWN_REQUEST] })
        const options = {
          timeoutMs: 50,
          client: chain(identity),
          connected: { ...connected, ...keys },
        }
        return waitFor('http://relayer.test', ID, options)
      }
      await expect(settled(ID)).resolves.toMatchObject({ blockNumber: 42 })
      await expect(settled(zeroHash)).rejects.toMatchObject({ name: 'RequestDropped' })
    }
  })

  test('without a client, UnknownRequest throws', async () => {
    relayer({ [`/v1/relay/${ID}`]: [UNKNOWN_REQUEST] })
    await expect(waitFor('http://relayer.test', ID)).rejects.toMatchObject({
      name: 'UnknownRequest',
    })
  })
})

describe('connectTransactionData', () => {
  const p = { chainId: 31337, registry: REGISTRY, key: k.address, policy: ethOnly.policy }
  const login = (wallet: Address) => ({
    domain: ADD_SESSION_DOMAIN,
    data: walletTransactionData(31337, wallet, wallet, k.address, ethOnly.policy),
  })

  test("names no wallet: a login of the key, and the handle's link through the chain's registry", () => {
    const entries = [login(zeroAddress), bindWalletOperation(31337, REGISTRY)]
    expect(connectTransactionData(p)).toBe(encodeOperationList(entries))
  })

  test('names a replacement twice, so that the wallet left behind can spend neither entry', () => {
    const data = connectTransactionData({ ...p, replacement: { salt: 1n, wallet: WALLET } })
    expect(data).toBe(encodeOperationList([login(WALLET), bindOperation(WALLET)]))
  })

  test('refuses a policy that is not admin, before anyone logs in for it', () => {
    const policy = { ...ethOnly.policy, admin: false }
    expect(() => connectTransactionData({ ...p, policy })).toThrow('admin')
  })
})

describe('connect, a returning user', () => {
  const k2 = privateKeyToAccount(generatePrivateKey())
  const login = (held: bigint): Connect =>
    proved({
      ...ethOnly,
      client: existingWallet(held),
      signer: { key: k2.address, sign: (hash) => k2.sign({ hash }) },
    })
  const priced: Answer = [200, quote(40_000)]
  const relays: Answer = [202, { id: '0xab', status: 'queued' }]

  test("the new key alone signs the login and the refund, under the wallet's domain", async () => {
    const sent = relayer({ '/v1/quote': [priced], '/v1/relay': [relays] })
    const done = await connect(login(ETHER))
    expect(done).toMatchObject({ wallet: WALLET, created: false, key: k2.address, tokens: [] })
    expect(done).toMatchObject({ handle: 'linked', loginFee: FEE, gasRefund: 1000n })

    const relay = sent['/v1/relay'][0]
    expect([sent['/v1/quote'][0].create, relay.create]).toEqual([undefined, undefined])
    const signed = signedByExisting(relay)
    expect([signed.value, signed.callGas, signed.deadline]).toEqual([FEE, [40_000n, 1n], NOW + 75])
    const [head, refund] = signed.executions
    expect([head.target, head.value]).toEqual([WALLET, FEE])
    expect(refund).toEqual({ target: RELAYER, value: FEE + 1000n, callData: '0x' })
    expect(signed.signatures.map((s) => s.key)).toEqual([k2.address.toLowerCase()])
    const [{ signature }] = signed.signatures
    expect(await recoverAddress({ hash: signed.digest, signature })).toBe(k2.address)
  })

  /// The registry names `WALLET`, which `identity` opened at `salt`: by default not the identity
  /// that logs in, whose first wallet is `a(12)`.
  const secondIdentity = (identity: Hex, salt = 0n) => ({
    walletAddress: (_: Hex, idNode: Hex, at: bigint) =>
      idNode === identity && at === salt ? WALLET : a(12),
    genesisIdentity: [zeroHash, identity, salt],
  })
  const OTHER_ID = `0x${'22'.repeat(32)}` as Hex

  test('a linked second identity signs in to the wallet it is linked to, once the page names it', async () => {
    const sent = relayer({ '/v1/quote': [priced], '/v1/relay': [relays] })
    const unlinked = [zeroAddress, 0n]
    const reads = { ...secondIdentity(OTHER_ID), idBinding: unlinked, handleBinding: unlinked }
    const done = await connect({ ...reading(login(ETHER), reads), wallet: WALLET })
    expect(done).toMatchObject({ wallet: WALLET, created: false, handle: 'linked' })
    expect(sent['/v1/relay'][0]).toMatchObject({ wallet: WALLET })
    expect(sent['/v1/relay'][0].create).toBeUndefined()
  })

  test('a wallet that is not the first of the account, unnamed by the page, gets no payload', async () => {
    // Its owner needs the login's proof alone to take the handle. One phished login moves the
    // account to a wallet at another salt, past the threshold of the one it had.
    const seen: string[] = []
    const at = (reads: Record<string, unknown>, o: Partial<Connect> = {}) =>
      watched(reading({ ...login(ETHER), ...o }, reads), seen)
    for (const o of [
      at(secondIdentity(OTHER_ID)),
      at(secondIdentity(OTHER_ID), { wallet: a(12) }),
      at(secondIdentity(ID, 7n)),
      // Before a second login is asked for on its behalf.
      at({ ...secondIdentity(OTHER_ID), threshold: 2 }),
      // The page expects another wallet than the identity's own.
      at({}, { wallet: a(12) }),
    ]) {
      const sent = relayer({})
      const e = await connect(o).catch((e) => e)
      expect(e).toBeInstanceOf(WalletUnconfirmed)
      expect(e.wallet).toBe(WALLET)
      expect([sent, seen]).toEqual([{}, []])
    }
  })

  test("the first wallet, once the account's next one was used, needs the page's word", async () => {
    // The person left it for that one, and a phished login brought it back, the ID's link too.
    const LATER = a(16)
    const later = (opener: Hex) => ({
      walletAddress: (_: Hex, idNode: Hex, salt: bigint) =>
        idNode === opener ? [WALLET, LATER][Number(salt)] : [a(12), a(17)][Number(salt)],
      genesisIdentity: [zeroHash, opener, 0n],
      idBinding: [WALLET, 1n],
      handleBinding: [WALLET, 1n],
    })
    const other = proved({ ...ethOnly, idNode: OTHER_ID })
    const seen: string[] = []
    const used = (wallet: Address) => ({ hadSession: (at: Address) => at === wallet })
    for (const o of [
      reading(login(ETHER), { ...later(ID), ...used(LATER) }),
      reading({ ...login(ETHER), more: [other] }, { ...later(OTHER_ID), ...used(LATER) }),
    ]) {
      const sent = relayer({})
      const e = await connect(watched(o, seen)).catch((e) => e)
      expect(e).toBeInstanceOf(WalletUnconfirmed)
      expect([e.wallet, sent, seen]).toEqual([WALLET, {}, []])
    }
    // Confirmed by the page, or while no login has used the next one of the account that opened it.
    for (const o of [
      { ...reading(login(ETHER), { ...later(ID), ...used(LATER) }), wallet: WALLET },
      reading(login(ETHER), { ...later(ID), ...used(WALLET) }),
      reading({ ...login(ETHER), more: [other] }, { ...later(OTHER_ID), ...used(a(17)) }),
    ]) {
      relayer({ '/v1/quote': [priced], '/v1/relay': [relays] })
      await expect(connect(o)).resolves.toMatchObject({ wallet: WALLET, handle: 'linked' })
    }
  })

  test('a retry of a batch that landed says so, and shows the login to nobody', async () => {
    const seen: string[] = []
    const o = { ...login(ETHER), session: { key: k.address, policy: ethOnly.policy } }
    /// `connect` where the wallet has the sessions of `keys`.
    const again = (keys: Hex[], reads = {}) => {
      const sessionOf = (key: Hex) => ({ identity: keys.includes(key) ? ID : zeroHash })
      return connect(watched(reading(o, { sessionOf, ...reads }), seen))
    }
    const sent = relayer({})
    const e = await again([k2.address, k.address]).catch((e) => e)
    expect(e).toBeInstanceOf(AlreadyConnected)
    expect([e.wallet, sent, seen]).toEqual([WALLET, {}, []])
    // A wallet that the page has yet to confirm may say anything.
    const stranger = again([k2.address, k.address], secondIdentity(OTHER_ID))
    await expect(stranger).rejects.toBeInstanceOf(WalletUnconfirmed)
    // The batch adds both keys or none.
    relayer({ '/v1/quote': [priced], '/v1/relay': [relays] })
    await expect(again([k.address])).resolves.toMatchObject({ id: '0xab' })
  })

  test('refuses an identity whose wallet is no factory wallet, before quoting', async () => {
    const elsewhere = { name: 'IdentityElsewhere', wallet: WALLET }
    for (const genesisIdentity of [
      // An EIP-7702 account has no genesis.
      [zeroHash, zeroHash, 0n],
      () => failedRead(REVERTS),
      () => failedRead(),
      () => oddRead(GENESIS, 1n),
      ...HALTS.map((halt) => () => failedRead(halt)),
    ]) {
      const sent = relayer({})
      const o = reading(login(ETHER), { ...secondIdentity(OTHER_ID), genesisIdentity })
      await expect(connect(o)).rejects.toMatchObject(elsewhere)
      expect(sent).toEqual({})
    }
    // A node that cannot answer says nothing of the wallet, whether or not it says why.
    relayer({})
    const genesisIdentity = () => failedRead({ code: -32603, message: 'header not found' })
    const down = reading(login(ETHER), { ...secondIdentity(OTHER_ID), genesisIdentity })
    await expect(connect(down)).rejects.toThrow('header not found')
    const mute = { genesisIdentity: () => failedRead({ code: -32603 } as never) }
    const silent = await connect(reading(down, mute)).catch((e) => e)
    expect(silent).toBeInstanceOf(BaseError)
  })

  test("a failed read of the login's fee does not quote the payload", async () => {
    relayer({})
    const quoteFor = (...args: unknown[]) =>
      oddRead({ abi: walletRegistryAbi, functionName: 'quoteFor', args })
    const o = reading(login(ETHER), { quoteFor })
    const e = await connect(o).catch((e) => e)
    expect(e.message).toBe('The contract function "quoteFor" reverted.')
    expect(e.cause).toBeUndefined()
  })

  test("repays the identity's debt in its refund", async () => {
    const sent = relayer({
      '/v1/quote': [[200, { ...quote(1), debt: '50' }]],
      '/v1/relay': [relays],
    })
    await expect(connect(login(ETHER))).resolves.toMatchObject({ debt: 50n })
    const signed = signedByExisting(sent['/v1/relay'][0])
    expect(signed.executions[1]).toMatchObject({ target: RELAYER, value: FEE + 1050n })
  })

  test('the retry of a GasLimitTooLow checks the wallet can still repay', async () => {
    const sent = relayer({
      '/v1/quote': [priced, [200, quote(1, '2000')]],
      '/v1/relay': [GAS_LIMIT_TOO_LOW],
    })
    await expect(connect(login(FEE + 1000n))).rejects.toMatchObject({
      name: 'BalanceTooLow',
      held: FEE + 1000n,
      required: FEE + 2000n,
    })
    expect(sent['/v1/relay']).toHaveLength(1)
  })
})

describe('releasable', () => {
  const ENTRY = a(20)
  const at = { registry: REGISTRY, platformId: zeroHash, idNode: ID }
  /// The answer where the entry names `ENTRY`, which has `code` and answers `reads`.
  const asked = (code: Hex, reads: Record<string, unknown> = {}) => {
    const names = { walletFor: ENTRY, genesisIdentity: [zeroHash, zeroHash, 0n], ...reads }
    const { client: on } = reading({ ...ethOnly, client }, names)
    return releasable({ ...at, client: { ...on, getCode: async () => code } as PublicClient })
  }
  const account = concat(['0xef0100', a(21)])
  const failed = () => failedRead()

  test('nothing where the entry is empty, or a wallet of the factory', async () => {
    const none = { walletFor: WALLET, genesisIdentity: failed }
    await expect(asked('0x', none)).resolves.toBeUndefined()
    const walletAddress = (_: Hex, __: Hex, salt: bigint) => (salt === 7n ? ENTRY : WALLET)
    const wallet = { walletAddress, genesisIdentity: [zeroHash, ID, 7n] }
    await expect(asked('0x01', wallet)).resolves.toBeUndefined()
  })

  test('nothing where an EIP-7702 account links the identity, and it once that is over', async () => {
    await expect(asked(account, { isLinked: true })).resolves.toBeUndefined()
    await expect(asked(account, { isLinked: false })).resolves.toBe(ENTRY)
    await expect(asked(account, { isLinked: failed })).resolves.toBe(ENTRY)
    await expect(asked('0x', { isLinked: failed })).resolves.toBe(ENTRY)
  })

  test("a stranger's contract, whatever it says of itself", async () => {
    await expect(asked('0x01', { isLinked: true })).resolves.toBe(ENTRY)
    const odd = { genesisIdentity: () => oddRead(GENESIS, 1n) }
    await expect(asked('0x01', odd)).resolves.toBe(ENTRY)
    await expect(asked(account, { isLinked: () => oddRead(IS_LINKED, 2n) })).resolves.toBe(ENTRY)
    for (const halt of HALTS) {
      const halts = () => failedRead(halt)
      await expect(asked('0x01', { genesisIdentity: halts })).resolves.toBe(ENTRY)
      await expect(asked(account, { isLinked: halts })).resolves.toBe(ENTRY)
    }
  })

  test('a node that cannot say rejects', async () => {
    const down = () => failedRead({ code: -32603, message: 'header not found' })
    for (const reads of [{ genesisIdentity: down }, { isLinked: down }]) {
      await expect(asked(account, reads)).rejects.toThrow('header not found')
    }
  })
})

describe('connect with several logins', () => {
  const [k1, k2, k3, k4] = [0, 1, 2, 3].map(() => privateKeyToAccount(generatePrivateKey()))
  const [X, GITHUB, TELEGRAM, GOOGLE] = ['aa', 'bb', 'cc', 'dd'].map(
    (b) => `0x${b.repeat(32)}` as Hex,
  )
  const node = (platformId: Hex, of: 'id' | 'handle') => keccak256(concat([platformId, toHex(of)]))
  const HOUR = NOW + 3600
  const login = (platformId: Hex, k: typeof k1, expiresAt?: number): Login =>
    proved({
      proof: { platformId, verifierVersion: 1, payload: '0x' },
      expiresAt,
      idNode: node(platformId, 'id'),
      handleNode: node(platformId, 'handle'),
      signer: { key: k.address, sign: (hash) => k.sign({ hash }) },
      policy: ethOnly.policy,
    })
  const [x, github] = [login(X, k1, HOUR), login(GITHUB, k2, HOUR + 60)]
  /// A connect of `first` and `more` to `WALLET` at threshold 2, every handle linked to it.
  const at2 = (first: Login, more: Login[], reads = {}, held: Holding[] = []): Connect =>
    reading(
      { ...ethOnly, client: holding(held, existingWallet(ETHER)), ...first, more },
      { threshold: 2, ...reads },
    )
  const relayed = async (o: Connect) => {
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const done = await connect(o)
    return { done, sent, signed: signedByExisting(sent['/v1/relay'][0]) }
  }
  const refused = async (o: Connect) => {
    const sent = relayer({})
    const e = await connect(o).catch((e) => e)
    expect(sent).toEqual({})
    return e
  }
  const loginOf = ({ proof, policy }: Login) => {
    const { platformId, payload } = proof
    const add = calls.webWallet.addSessionByLogin(WALLET, FEE, platformId, 1, payload, policy)
    return { target: WALLET, value: FEE, callData: add.data }
  }

  test('one login below the threshold says how many platforms are missing, and until when', async () => {
    const e = await refused(at2(x, []))
    expect(e).toBeInstanceOf(MoreSignersNeeded)
    expect(e).toMatchObject({
      wallet: WALLET,
      threshold: 2,
      needed: 1,
      counted: [X],
      linked: 4,
      until: HOUR - 75,
    })
    const unknown = await refused(at2(login(X, k1), []))
    expect(unknown).toMatchObject({ needed: 1, until: undefined })
  })

  test('two platforms at the head of one batch, which both new keys sign', async () => {
    const { done, sent, signed } = await relayed(at2(x, [github]))
    expect(signed.executions.slice(0, 2)).toEqual([loginOf(x), loginOf(github)])
    expect(signed.executions.slice(2)).toEqual([
      { target: RELAYER, value: 2n * FEE + 1000n, callData: '0x' },
    ])
    expect(signed.value).toBe(2n * FEE)
    const keys = [k1.address, k2.address]
    expect(signed.signatures.map((s) => s.key)).toEqual(keys.map((k) => k.toLowerCase()))
    for (const [n, { signature }] of signed.signatures.entries()) {
      expect(await recoverAddress({ hash: signed.digest, signature })).toBe(keys[n])
    }
    expect(done).toMatchObject({ key: k1.address, handle: 'linked', loginFee: 2n * FEE })
    expect(done.more).toEqual([{ key: k2.address, handle: 'linked' }])
    // The draft is signed by neither key, and carries both.
    const draft = signedByExisting(sent['/v1/quote'][0])
    expect(draft.signatures.map((s) => s.key)).toEqual(keys.map((k) => k.toLowerCase()))
    for (const [n, { signature }] of draft.signatures.entries()) {
      expect(await recoverAddress({ hash: draft.digest, signature })).not.toBe(keys[n])
    }
  })

  test('calls each signer as the object it is', async () => {
    class Kms {
      readonly key = k1.address
      sign(hash: Hex) {
        return k1.sign({ hash: this.key === k1.address ? hash : zeroHash })
      }
    }
    await expect(relayed(at2({ ...x, signer: new Kms() }, [github]))).resolves.toBeDefined()
  })

  test('any of the logins may be the account that opened the wallet', async () => {
    const opener = (l: Login) => ({
      walletAddress: (_: Hex, idNode: Hex) => (idNode === l.idNode ? WALLET : a(12)),
      genesisIdentity: [l.proof.platformId, l.idNode, 0n],
    })
    for (const l of [x, github]) {
      await expect(relayed(at2(x, [github], opener(l)))).resolves.toBeDefined()
    }
    const e = await refused(at2(x, [github], opener(login(TELEGRAM, k3))))
    expect(e).toBeInstanceOf(WalletUnconfirmed)
  })

  test('two logins of one platform count once', async () => {
    const e = await refused(at2(x, [login(X, k2, HOUR + 60)]))
    expect(e).toBeInstanceOf(MoreSignersNeeded)
    expect(e).toMatchObject({ needed: 1, counted: [X], until: HOUR - 75 })
    expect(e.message).toContain('one platform count once')
  })

  test('logins of different wallets are refused, an account linked to none among them', async () => {
    const own = a(12)
    const walletFor = (_: Hex, idNode: Hex) => (idNode === github.idNode ? own : WALLET)
    const e = await refused(at2(x, [github], { walletFor }))
    expect(e).toBeInstanceOf(DifferentWallets)
    expect(e.logins).toEqual([
      { platformId: X, wallet: WALLET },
      { platformId: GITHUB, wallet: own },
    ])
  })

  test('a login that would expire before the batch must land is named', async () => {
    // The quote's 10 s, the queue's 60 and the inclusion window's 5.
    const e = await refused(at2(login(X, k1, NOW + 75), [github]))
    expect(e).toBeInstanceOf(LoginExpired)
    expect(e).toMatchObject({ platformId: X, expiresAt: NOW + 75 })
    const { done } = await relayed(at2(login(X, k1, NOW + 76), [github]))
    expect(done.id).toBe('0xab')
    expect(await refused(at2(login(X, k1, NOW), []))).toBeInstanceOf(LoginExpired)
    // Quoted a second later than read: the signed deadline decides.
    const later = { ...quote(1), validUntil: NOW + 11 }
    const sent = relayer({ '/v1/quote': [[200, later]] })
    const late = await connect(at2(login(X, k1, NOW + 76), [github])).catch((e) => e)
    expect(late).toBeInstanceOf(LoginExpired)
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test('one handle is linked a batch, by the last login, whose proof is verified for free', async () => {
    const reads = { idBinding: [zeroAddress, 0n] }
    const { done, signed } = await relayed(at2(x, [github], reads, [{ token: NATIVE, amount: 5n }]))
    const { payload } = x.proof
    const bind = calls.identityRegistry.bindPrivately(a(5), 0n, X, 1, payload, 0n, zeroAddress)
    const claim = calls.handleEscrow.claim(a(6), x.handleNode, [NATIVE], WALLET)
    expect(signed.executions.slice(0, -1)).toEqual([
      loginOf(github),
      loginOf(x),
      ...[bind, claim].map((c) => ({ target: c.to, value: 0n, callData: c.data })),
    ])
    expect(signed.value).toBe(2n * FEE)
    expect(done).toMatchObject({ handle: 'linked', tokens: [NATIVE], loginFee: 2n * FEE })
    expect(done.more.map((l) => l.handle)).toEqual(['unlinked'])
  })

  test.each([3, 4])(
    '%i platforms: asks for each, then sends all in one batch',
    async (threshold) => {
      // The second login expires first, and only the first one's handle is unlinked.
      const all = [
        login(X, k1, HOUR + 120),
        login(GITHUB, k2, HOUR),
        login(TELEGRAM, k3, HOUR + 60),
        login(GOOGLE, k4, HOUR + 180),
      ].slice(0, threshold)
      const [first, ...others] = all
      const idBinding = (idNode: Hex) => [idNode === first.idNode ? zeroAddress : WALLET, 0n]
      const reads = { threshold, idBinding }
      for (let n = 1; n < threshold; n++) {
        const e = await refused(at2(first, others.slice(0, n - 1), reads))
        expect(e).toBeInstanceOf(MoreSignersNeeded)
        expect(e).toMatchObject({ threshold, needed: threshold - n, linked: 4 })
        expect(e.counted).toEqual(all.slice(0, n).map((l) => l.proof.platformId))
        expect(e.until).toBe((n === 1 ? HOUR + 120 : HOUR) - 75)
      }
      const { done, signed } = await relayed(at2(first, others, reads))
      const { payload } = first.proof
      const bind = calls.identityRegistry.bindPrivately(a(5), 0n, X, 1, payload, 0n, zeroAddress)
      const fees = BigInt(threshold) * FEE
      expect(signed.executions).toEqual([
        ...others.map(loginOf),
        loginOf(first),
        { target: bind.to, value: 0n, callData: bind.data },
        { target: RELAYER, value: fees + 1000n, callData: '0x' },
      ])
      expect(signed.value).toBe(fees)
      const signers = signed.signatures.map(({ signature }) =>
        recoverAddress({ hash: signed.digest, signature }),
      )
      expect(await Promise.all(signers)).toEqual(all.map((l) => l.signer.key))
      expect(done).toMatchObject({ handle: 'linked', loginFee: fees })
      expect(done.more.map((l) => l.key)).toEqual(others.map((l) => l.signer.key))
    },
  )

  test('of three logins, the one that ran out while the others were made is named', async () => {
    const out = login(GITHUB, k2, NOW + 75)
    const e = await refused(at2(x, [out, login(TELEGRAM, k3, HOUR)], { threshold: 3 }))
    expect(e).toBeInstanceOf(LoginExpired)
    expect(e).toMatchObject({ platformId: GITHUB, expiresAt: NOW + 75 })
  })

  test('what waits for either handle repays the relayer', async () => {
    const held = { [x.handleNode]: 400n, [github.handleNode]: 700n }
    const escrowed = (handleNode: Hex, token: Address) => (token === NATIVE ? held[handleNode] : 0n)
    const poor = { ...ethOnly, client: existingWallet(0n), ...x, more: [github] }
    const { signed } = await relayed(reading(poor, { threshold: 2, escrowed }))
    const claim = (handleNode: Hex) => ({
      target: a(6),
      value: 0n,
      callData: calls.handleEscrow.claim(a(6), handleNode, [NATIVE], WALLET).data,
    })
    expect(signed.executions.slice(2, -1)).toEqual([claim(x.handleNode), claim(github.handleNode)])
  })
})

describe("connect, the handle's link", () => {
  const [ELSEWHERE, NONE] = [
    [a(13), 1n],
    [zeroAddress, 0n],
  ]
  const HERE = [WALLET, 1n]
  /// What a wallet with ETH of its own does with the handle under `reads`: the calls between the
  /// login and the refund, and the result.
  const handled = async (reads: Record<string, unknown>, o: Partial<Connect> = {}) => {
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const client = holding([{ token: NATIVE, amount: ETHER }], existingWallet(ETHER))
    const { handle } = await connect(reading({ ...ethOnly, client, ...o }, reads))
    const names = signedByExisting(sent['/v1/relay'][0]).executions.slice(1, -1)
    return [handle, names.map((e) => ({ [a(5)]: 'bind', [a(6)]: 'claim' })[e.target])]
  }

  test('links and claims while the identity is linked nowhere, or here under another handle', async () => {
    const linked = ['linked', ['bind', 'claim']]
    expect(await handled({ idBinding: NONE, handleBinding: NONE })).toEqual(linked)
    expect(await handled({ idBinding: HERE, handleBinding: NONE })).toEqual(linked)
    // The handle's last owner had it linked elsewhere.
    expect(await handled({ idBinding: NONE, handleBinding: ELSEWHERE })).toEqual(linked)
  })

  test('only claims once the handle is linked here, with or without the upgrade', async () => {
    const claims = ['linked', ['claim']]
    const linked = { idBinding: HERE, handleBinding: HERE }
    expect(await handled(linked)).toEqual(claims)
    expect(await handled({ ...linked, walletRegistry: () => failedRead(REVERTS) })).toEqual(claims)
  })

  test('leaves an identity linked elsewhere where it is, and still connects', async () => {
    const reads = { idBinding: ELSEWHERE, handleBinding: ELSEWHERE }
    expect(await handled(reads)).toEqual(['elsewhere', []])
  })

  test('leaves the link out on a network without the upgrade, and still connects', async () => {
    const free = { idBinding: NONE, handleBinding: NONE }
    for (const walletRegistry of [
      zeroAddress,
      a(14),
      () => failedRead(REVERTS),
      () => failedRead({ code: -32000, message: 'execution reverted' }),
      () => failedRead(),
    ]) {
      expect(await handled({ ...free, walletRegistry })).toEqual(['unlinked', []])
    }
  })

  test('a node that cannot say whether the network has the upgrade fails the connect', async () => {
    const walletRegistry = () => failedRead({ code: -32603, message: 'header not found' })
    await expect(handled({ idBinding: NONE, handleBinding: NONE, walletRegistry })).rejects.toThrow(
      'header not found',
    )
  })
})

describe('connect to the next salt, leaving a lost wallet', () => {
  const [LOST, NEXT, OTHER, STRANGER] = [a(15), WALLET, a(13), a(61)]
  /// The identity's wallets by salt, the lost one its first.
  const lost = (idHolder: Address) => ({
    walletFor: LOST,
    walletAddress: (_: Hex, __: Hex, salt: bigint) => [LOST, NEXT][Number(salt)] ?? a(30),
    idBinding: [idHolder, 1n],
  })
  const next: Replacement = { salt: 1n, wallet: NEXT }
  /// A connect of `next` while the identity is linked to `idHolder`.
  const moved = async (idHolder: Address, reads = {}) => {
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const o = reading(proved({ ...ethOnly, replacement: next }, next), {
      ...lost(idHolder),
      ...reads,
    })
    const rich = { ...o.client, getBalance: async () => ETHER } as unknown as PublicClient
    const done = await connect({ ...o, client: rich })
    const relay = sent['/v1/relay'][0]
    const targets = decoded(relay.data as Hex).executions.map((e) => e.target)
    return { done, relay, targets }
  }

  test('is the first wallet of the identity that never had a session, or the one named', async () => {
    const chosen = (used: number, salt?: bigint) => {
      const { client } = reading(ethOnly, {
        walletAddress: (_: Hex, __: Hex, salt: bigint) => a(40 + Number(salt)),
      })
      const readContract = async (c: { functionName: string; address: Address }) => {
        if (c.functionName !== 'hadSession') return client.readContract(c as never)
        const salt = Number(c.address) - 40
        // Past the used ones, one that is deployed, then none.
        return salt < used ? true : salt === used && used === 2 ? false : failedRead()
      }
      const at = { registry: REGISTRY, platformId: zeroHash, idNode: ID, salt }
      return replacementWallet({ ...at, client: { ...client, readContract } as never })
    }
    expect(await chosen(0)).toEqual({ salt: 0n, wallet: a(40) })
    expect(await chosen(1)).toEqual({ salt: 1n, wallet: a(41) })
    expect(await chosen(2)).toEqual({ salt: 2n, wallet: a(42) })
    // The way back to a wallet that a phished login moved the account from.
    expect(await chosen(2, 0n)).toEqual({ salt: 0n, wallet: a(40) })
  })

  test('needs the page to confirm one that got a session since it was chosen', async () => {
    const used = { ...lost(LOST), hadSession: (at: Address) => at === NEXT }
    const o = reading(proved({ ...ethOnly, replacement: next }, next), used)
    const seen: string[] = []
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const refused = await connect(watched(o, seen)).catch((e) => e)
    expect(refused).toBeInstanceOf(WalletUnconfirmed)
    expect([refused.wallet, sent, seen]).toEqual([NEXT, {}, []])
    await expect(connect({ ...o, wallet: NEXT })).resolves.toMatchObject({ id: '0xab' })
  })

  test('says that an earlier connect moved to it only once the page names it', async () => {
    const landed = {
      ...{ walletFor: NEXT, walletAddress: lost(LOST).walletAddress },
      genesisIdentity: [ethOnly.proof.platformId, ethOnly.idNode, next.salt],
      ...{ hadSession: (at: Address) => at === NEXT, sessionOf: { identity: ID } },
    }
    const o = proved({ ...ethOnly, client: existingWallet(ETHER), replacement: next }, next)
    const sent = relayer({})
    const again = reading(o, landed)
    // Whoever holds a key of it can add the user's.
    await expect(connect(again)).rejects.toBeInstanceOf(WalletUnconfirmed)
    await expect(connect({ ...again, wallet: NEXT })).rejects.toBeInstanceOf(AlreadyConnected)
    expect(sent).toEqual({})
  })

  test("creates it, and takes a handle that is free or the lost wallet's, on any network", async () => {
    const before = { walletRegistry: () => failedRead(REVERTS) }
    for (const holder of [LOST, zeroAddress]) {
      const { done, relay, targets } = await moved(holder, before)
      expect(done).toMatchObject({ wallet: NEXT, created: true, handle: 'linked' })
      expect(relay.create).toEqual({ platformId: zeroHash, idNode: ID, salt: '1' })
      expect(targets).toEqual([NEXT, a(5), a(6), RELAYER])
    }
  })

  test('leaves a handle linked to another address, and says so', async () => {
    const { done, targets } = await moved(OTHER)
    expect(done).toMatchObject({ wallet: NEXT, handle: 'elsewhere', tokens: [] })
    expect(targets).toEqual([NEXT, RELAYER])
  })

  test('is refused before quoting while the registry names a wallet another account opened', async () => {
    const sent = relayer({})
    const other = `0x${'22'.repeat(32)}` as Hex
    const reads = {
      ...lost(zeroAddress),
      walletFor: OTHER,
      walletAddress: (_: Hex, idNode: Hex, salt: bigint) =>
        idNode === other ? OTHER : [LOST, NEXT][Number(salt)],
      genesisIdentity: [zeroHash, other, 0n],
    }
    const o = reading(proved({ ...ethOnly, replacement: next }, next), reads)
    await expect(connect(o)).rejects.toMatchObject({ name: 'IdentityElsewhere', wallet: OTHER })
    expect(sent).toEqual({})
  })

  test('is refused where it is not the wallet of the account that logged in', async () => {
    const sent = relayer({})
    const quoteFor = vi.fn()
    for (const wrong of [
      { ...next, wallet: OTHER },
      { ...next, salt: 2n },
    ]) {
      const o = reading(proved({ ...ethOnly, replacement: wrong }, wrong), {
        ...lost(LOST),
        quoteFor,
      })
      await expect(connect(o)).rejects.toThrow(`${wrong.wallet} is not the account's wallet`)
    }
    expect([sent, quoteFor.mock.calls]).toEqual([{}, []])
  })

  test('is refused, as any other key or policy, where the login does not commit it', async () => {
    const seen: string[] = []
    const { signer } = proved({ ...ethOnly, signer: { ...ethOnly.signer, key: a(60) } })
    const shorter = { ...ethOnly.policy, validAfter: 1 }
    for (const o of [
      { ...ethOnly, replacement: next },
      proved(ethOnly, next),
      { ...ethOnly, signer },
      { ...ethOnly, policy: shorter },
      { ...ethOnly, more: [{ ...ethOnly, signer }] },
    ]) {
      const sent = relayer({})
      const refused = 'does not commit this key, policy and replacement'
      await expect(connect(watched(reading(o, lost(LOST)), seen))).rejects.toThrow(refused)
      expect([sent, seen]).toEqual([{}, []])
    }
  })

  test('may commit operations of other chains and apps too, but both of its own', async () => {
    const on = (chainId: number, wallet: Address, key: Hex) =>
      walletTransactionData(chainId, wallet, wallet, key, ethOnly.policy)
    const others = [
      { domain: ADD_SESSION_DOMAIN, data: on(1, zeroAddress, k.address) },
      { domain: keccak256('0x01'), data: '0x01' as Hex },
      bindWalletOperation(1, REGISTRY),
      // Of a chain that this login binds nothing on.
      { domain: LINK_IDENTITY_DOMAIN, data: on(2, STRANGER, '0x') },
      { domain: REMOVE_SESSIONS_DOMAIN, data: on(2, STRANGER, '0x') },
    ]
    for (const replacement of [undefined, next]) {
      const logged = (list: (own: readonly Operation[]) => readonly Operation[]) =>
        reading(proved({ ...ethOnly, replacement }, replacement, list), lost(LOST))
      relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
      const mixed = logged(([session, link]) => [
        others[0],
        link,
        others[1],
        session,
        ...others.slice(2),
      ])
      await expect(connect(mixed)).resolves.toMatchObject({ id: '0xab' })
      for (const n of [0, 1]) {
        relayer({})
        const lacking = logged((own) => [...others, own[n]])
        await expect(connect(lacking)).rejects.toThrow('does not commit this key')
      }
    }
  })

  const here = (wallet: Address, key: Hex = '0x') =>
    walletTransactionData(config.chainId, wallet, wallet, key, ethOnly.policy)
  test.each<[string, Operation]>([
    ['a link to a stranger', { domain: LINK_IDENTITY_DOMAIN, data: here(STRANGER) }],
    ['another session', { domain: ADD_SESSION_DOMAIN, data: here(zeroAddress, a(60)) }],
    ['its own session twice', operationsOf(ethOnly)[0]],
    ['a removal of sessions', { domain: REMOVE_SESSIONS_DOMAIN, data: here(LOST) }],
    ['a release', { domain: RELEASE_IDENTITY_DOMAIN, data: here(STRANGER) }],
    [
      'a session it cannot read',
      { domain: ADD_SESSION_DOMAIN, data: toHex(config.chainId, { size: 32 }) },
    ],
    ['a bind to a stranger', bindOperation(STRANGER)],
    ['a bind to another registry', bindWalletOperation(config.chainId, STRANGER)],
    ["a bind to its registry's wallet", bindWalletOperation(config.chainId, REGISTRY)],
  ])('is refused where the login also commits %s on this chain', async (_, extra) => {
    for (const replacement of [undefined, next]) {
      const seen: string[] = []
      const sent = relayer({})
      const o = proved({ ...ethOnly, replacement }, replacement, (own) => [...own, extra])
      await expect(connect(watched(reading(o, lost(LOST)), seen))).rejects.toThrow(
        'commits more on this chain than connectTransactionData gives',
      )
      expect([sent, seen]).toEqual([{}, []])
    }
  })

  test.each([
    ['a link', LINK_IDENTITY_DOMAIN],
    ['a removal of sessions', REMOVE_SESSIONS_DOMAIN],
    ['a release', RELEASE_IDENTITY_DOMAIN],
    ['a session of a wallet it names', ADD_SESSION_DOMAIN],
  ])(
    "is refused where the login commits %s beside another chain's bind to the wallet",
    async (_, domain) => {
      const data = walletTransactionData(1, STRANGER, STRANGER, '0x', ethOnly.policy)
      const pair = [bindWalletOperation(1, REGISTRY), { domain, data }]
      for (const replacement of [undefined, next]) {
        const seen: string[] = []
        const sent = relayer({})
        const o = proved({ ...ethOnly, replacement }, replacement, (own) => [...own, ...pair])
        await expect(connect(watched(reading(o, lost(LOST)), seen))).rejects.toThrow(
          'names a wallet of chain 1 beside a bind to whichever it has',
        )
        expect([sent, seen]).toEqual([{}, []])
      }
    },
  )

  test('is refused where a chain would not take the list that the login commits', async () => {
    const list = encodeOperationList(operationsOf(ethOnly))
    for (const payload of [
      payloadOf(keccak256('0x01'), list),
      payloadOf(OPERATIONS_DOMAIN, concat([list, zeroHash])),
      payloadOf(OPERATIONS_DOMAIN, slice(list, 0, size(list) - 32)),
      slice(payloadOf(OPERATIONS_DOMAIN, list), 0, 64),
    ]) {
      const sent = relayer({})
      const o = { ...ethOnly, proof: { ...ethOnly.proof, payload } }
      await expect(connect(o)).rejects.toThrow('does not commit this key')
      expect(sent).toEqual({})
    }
  })

  test('reads the list from the payloads of all platforms', async () => {
    const session = { attestedData: '0x01', proof: '0x02' } as const
    const claim = {
      ceremonyVersion: 1,
      operationDomain: OPERATIONS_DOMAIN,
      authorizationNonce: zeroHash,
      transactionData: encodeOperationList(operationsOf(ethOnly)),
      idNode: ethOnly.idNode,
      handleNode: ethOnly.handleNode,
      proof: '0x03',
    } as const
    const modulus = Array.from({ length: 18 }, () => zeroHash) as unknown as OidcProof['modulus']
    for (const payload of [
      encodeTlsNotaryProof({ ...claim, tokenSession: session, identitySession: session }),
      encodeOidcProof({ ...claim, clientIdentifier: '0x04', time: 1n, modulus }),
    ]) {
      relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
      const o = { ...ethOnly, proof: { ...ethOnly.proof, payload } }
      await expect(connect(o)).resolves.toMatchObject({ id: '0xab' })
    }
  })

  test('takes the further logins of the wallet it goes back to, each with its own link', async () => {
    // The first login is the replacement's; the second names no wallet, so its handle takes the
    // registry's link, which this network has not got.
    const second = `0x${'33'.repeat(32)}` as Hex
    const proof = { ...ethOnly.proof, platformId: second }
    const github = proved({ ...ethOnly, idNode: second, proof })
    const reads = {
      ...lost(LOST),
      walletFor: (_: Hex, idNode: Hex) => (idNode === second ? NEXT : LOST),
      hadSession: true,
      idBinding: (idNode: Hex) => (idNode === second ? [zeroAddress, 0n] : [NEXT, 1n]),
      handleBinding: [NEXT, 1n],
      walletRegistry: () => failedRead(REVERTS),
    }
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [[202, { id: '0xab' }]] })
    const back = { replacement: next, wallet: NEXT, more: [github] }
    const rich = { client: existingWallet(ETHER), ...back }
    const o = proved({ ...ethOnly, ...rich }, next)
    const done = await connect(reading(o, reads))
    expect(done).toMatchObject({ wallet: NEXT, created: false, handle: 'linked' })
    expect(done.more).toMatchObject([{ handle: 'unlinked' }])
    expect(sent['/v1/relay'][0].create).toBeUndefined()
  })
})

test('a registry whose owner has not named a factory is RegistryWithoutFactory', async () => {
  const p = { registry: REGISTRY, platformId: zeroHash, idNode: ID }
  // A release from before `walletFor`, too, or a contract that is no registry.
  for (const factory of [zeroAddress, () => failedRead(REVERTS)]) {
    const unset = reading(ethOnly, { walletFor: () => failedRead(REVERTS), factory })
    const at = { ...p, client: unset.client }
    relayer({})
    for (const asked of [
      connect(unset),
      walletsOf([at], zeroHash, ID),
      replacementWallet(at),
      releasable(at),
    ]) {
      const refused = await asked.catch((e) => e)
      expect(refused).toBeInstanceOf(RegistryWithoutFactory)
      expect(refused).toMatchObject({ registry: REGISTRY })
    }
  }
  const down = () => failedRead({ code: -32603, message: 'header not found' })
  for (const read of ['walletFor', 'factory']) {
    await expect(connect(reading(ethOnly, { [read]: down }))).rejects.toThrow('header not found')
  }
})

describe('walletsOf', () => {
  /// A network whose registry sends the identity to `wallet`, `a(12)` being its first one.
  const network = (chainId: number, wallet: Address, hadSession: unknown) => {
    const o = reading(ethOnly, {
      walletFor: wallet,
      factory: FACTORY,
      walletAddress: a(12),
      hadSession,
    })
    return {
      client: { ...o.client, getChainId: async () => chainId } as PublicClient,
      registry: REGISTRY,
    }
  }

  test('names the networks where the identity has a wallet, its first or a linked one', async () => {
    const networks = [
      network(1, a(12), true),
      network(2, a(13), () => failedRead(REVERTS)),
      // Its first wallet, not created, or deployed by anyone.
      network(3, a(12), () => failedRead()),
      network(4, a(12), false),
    ]
    await expect(walletsOf(networks, zeroHash, ID)).resolves.toEqual([
      { chainId: 1, wallet: a(12) },
      { chainId: 2, wallet: a(13) },
    ])
  })

  test('rejects when a network cannot be read', async () => {
    const down = network(2, a(12), () => failedRead({ code: -32603, message: 'header not found' }))
    await expect(walletsOf([network(1, a(12), true), down], zeroHash, ID)).rejects.toThrow(
      'header not found',
    )
  })
})

describe('IdentityElsewhere', () => {
  /// The relayer's refusal of a batch the registry reverts, as its `http.rs` writes one it
  /// cannot name.
  const naming = (wallet: Address) =>
    encodeErrorResult({ abi: walletRegistryAbi, errorName: 'IdentityElsewhere', args: [wallet] })
  const reverted = { name: 'Reverted', message: 'the batch reverts', args: { data: naming(a(13)) } }

  test("is the registry's refusal of a quote and of a relayed request", async () => {
    relayer({ '/v1/quote': [[400, { error: reverted }]] })
    const refused = await connect(ethOnly).catch((e) => e)
    expect(refused).toBeInstanceOf(IdentityElsewhere)
    expect(refused).toMatchObject({ wallet: a(13) })
    relayer({ [`/v1/relay/${ID}`]: [[200, { status: 'failed', txHashes: [], error: reverted }]] })
    await expect(waitFor('http://relayer.test', ID)).rejects.toBeInstanceOf(IdentityElsewhere)
  })

  test('any other revert stays a RelayerError', async () => {
    // The zero address: the identity has no wallet, and the login went to another's.
    for (const data of ['0x', '0xdeadbeef', naming(zeroAddress)]) {
      relayer({ '/v1/quote': [[400, { error: { ...reverted, args: { data } } }]] })
      const refused = await connect(ethOnly).catch((e) => e)
      expect(refused).toBeInstanceOf(RelayerError)
      expect(refused).toMatchObject({ name: 'Reverted', args: { data } })
    }
  })
})

describe('relaySession', () => {
  const k3 = privateKeyToAccount(generatePrivateKey())
  const ESCROW = a(6)
  /// A grant at the fixture quote's 1 wei a gas and, unless `o` sets them, the
  /// config's 10^6 session gas and no L1 fee: each refund call at most 1.1M wei.
  const grant = (o: Partial<AgentPolicyOptions> = {}) =>
    agentPolicy({ escrow: ESCROW, now: NOW, relayer: config, maxFeePerGas: 1n, l1Fee: 0n, ...o })
  const agent = grant()
  const LEAF = 1_100_000n
  const wallet = existingWallet(ETHER)
  /// A batch of refund calls only.
  const repays = (body: Record<string, unknown>) =>
    signedByExisting(body).executions.every((e) => e.target === RELAYER && e.callData === '0x')
  /// The relayer's admission: while `debt` is owed, only a repay batch.
  const admit =
    (debt: bigint, id: Hex) =>
    (body: Record<string, unknown>): Answer =>
      debt === 0n || repays(body)
        ? [202, { id }]
        : [402, { error: { name: 'DebtOwed', message: 'repay', args: { debt: `${debt}` } } }]
  const call = calls.handleEscrow.deposit(ESCROW, 10n, ID, ID, NATIVE, 10n)
  const deposit = { target: ESCROW, value: 10n, callData: call.data }
  const batch = {
    relayerUrl: 'http://relayer.test',
    client: wallet,
    wallet: WALLET,
    signer: { key: k3.address, sign: (hash: Hex) => k3.sign({ hash }) },
    session: agent,
    executions: [deposit],
  }

  test('signs below quorum with the scope, the refund after the calls', async () => {
    const sent = relayer({
      '/v1/quote': [[200, { ...quote(1), surcharge: '100' }]],
      '/v1/relay': [[202, { id: '0xab' }]],
    })
    const done = await relaySession(batch)
    expect(done).toMatchObject({ id: '0xab', key: k3.address, repay: false })
    const signed = signedByExisting(sent['/v1/relay'][0])
    expect(signed.value).toBe(0n)
    expect(signed.executions[1]).toEqual({ target: RELAYER, value: 1100n, callData: '0x' })
    expect(signed.calls).toEqual(agent.scope.calls(signed.executions))
    const hash = belowQuorumHash(signed.digest, NOW, k3.address)
    const signer = await recoverAddress({ hash, signature: signed.signatures[0].signature })
    expect(signer).toBe(k3.address)
  })

  test("bounds the surcharge by the grant's feePercent, not the config's at send time", async () => {
    const raised = { ...config, feePercent: 50 }
    const sent = relayer({
      '/v1/config': [[200, raised]],
      '/v1/quote': [[200, { ...quote(1), surcharge: '200' }]],
      '/v1/relay': [],
    })
    await expect(relaySession(batch)).rejects.toMatchObject({
      name: 'QuoteOutOfBounds',
      field: 'surcharge',
      quoted: 200n,
      bound: 100n,
    })
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test("refuses a fee or L1 bound over the grant's caps, before relaying", async () => {
    const sent = relayer({ '/v1/quote': [[200, quote(1, '1800000')]], '/v1/relay': [] })
    await expect(relaySession(batch)).rejects.toMatchObject({
      field: 'maxFeePerGas',
      quoted: 2n,
      bound: 1n,
    })
    expect(sent['/v1/relay']).toBeUndefined()

    // An oracle that allows 2000 at its margin; the grant allows 500.
    const oracle = {
      ...wallet,
      getCode: async () => '0x01',
      readContract: async (c: { functionName: string }) =>
        c.functionName === 'getL1FeeUpperBound' ? 1000n : wallet.readContract(c as never),
    } as unknown as PublicClient
    const session = grant({ l1Fee: 500n })
    const l1 = { ...quote(1), maxFeePerGas: '1', l1FeeBound: '501', minRefund: '900501' }
    relayer({ '/v1/quote': [[200, l1]], '/v1/relay': [] })
    await expect(relaySession({ ...batch, client: oracle, session })).rejects.toMatchObject({
      field: 'l1FeeBound',
      quoted: 501n,
      bound: 500n,
    })
  })

  test('refuses a refund call over the leaf, before quoting', async () => {
    const sent = relayer({ '/v1/quote': [], '/v1/relay': [] })
    const over = { target: RELAYER, value: LEAF + 1n, callData: '0x' as Hex }
    await expect(relaySession({ ...batch, executions: [over] })).rejects.toMatchObject({
      name: 'QuoteOutOfBounds',
      field: 'refund',
      quoted: LEAF + 1n,
      bound: LEAF,
    })
    expect(sent['/v1/quote']).toBeUndefined()
  })

  test('refuses a grant whose refund leaf names another address, before quoting', async () => {
    const sent = relayer({ '/v1/quote': [], '/v1/relay': [] })
    const other = grant({ relayer: { ...config, relayer: a(12) } })
    await expect(relaySession({ ...batch, session: other })).rejects.toThrow(
      `the session refunds ${a(12)}, the relayer is ${RELAYER}`,
    )
    expect(sent['/v1/quote']).toBeUndefined()
  })

  test("bounds the surcharge by the grant's feePercent over the caller's", async () => {
    const session = grant({ feePercent: 5 })
    const sent = relayer({
      '/v1/quote': [[200, { ...quote(1), surcharge: '51' }]],
      '/v1/relay': [],
    })
    const bounds = { feePercent: 50 }
    await expect(relaySession({ ...batch, session, bounds })).rejects.toMatchObject({
      field: 'surcharge',
      quoted: 51n,
      bound: 50n,
    })
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test("caps the grant's gas at 2^24, whatever the relayer's sessionGasLimit", async () => {
    const relayer2 = { ...config, sessionGasLimit: 2 ** 24 + 1 }
    const session = grant({ relayer: relayer2 })
    const big = { ...quote(1), gasLimit: 2 ** 24 + 1 }
    const sent = relayer({
      '/v1/config': [[200, relayer2]],
      '/v1/quote': [[200, big]],
      '/v1/relay': [],
    })
    await expect(relaySession({ ...batch, session })).rejects.toMatchObject({
      name: 'QuoteOutOfBounds',
      field: 'gasLimit',
      quoted: 2n ** 24n + 1n,
      bound: 2n ** 24n,
    })
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test("refuses a debt that, with the repay's own refund, is over the native allowance, before relaying", async () => {
    // 0.9M for deposits and the 1.1M leaf: 2M a period.
    const session = grant({ native: 900_000n })
    const owing = (debt: bigint): Answer => [200, { ...quote(1, '900000'), debt: `${debt}` }]
    const sent = relayer({ '/v1/quote': [owing(1n), owing(1_100_001n)], '/v1/relay': [] })
    await expect(relaySession({ ...batch, session })).rejects.toMatchObject({
      name: 'DebtTooLarge',
      debt: 1_100_001n,
      cap: 1_100_000n,
    })
    expect(sent['/v1/relay']).toBeUndefined()

    const atCap = owing(1_100_000n)
    const paid = relayer({
      '/v1/quote': [atCap, atCap, atCap],
      '/v1/relay': [[202, { id: '0xcd' }]],
    })
    await expect(relaySession({ ...batch, session })).resolves.toMatchObject({ repay: true })
    const signed = signedByExisting(paid['/v1/relay'][0])
    expect(signed.executions.map((e) => e.value)).toEqual([LEAF, 900_000n])
  })

  test("refuses a debt over one batch at 2^24 gas and the grant's fee, before relaying", async () => {
    const most = 2n ** 24n
    const owing: Answer = [200, { ...quote(1), debt: `${most + 1n}` }]
    const sent = relayer({ '/v1/quote': [owing, owing], '/v1/relay': [] })
    await expect(relaySession(batch)).rejects.toMatchObject({
      name: 'QuoteOutOfBounds',
      field: 'debt',
      quoted: most + 1n,
      bound: most,
    })
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test('a quote with a debt repays it, without signing the batch it was drafted for', async () => {
    // A 10^6 wei leaf; the batch's own cost would leave the wallet short.
    const session = grant({ feePercent: 0 })
    const owed = (body: Record<string, unknown>): Answer => [
      200,
      { ...quote(1, repays(body) ? '600000' : '900000'), debt: '1000000' },
    ]
    const sent = relayer({
      '/v1/quote': [owed, owed, owed, owed],
      '/v1/relay': [admit(1_000_000n, '0xcd')],
    })
    const poor = existingWallet(1_700_000n)
    const done = await relaySession({ ...batch, client: poor, session })
    expect(done).toMatchObject({ id: '0xcd', repay: true })
    const drafts = sent['/v1/quote'].map((q) => signedByExisting(q).executions)
    expect(drafts.map((d) => d.length)).toEqual([2, 1, 2])
    const signed = signedByExisting(sent['/v1/relay'][0])
    expect(signed.executions.map((e) => [e.target, e.value])).toEqual([
      [RELAYER, 1_000_000n],
      [RELAYER, 600_000n],
    ])
  })

  test('quotes again while the refund calls it needs grow, up to three times', async () => {
    const owing = (minRefund: string, debt: string): Answer => [
      200,
      { ...quote(1, minRefund), debt },
    ]
    // The repay's second quote needs a third refund call.
    const sent = relayer({
      '/v1/quote': [
        owing('100000', '2000000'),
        owing('100000', '2000000'),
        owing('300000', '2000000'),
        owing('300000', '2000000'),
      ],
      '/v1/relay': [[202, { id: '0xcd' }]],
    })
    await relaySession(batch)
    const drafts = sent['/v1/quote'].map((q) => signedByExisting(q).executions)
    expect(drafts.map((d) => d.length)).toEqual([2, 1, 2, 3])
    const signed = signedByExisting(sent['/v1/relay'][0])
    expect(signed.executions.map((e) => e.value)).toEqual([LEAF, LEAF, 100_000n])

    const growing = relayer({
      '/v1/quote': [
        owing('900000', '1000000'),
        owing('900000', '1000000'),
        owing('900000', '2000000'),
        owing('900000', '3000000'),
      ],
      '/v1/relay': [],
    })
    await expect(relaySession(batch)).rejects.toMatchObject({
      name: 'RefundCallsUnsettled',
      drafted: 3,
      needed: 4,
    })
    expect(growing['/v1/relay']).toBeUndefined()
  })

  test('refuses a refund leaf of 0 wei, before quoting', async () => {
    const sent = relayer({ '/v1/quote': [], '/v1/relay': [] })
    const session = { ...agent, refund: { ...agent.refund, maxValue: 0n } }
    await expect(relaySession({ ...batch, session })).rejects.toMatchObject({
      name: 'ZeroRefundLeaf',
      field: 'maxValue',
    })
    expect(sent['/v1/quote']).toBeUndefined()
  })

  test("refuses a wallet whose ETH is under the refund and the calls' value, before relaying", async () => {
    const sent = relayer({ '/v1/quote': [[200, quote(1)]], '/v1/relay': [] })
    const poor = existingWallet(1009n)
    await expect(relaySession({ ...batch, client: poor })).rejects.toMatchObject({
      name: 'BalanceTooLow',
      held: 1009n,
      required: 1010n,
    })
    expect(sent['/v1/relay']).toBeUndefined()
  })

  test('on DebtOwed, relays refunds alone, split at the leaf, covering the debt and their cost', async () => {
    const owed = [402, { error: { name: 'DebtOwed', message: 'repay', args: { debt: '1000000' } } }]
    const owing: [number, unknown] = [200, { ...quote(1, '900000'), debt: '1000000' }]
    const sent = relayer({
      '/v1/quote': [owed as [number, unknown], owing, owing],
      '/v1/relay': [[202, { id: '0xcd' }]],
    })
    const done = await relaySession(batch)
    expect(done).toMatchObject({ id: '0xcd', repay: true })
    expect(signedByExisting(sent['/v1/quote'][2]).executions).toHaveLength(2)
    const signed = signedByExisting(sent['/v1/relay'][0])
    expect(signed.executions.map((e) => [e.target, e.value, e.callData])).toEqual([
      [RELAYER, LEAF, '0x'],
      [RELAYER, 800_000n, '0x'],
    ])
  })

  test('on a DebtOwed relay, a debt since the quote, relays the repay batch', async () => {
    const owing: Answer = [200, { ...quote(1, '900000'), debt: '1000000' }]
    const sent = relayer({
      '/v1/quote': [[200, quote(1)], owing, owing],
      '/v1/relay': [admit(1_000_000n, '0xab'), admit(1_000_000n, '0xcd')],
    })
    const done = await relaySession(batch)
    expect(done).toMatchObject({ id: '0xcd', repay: true })
    const signed = sent['/v1/relay'].map((r) => signedByExisting(r).executions)
    expect(signed[0][0].target).toBe(ESCROW)
    expect(signed[1].map((e) => [e.target, e.value])).toEqual([
      [RELAYER, LEAF],
      [RELAYER, 800_000n],
    ])
  })

  test('relays the batch after all when the debt is settled before the repay is quoted', async () => {
    const owed: Answer = [
      402,
      { error: { name: 'DebtOwed', message: 'repay', args: { debt: '1' } } },
    ]
    // The wallet's own batch settles it: the nonce is used, and its ETH arrives.
    const client = { ...existingWallet(0n) } as PublicClient
    const settled = (): Answer => {
      Object.assign(client, existingWallet(ETHER, 6n))
      return [200, quote(1)]
    }
    const sent = relayer({
      '/v1/quote': [owed, settled, [200, quote(1)]],
      '/v1/relay': [[202, { id: '0xab' }]],
    })
    const done = await relaySession({ ...batch, client })
    expect(done).toMatchObject({ id: '0xab', repay: false })
    expect(sent['/v1/relay']).toHaveLength(1)
    const signed = signedByExisting(sent['/v1/relay'][0], 6n)
    expect(signed.executions.map((e) => e.target)).toEqual([ESCROW, RELAYER])
    const hash = belowQuorumHash(signed.digest, NOW, k3.address)
    const signer = await recoverAddress({ hash, signature: signed.signatures[0].signature })
    expect(signer).toBe(k3.address)
  })

  test('a debt that comes back after it was settled is DebtOwed', async () => {
    const owing: Answer = [200, { ...quote(1), debt: '1000000' }]
    const sent = relayer({ '/v1/quote': [owing, [200, quote(1)], owing], '/v1/relay': [] })
    await expect(relaySession(batch)).rejects.toMatchObject({ name: 'DebtOwed' })
    expect(sent['/v1/quote']).toHaveLength(3)
  })
})
