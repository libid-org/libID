import { calls } from '@libid/contracts'
import { type Address, encodeFunctionData, erc20Abi, type Hex, zeroHash } from 'viem'
import { describe, expect, test } from 'vitest'

import {
  AGENT_DEFAULTS,
  type AgentPolicyOptions,
  agentPolicy,
  NATIVE_TOKEN,
  type ScopeLeaf,
  scope,
} from './agent.js'

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const [ESCROW, USDC, DAI] = [a(0xe5c), a(1), a(2)]
const NOW = 1_700_000_000
const RELAYER = a(0x7e1)
/// A grant at 1 gwei a gas and 10^14 wei of L1 fee, under a relayer's 10% ceiling.
const grant = {
  escrow: ESCROW,
  now: NOW,
  relayer: { relayer: RELAYER, feePercent: 10, sessionGasLimit: 1_000_000 },
  maxFeePerGas: 10n ** 9n,
  l1Fee: 10n ** 14n,
}
/// (10^6 gas, the relayer's session limit, at 1 gwei + 10^14) × 110%.
const REFUND = ((10n ** 6n * 10n ** 9n + 10n ** 14n) * 110n) / 100n

describe('scope', () => {
  // `StandardMerkleTree.of(leaves, ['address', 'bytes4', 'uint256'])` of
  // @openzeppelin/merkle-tree 1.0.8: its root and each leaf's `getProof`.
  const leaves: ScopeLeaf[] = [
    { target: ESCROW, selector: '0x11223344', maxValue: 10n ** 16n },
    { target: ESCROW, selector: '0xaabbccdd', maxValue: 10n ** 16n },
    { target: a(1), selector: '0x095ea7b3', maxValue: 0n },
    { target: a(2), selector: '0x095ea7b3', maxValue: 0n },
    { target: a(3), selector: '0x095ea7b3', maxValue: 0n },
  ]
  const OZ_ROOT = '0x4b3e3a8059e9ec0a9cb7d8ccc3151ee5eaec8543147f16a1539aa0e74a950dac'
  const OZ_PROOFS: Hex[][] = [
    [
      '0xb48e2f98eac5e9d0bed21555224c0a875eba69bfe26cf50551777df06ee95350',
      '0xf51993a60869f1e46c794a681650ec1b4b1b0394c0324f4145dad6830014ccb5',
    ],
    [
      '0x709c1477d2ca20622825d889550d83776bcbac0036c2a3e4da354e54825c7fc0',
      '0xf51993a60869f1e46c794a681650ec1b4b1b0394c0324f4145dad6830014ccb5',
    ],
    [
      '0x50c55aaa2bdf40084d258d1b5b59e0dd2e408f62033cb2c1bbe49526f1cb7098',
      '0x24afb0ce294c4fde7ba2da50544a2f714fbad90d06c931ce2baa27dd6f0be220',
    ],
    [
      '0x21c78e34908a54b058470868e19bbaba9665c24172fdce8d57a2c459396c76ef',
      '0xf8564c55e6eb84266e22295c927c6ef6dce3cb4dde710d5fd07c6a96b8939adc',
      '0x24afb0ce294c4fde7ba2da50544a2f714fbad90d06c931ce2baa27dd6f0be220',
    ],
    [
      '0x481f7d8ae0a79f3f81a32372f5ed651d1203d52f9450488be5c52c0ecf59763c',
      '0xf8564c55e6eb84266e22295c927c6ef6dce3cb4dde710d5fd07c6a96b8939adc',
      '0x24afb0ce294c4fde7ba2da50544a2f714fbad90d06c931ce2baa27dd6f0be220',
    ],
  ]

  test("matches OpenZeppelin's root and proofs", () => {
    const s = scope(leaves)
    expect(s.root).toBe(OZ_ROOT)
    const executions = leaves.map((l) => ({ target: l.target, callData: `${l.selector}00` as Hex }))
    expect(s.calls(executions)).toEqual(
      leaves.map((l, i) => ({ maxValue: l.maxValue, proof: OZ_PROOFS[i] })),
    )
  })

  test("finds a call's leaf whatever the case of either selector", () => {
    const upper = leaves.map((l) => ({
      ...l,
      selector: `0x${l.selector.slice(2).toUpperCase()}` as Hex,
    }))
    const calling = (of: ScopeLeaf[]) =>
      of.map((l) => ({ target: l.target, callData: `${l.selector}00` as Hex }))
    for (const [allowed, called] of [
      [leaves, upper],
      [upper, leaves],
    ]) {
      const s = scope(allowed)
      expect(s.root).toBe(OZ_ROOT)
      expect(s.calls(calling(called)).map((c) => c.proof)).toEqual(OZ_PROOFS)
    }
  })

  test('no leaf is root 0; a call no leaf allows throws', () => {
    expect(scope([]).root).toBe(zeroHash)
    const short = { target: ESCROW, callData: '0x' as Hex }
    expect(() => scope(leaves).calls([short])).toThrow('0x00000000')
  })
})

