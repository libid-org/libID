/** The OT extensions a notary's `/info` may name that this build ships a client for. */
export const NOTARY_OTS = ['softspoken-8'] as const

export type NotaryOt = (typeof NOTARY_OTS)[number]

/** A notary that answers `/info` later than this gets the default client. */
const PROBE_MS = 3000

const probes = new Map<string, Promise<NotaryOt | undefined>>()

/**
 * The OT extension the notary's `/info` names, when this build ships its client; otherwise
 * undefined, meaning KOS, as for a notary that names none, cannot be reached or answers late.
 * One probe per address and document. Imports no asset, so Prefetch stays self-contained.
 */
export function notaryOt(notaryAddress: string): Promise<NotaryOt | undefined> {
  let probe = probes.get(notaryAddress)
  if (!probe) {
    probe = (async () => {
      try {
        const response = await fetch(`${notaryAddress}/info`, {
          signal: AbortSignal.timeout(PROBE_MS),
        })
        const info: { ot?: unknown } | null = await response.json()
        return NOTARY_OTS.find((ot) => ot === info?.ot)
      } catch {
        return undefined
      }
    })()
    probes.set(notaryAddress, probe)
  }
  return probe
}
