/// A limited session for an agent that tips handles from the user's wallet.
/// Below quorum the wallet checks its calls against the session's rules: the
/// wallet README's "Below quorum", in libID-contracts.

import { handleEscrowAbi, type SessionPolicy, sortAllowances } from '@libid/contracts'
import {
  type Address,
  concat,
  encodeAbiParameters,
  erc20Abi,
  type Hex,
  isAddressEqual,
  keccak256,
  parseAbiParameters,
  parseEther,
  size,
  slice,
  toFunctionSelector,
  zeroHash,
} from 'viem'

/// `NATIVE_TOKEN` of the contracts' `Constants.sol` (EIP-7528): the allowance
/// the value of a call is charged to.
export const NATIVE_TOKEN: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'

/// EIP-7825's transaction gas cap.
export const MAX_GAS_LIMIT = 2 ** 24

/// `agentPolicy`'s defaults: 0.01 ETH a day, for 30 days.
export const AGENT_DEFAULTS = {
  native: parseEther('0.01'),
  period: 86_400,
  lifetime: 30 * 86_400,
} as const

/// The most surcharge, in percent of `minRefund`, the client accepts unless
/// its caller sets one.
export const FEE_PERCENT = 10

/// The least `maxFeePerGas` bound, in wei: 0.1 gwei. A fee cap under it limits
/// nothing worth protecting, and a near-zero chain's quotes outgrow ten times
/// its market fee.
export const MIN_FEE_CAP = 10n ** 8n

/// The `maxFeePerGas` bound at the `market` fee: `multiple` times it, at least
/// `MIN_FEE_CAP`.
export function feeCapOf(market: bigint, multiple = 10): bigint {
  const cap = (market * BigInt(Math.round(multiple * 100))) / 100n
  return cap > MIN_FEE_CAP ? cap : MIN_FEE_CAP
}

/// The surcharge bound: `explicit`, else the relayer's `reported` up to `FEE_PERCENT`.
export function feePercentOf(reported: number, explicit?: number): number {
  return explicit ?? Math.min(reported, FEE_PERCENT)
}

/// The most surcharge the relayer may add to `minRefund` at `feePercent`.
export function surchargeCap(minRefund: bigint, feePercent: number): bigint {
  return (minRefund * BigInt(Math.round(feePercent * 100))) / 10_000n
}

/// A `scopeRoot` leaf: calls to `target` with `selector` and at most `maxValue` wei.
export type ScopeLeaf = { target: Address; selector: Hex; maxValue: bigint }

export type AgentPolicyOptions = {
  escrow: Address
  /// The relayer's config at grant time: the refunds' address, the most
  /// surcharge in percent, up to `FEE_PERCENT` unless `feePercent` sets it,
  /// and the most gas of a session batch, up to `MAX_GAS_LIMIT` unless
  /// `maxGasLimit` sets it.
  relayer: { relayer: Address; feePercent: number; sessionGasLimit: number }
  feePercent?: number
  /// The most a sponsored batch may pay a gas, in wei.
  maxFeePerGas: bigint
  /// The most L1 fee bound a sponsored batch may carry, in wei; 0 on Ethereum.
  l1Fee: bigint
  /// The most gas a sponsored batch may take; `relayer.sessionGasLimit`, at
  /// most `MAX_GAS_LIMIT`, by default.
  maxGasLimit?: number
  /// Unix seconds; the session ends `AGENT_DEFAULTS.lifetime` after it.
  /// A `now` or `validUntil` at or above 1e11, a time in milliseconds, throws.
  now: number
  validUntil?: number
  /// ERC-20s the agent may approve the escrow for, each up to `amount` a
  /// period, in the token's units: 10 USDC is `10_000_000n`.
  /// A deposit spends the escrow's allowance uncharged: the wallet keeps none
  /// beyond what the agent approves.
  tokens?: readonly { token: Address; amount: bigint }[]
  /// Wei a period for deposits, on top of one batch's refund; also each
  /// deposit's most value.
  native?: bigint
  /// Seconds.
  period?: number
}

/// A grant whose refund leaf is 0 wei: `field` is 0.
export class ZeroRefundLeaf extends Error {
  override readonly name = 'ZeroRefundLeaf'
  constructor(readonly field: 'maxFeePerGas' | 'maxGasLimit' | 'sessionGasLimit' | 'maxValue') {
    super(`the refund leaf is 0 wei: ${field} is 0`)
  }
}