test('agentPolicy: deposits, approvals and refunds within the allowances, for 30 days', () => {
  const tokens = [
    { token: USDC, amount: 10_000_000n },
    { token: DAI, amount: 10n ** 19n },
  ]
  const { policy, scope: s, refund, bounds } = agentPolicy({ ...grant, tokens })
  expect(refund).toEqual({ target: RELAYER, selector: '0x00000000', maxValue: REFUND })
  expect(bounds).toEqual({
    maxGasLimit: 1_000_000,
    maxFeePerGas: 10n ** 9n,
    l1Fee: 10n ** 14n,
    feePercent: 10,
  })
  const period = AGENT_DEFAULTS.period
  expect(policy).toEqual({
    validAfter: 0,
    validUntil: NOW + 30 * 86_400,
    admin: false,
    signers: 1,
    rules: {
      scopeRoot: s.root,
      domainsRoot: zeroHash,
      paymastersRoot: zeroHash,
      allowances: [
        { token: USDC, amount: 10_000_000n, period },
        { token: DAI, amount: 10n ** 19n, period },
        // One batch's refund on top of the deposits.
        { token: NATIVE_TOKEN, amount: 10n ** 16n + REFUND, period },
      ],
    },
  })
  const node = `0x${'11'.repeat(32)}` as Hex
  const deposit = calls.handleEscrow.deposit(ESCROW, 1n, node, node, NATIVE_TOKEN, 1n)
  const tip = calls.handleEscrow.depositToHandle(ESCROW, 1n, node, 'alice', NATIVE_TOKEN, 1n)
  const approve = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [ESCROW, 1n],
  })
  const proved = s.calls([
    { target: ESCROW, callData: deposit.data },
    { target: ESCROW, callData: tip.data },
    { target: DAI, callData: approve },
    { target: RELAYER, callData: '0x' },
  ])
  expect(proved.map((c) => c.maxValue)).toEqual([10n ** 16n, 10n ** 16n, 0n, REFUND])
  const transfer = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [ESCROW, 1n],
  })
  expect(() => s.calls([{ target: USDC, callData: transfer }])).toThrow()
  expect(() => s.calls([{ target: a(9), callData: approve }])).toThrow()

  const until = agentPolicy({ ...grant, validUntil: NOW + 60 }).policy
  expect(until.validUntil).toBe(NOW + 60)
})

test('agentPolicy refuses times in milliseconds', () => {
  expect(() => agentPolicy({ ...grant, now: NOW * 1000 })).toThrow('not in Unix seconds')
  const late = { ...grant, validUntil: NOW * 1000 }
  expect(() => agentPolicy(late)).toThrow('not in Unix seconds')
  expect(agentPolicy({ ...grant, now: 1e11 - 1, validUntil: 1e11 - 1 }).policy.validUntil).toBe(
    1e11 - 1,
  )
})

test("agentPolicy: the grant's feePercent and maxGasLimit size the refund", () => {
  const { refund, bounds } = agentPolicy({ ...grant, feePercent: 5, maxGasLimit: 100_000 })
  expect(refund.maxValue).toBe(((100_000n * 10n ** 9n + 10n ** 14n) * 105n) / 100n)
  expect(bounds).toMatchObject({ maxGasLimit: 100_000, feePercent: 5 })
})

test("agentPolicy: the relayer's feePercent and sessionGasLimit count up to 10% and 2^24", () => {
  const relayer = { relayer: RELAYER, feePercent: 50, sessionGasLimit: 2 ** 24 + 1 }
  const { refund, bounds } = agentPolicy({ ...grant, relayer })
  expect(bounds).toMatchObject({ maxGasLimit: 2 ** 24, feePercent: 10 })
  expect(refund.maxValue).toBe(((2n ** 24n * 10n ** 9n + 10n ** 14n) * 110n) / 100n)
})

test('agentPolicy refuses a gas or fee cap of 0, which sizes the refund leaf to 0', () => {
  const zero = (o: Partial<AgentPolicyOptions>, field: string) =>
    expect(() => agentPolicy({ ...grant, ...o })).toThrow(
      expect.objectContaining({ name: 'ZeroRefundLeaf', field }),
    )
  zero({ maxFeePerGas: 0n }, 'maxFeePerGas')
  zero({ maxGasLimit: 0 }, 'maxGasLimit')
  zero({ relayer: { ...grant.relayer, sessionGasLimit: 0 } }, 'sessionGasLimit')
})
