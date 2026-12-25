import { hasExactKeys, isRecord } from '../../primitives.js'
import type { OAuthReturn } from '../navigation.js'

/** How long a renewed return may wait for Prover: X accepts a code for 25 s from its redirect. */
export const RENEWED_RETURN_MS = 22_000

/** What the renewal page offers Prover, over a channel only their shared value names. */
export interface RenewedReturn {
  type: 'renewed-return'
  oauthReturn: OAuthReturn
  returnedAt: number
}

/** Prover's answer: taken, or why the return counts no more. */
export type RenewalAnswer = 'taken' | 'superseded' | 'stale'

export const openRenewalChannel = (value: string) => new BroadcastChannel(`libid-renewal-${value}`)

export const isRenewalAnswer = (value: unknown): value is RenewalAnswer =>
  value === 'taken' || value === 'superseded' || value === 'stale'

export function isRenewedReturn(value: unknown): value is RenewedReturn {
  if (!hasExactKeys(value, ['type', 'oauthReturn', 'returnedAt'])) return false
  const { type, oauthReturn, returnedAt } = value
  return (
    type === 'renewed-return' &&
    typeof returnedAt === 'number' &&
    isRecord(oauthReturn) &&
    typeof oauthReturn.query === 'string' &&
    typeof oauthReturn.fragment === 'string'
  )
}