/// A non-admin policy, one signer, whose scope holds `HandleEscrow.deposit` and
/// `depositToHandle`, at most `native` wei each, `approve` on each token, at no
/// value, and `refund`, a plain transfer to the relayer; its scope, which proves
/// the agent's calls; and the `bounds` its batches' quotes must keep. A gas or
/// fee cap of 0 throws `ZeroRefundLeaf`.
export function agentPolicy(o: AgentPolicyOptions) {
  const { native = AGENT_DEFAULTS.native, period = AGENT_DEFAULTS.period, tokens = [] } = o
  const { maxFeePerGas, l1Fee } = o
  const maxGasLimit = o.maxGasLimit ?? Math.min(o.relayer.sessionGasLimit, MAX_GAS_LIMIT)
  if (maxFeePerGas <= 0n) throw new ZeroRefundLeaf('maxFeePerGas')
  if (maxGasLimit <= 0) {
    throw new ZeroRefundLeaf(o.maxGasLimit === undefined ? 'sessionGasLimit' : 'maxGasLimit')
  }
  const validUntil = o.validUntil ?? o.now + AGENT_DEFAULTS.lifetime
  for (const t of [o.now, validUntil]) {
    if (t >= 1e11) throw new Error(`${t} is not in Unix seconds`)
  }
  const feePercent = feePercentOf(o.relayer.feePercent, o.feePercent)
  // One batch's most refund. The native allowance adds it to `native`, so each
  // period pays one batch.
  const cost = BigInt(maxGasLimit) * maxFeePerGas + l1Fee
  const refund: ScopeLeaf = {
    target: o.relayer.relayer,
    selector: '0x00000000',
    maxValue: cost + surchargeCap(cost, feePercent),
  }
  const escrow = (name: 'deposit' | 'depositToHandle') => ({
    target: o.escrow,
    selector: selectorOf(handleEscrowAbi, name),
    maxValue: native,
  })
  const approve = selectorOf(erc20Abi, 'approve')
  const leaves: ScopeLeaf[] = [
    escrow('deposit'),
    escrow('depositToHandle'),
    refund,
    ...tokens.map((t) => ({ target: t.token, selector: approve, maxValue: 0n })),
  ]
  const s = scope(leaves)
  const allowances = [{ token: NATIVE_TOKEN, amount: native + refund.maxValue }, ...tokens].map(
    ({ token, amount }) => ({ token, amount, period }),
  )
  const policy: SessionPolicy = {
    validAfter: 0,
    validUntil,
    admin: false,
    signers: 1,
    rules: sortAllowances({
      scopeRoot: s.root,
      domainsRoot: zeroHash,
      paymastersRoot: zeroHash,
      allowances,
    }),
  }
  return { policy, scope: s, refund, bounds: { maxGasLimit, maxFeePerGas, l1Fee, feePercent } }
}

/// The OpenZeppelin `StandardMerkleTree` of `leaves`: its root, and
/// `calls(executions)`, an `Authorization.calls` entry per call. A call no leaf
/// allows throws.
export function scope(leaves: readonly ScopeLeaf[]) {
  const hashes = leaves.map(leafHash)
  const sorted = [...hashes].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
  const n = sorted.length
  const tree: Hex[] = new Array(Math.max(2 * n - 1, 0))
  sorted.forEach((h, i) => {
    tree[tree.length - 1 - i] = h
  })
  for (let i = tree.length - 1 - n; i >= 0; i--) tree[i] = pair(tree[2 * i + 1], tree[2 * i + 2])
  const prove = (leaf: ScopeLeaf) => {
    const proof: Hex[] = []
    for (let i = tree.indexOf(leafHash(leaf)); i > 0; i = (i - 1) >> 1) {
      proof.push(tree[i % 2 ? i + 1 : i - 1])
    }
    return { maxValue: leaf.maxValue, proof }
  }
  const calls = (executions: readonly { target: Address; callData: Hex }[]) =>
    executions.map((e) => {
      const selector = size(e.callData) < 4 ? '0x00000000' : slice(e.callData, 0, 4).toLowerCase()
      const allows = (l: ScopeLeaf) =>
        isAddressEqual(l.target, e.target) && l.selector.toLowerCase() === selector
      const leaf = leaves.find(allows)
      if (!leaf) throw new Error(`the scope allows no ${selector} on ${e.target}`)
      return prove(leaf)
    })
  return { root: tree[0] ?? zeroHash, calls }
}

const LEAF = parseAbiParameters('address, bytes4, uint256')

function leafHash(l: ScopeLeaf): Hex {
  return keccak256(keccak256(encodeAbiParameters(LEAF, [l.target, l.selector, l.maxValue])))
}

function pair(a: Hex, b: Hex): Hex {
  return keccak256(BigInt(a) < BigInt(b) ? concat([a, b]) : concat([b, a]))
}

function selectorOf(abi: readonly unknown[], name: string): Hex {
  const f = abi.find((x) => (x as { type: string; name?: string }).name === name)
  if (!f) throw new Error(`no ${name} in the ABI`)
  return toFunctionSelector(f as Parameters<typeof toFunctionSelector>[0])
}
