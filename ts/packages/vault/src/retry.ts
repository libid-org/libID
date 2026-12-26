/** Maximum optimistic-concurrency retries before reporting a retryable `unavailable` error. */
export const MAX_ATTEMPTS = 3

/** Runs `attempt` up to `times` times until it returns a defined value (`undefined` means storage changed). */
export async function untilUnchanged<T>(
  times: number,
  attempt: () => Promise<T | undefined>,
): Promise<T | undefined> {
  for (let i = 0; i < times; i++) {
    const result = await attempt()
    if (result !== undefined) return result
  }
  return undefined
}
