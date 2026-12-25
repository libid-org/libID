// @libid/popup/worker — the Service Worker half of the continuity bridge.
// The host serves and registers the worker and owns its update policy; this
// handler only gives a port a temporary owner across one popup document
// replacement. It touches nothing but its own keep and claim records, never
// reads the port or its backlog, keeps no durable record, and holds a port only
// until the claim deadline, counted from when the keeping document was last
// present. A duplicate keep tells both applications their document departed;
// an expired port closes silently, so a later document can still re-establish.

import {
  CARRIER_CLAIM_TIMEOUT_MS,
  constantTimeEqual,
  decodeKeeperRequest,
  depart,
  isLegacyKeeperRequest,
  KEEP,
} from './keeper.js'

/** How often the worker checks that the document keeping a port is still present. */
export const PRESENCE_CHECK_MS = 1_000

interface Held {
  port: MessagePort
  peerOrigin: string
  claimToken: string
  backlog: unknown[] | undefined
  deadline: number
  release: () => void
}

function clientOrigin(source: ExtendableMessageEvent['source']): string | null {
  if (!source || !('url' in source)) return null
  try {
    return new URL(source.url).origin
  } catch {
    return null
  }
}

function findHeld(
  held: Map<string, Set<Held>>,
  connectionId: string,
  claimToken: string,
): Held | undefined {
  const bucket = held.get(connectionId)
  if (!bucket) return undefined
  let matched: Held | undefined
  for (const entry of bucket) {
    if (constantTimeEqual(entry.claimToken, claimToken)) matched = entry
  }
  return matched
}

function addHeld(held: Map<string, Set<Held>>, connectionId: string, entry: Held): void {
  let bucket = held.get(connectionId)
  if (!bucket) {
    bucket = new Set()
    held.set(connectionId, bucket)
  }
  bucket.add(entry)
}

function deleteHeld(held: Map<string, Set<Held>>, connectionId: string, entry: Held): void {
  const bucket = held.get(connectionId)
  if (!bucket) return
  bucket.delete(entry)
  if (bucket.size === 0) held.delete(connectionId)
}

function rejectLegacyKeeper(scope: ServiceWorkerGlobalScope, event: ExtendableMessageEvent): void {
  if (!isLegacyKeeperRequest(event.data)) return // host traffic passes untouched
  const closeAll = (): void => {
    for (const port of event.ports) port.close()
  }
  if (clientOrigin(event.source) !== scope.location.origin) {
    closeAll()
    return
  }
  if (event.data.type === KEEP) {
    if (event.ports.length !== 2) {
      closeAll()
      return
    }
    const [port, reply] = event.ports
    depart(port)
    reply.postMessage({ ok: false })
    reply.close()
    return
  }
  if (event.ports.length !== 1) {
    closeAll()
    return
  }
  const [reply] = event.ports
  reply.postMessage({ port: false })
  reply.close()
}

/** @internal Installs the handler on an explicit scope; tests inject a fake. */
export function installPortKeeperOn(scope: ServiceWorkerGlobalScope): void {
  const held = new Map<string, Set<Held>>()

  scope.addEventListener('message', (event) => {
    const request = decodeKeeperRequest(event.data)
    if (!request) {
      rejectLegacyKeeper(scope, event)
      return
    }
    const closeAll = (): void => {
      for (const port of event.ports) port.close()
    }
    if (clientOrigin(event.source) !== scope.location.origin) {
      closeAll()
      return
    }
    const { connectionId, claimToken } = request
    const existing = findHeld(held, connectionId, claimToken)

    if (request.type === KEEP) {
      if (event.ports.length !== 2) {
        closeAll()
        return
      }
      const [port, reply] = event.ports
      if (existing) {
        // Duplicate ownership for the exact (connectionId, claimToken) rejects both
        // and closes both ports without disturbing entries under other claim tokens.
        deleteHeld(held, connectionId, existing)
        existing.release()
        depart(existing.port)
        depart(port)
        reply.postMessage({ ok: false })
        reply.close()
        return
      }
      let release!: () => void
      const done = new Promise<void>((resolve) => {
        release = resolve
      })
      // A keeping document still present has not left (WebKit can stall its
      // navigation while it retries), so the destination's deadline starts
      // only once it is gone.
      const keeping = (event.source as Client).id
      let timer: ReturnType<typeof setTimeout>
      const entry: Held = {
        port,
        peerOrigin: request.peerOrigin,
        claimToken,
        backlog: request.backlog,
        deadline: Date.now() + CARRIER_CLAIM_TIMEOUT_MS,
        release: () => {
          clearTimeout(timer)
          release()
        },
      }
      const check = async (): Promise<void> => {
        // ponytail: nothing announces a client leaving; poll.
        const present = await scope.clients.get(keeping).catch(() => undefined)
        if (present) entry.deadline = Date.now() + CARRIER_CLAIM_TIMEOUT_MS
        if (!held.get(connectionId)?.has(entry)) return // claimed or rejected meanwhile
        if (Date.now() < entry.deadline) {
          timer = setTimeout(check, PRESENCE_CHECK_MS)
          return
        }
        deleteHeld(held, connectionId, entry)
        // No departure: the application keeps waiting for a later document.
        port.close()
        release()
      }
      timer = setTimeout(check, PRESENCE_CHECK_MS)
      addHeld(held, connectionId, entry)
      event.waitUntil(done)
      reply.postMessage({ ok: true })
      reply.close()
      return
    }

    if (event.ports.length !== 1) {
      closeAll()
      return
    }
    const [reply] = event.ports
    if (!existing) {
      reply.postMessage({ port: false })
      reply.close()
      return
    }
    deleteHeld(held, connectionId, existing)
    existing.release()
    if (Date.now() >= existing.deadline) {
      existing.port.close()
      reply.postMessage({ port: false })
      reply.close()
      return
    }
    const { peerOrigin, backlog } = existing
    reply.postMessage({ port: true, peerOrigin, ...(backlog && { backlog }) }, [existing.port])
    reply.close()
  })
}

/** Composes the port keeper into the host's popup-origin Service Worker. */
export function installPortKeeper(): void {
  installPortKeeperOn(self as unknown as ServiceWorkerGlobalScope)
}
