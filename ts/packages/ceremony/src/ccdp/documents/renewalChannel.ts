import { hasExactKeys, isRecord } from '../../primitives.js'
import type { OAuthReturn } from '../navigation.js'

/** How long a renewed return may wait for Prover: X accepts a code for 25 s from its redirect. */
export const RENEWED_RETURN_MS = 22_000

/** What the renewal page offers Prover, over a channel only their shared value names. */
export interface RenewedReturn {
  type: 'renewed-return'
  oauthReturn: OAuthReturn
  returnedAt: number
  /** How long its page has held it, by a clock that nobody sets. */
  waitedMs: number
}

/** The age of a return: a clock set back makes it no younger than its page. */
export const ageOf = ({ returnedAt, waitedMs }: Pick<RenewedReturn, 'returnedAt' | 'waitedMs'>) =>
  Math.max(Date.now() - returnedAt, waitedMs)

/** Prover's answer: its code is taken, it brought none, or it came too late. */
export type RenewalAnswer = 'taken' | 'refused' | 'stale'

export const openRenewalChannel = (value: string) => new BroadcastChannel(`libid-renewal-${value}`)

export const isRenewalAnswer = (value: unknown): value is RenewalAnswer =>
  value === 'taken' || value === 'refused' || value === 'stale'

export function isRenewedReturn(value: unknown): value is RenewedReturn {
  if (!hasExactKeys(value, ['type', 'oauthReturn', 'returnedAt', 'waitedMs'])) return false
  const { type, oauthReturn, returnedAt, waitedMs } = value
  return (
    type === 'renewed-return' &&
    typeof returnedAt === 'number' &&
    typeof waitedMs === 'number' &&
    isRecord(oauthReturn) &&
    typeof oauthReturn.query === 'string' &&
    typeof oauthReturn.fragment === 'string'
  )
}
