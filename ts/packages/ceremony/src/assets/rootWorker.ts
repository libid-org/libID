import { allowedRequests, documents, requestsByProfile } from 'virtual:ceremony-assets'
import { installPortKeeper } from '@libid/popup/worker'
import { now } from '../events.js'
import { hasExactKeys, isRecord } from '../primitives.js'
import { AssetCache } from './cache.js'
import { type CrsObservation, isG1, storedCrs, takeCrs } from './crs.js'
import type { AssetRequest } from './index.js'
import { Journal } from './journal.js'
import { requestKey } from './keys.js'

/** How often a first-wave report repeats; Prefetch ends its wait after far longer silence. */
const PROGRESS_INTERVAL_MS = 250
/** Only codes with a lifetime under a minute can need a pause. A vanished client cannot renew it. */
const MAX_PAUSE_MS = 60_000

/**
 * Page loads bypass this Worker (Static Routing API), except the Prover documents it serves from
 * its own script. The first matching rule wins.
 */
function routeNavigations(event: ExtendableEvent): Promise<void> {
  const install = event as ExtendableEvent & { addRoutes?: (rule: object) => Promise<void> }
  const rules = [
    ...Object.keys(documents).map((path) => ({
      condition: { urlPattern: `${path}#*` },
      source: 'fetch-event',
    })),
    { condition: { requestMode: 'navigate' }, source: 'network' },
  ]
  // Each rule alone, so a refused one, thrown or rejected, drops no other. Page loads that no
  // rule matches dispatch to the fetch handler.
  const add = async (rule: object) => install.addRoutes?.(rule)
  return Promise.all(rules.map((rule) => add(rule).catch(() => {}))).then(() => {})
}

/** Install the emitted fetch allowlist, cache delivery and popup-owned port continuity. */
export function startRootWorker(scope: ServiceWorkerGlobalScope): void {
  installPortKeeper()
  const journal = new Journal(scope.location.origin)
  const absolute = (r: (typeof allowedRequests)[number]) => ({
    ...r,
    url: new URL(r.url, scope.location.origin).href,
  })
  const allowed = new Map(allowedRequests.map(absolute).map((spec) => [requestKey(spec), spec]))
  // Stored entries are keyed by absolute URL, so a G1 file finds another's under the same form.
  const cache = new AssetCache(scope.location.origin, [...allowed.values()], journal.stall)
  /**
   * Keep one lifecycle occurrence for the next document to forward. `written` settles once it,
   * and every mark before it on the journal's queue, is stored.
   */
  const mark = (
    event: string,
    phase?: 'started' | 'finished',
    operationId = crypto.randomUUID(),
  ) => ({
    id: operationId,
    written: journal.record({ event, ...(phase && { phase }), timestamp: now(), operationId }),
  })
  // Each evaluation is one start of this Worker by the browser.
  mark('root-worker-start')
  const profiles = new Map(
    Object.entries(requestsByProfile).map(([profile, requests]) => [
      profile,
      requests.map(absolute),
    ]),
  )
  /** Last dispatch per profile. Keep only scalars once the downloads settle. */
  const downloads = new Map<string, { took?: Promise<number>; crs?: CrsObservation }>()
  /** Each Prover owns its pause by browser client ID, independent of other runs of the profile. */
  const held = new Map<string, Map<string, ReturnType<typeof setTimeout>>>()
  const sameOriginClient = (source: ExtendableMessageEvent['source']) =>
    !!source && 'url' in source && new URL(source.url).origin === scope.location.origin

  /** Claim this client before it fetches execution assets. */
  function onClaim(event: ExtendableMessageEvent, value: Record<string, unknown>): boolean {
    if (!hasExactKeys(value, ['type']) || event.ports.length !== 1) return false
    const [port] = event.ports
    event.waitUntil(
      scope.clients.claim().then(() => {
        port.postMessage({ claimed: true })
        port.close()
      }),
    )
    return true
  }

  /** The profile a request with exactly one reply port names, if well formed. */
  const profileOf = (event: ExtendableMessageEvent, value: Record<string, unknown>) =>
    event.ports.length === 1 &&
    hasExactKeys(value, ['type', 'profile']) &&
    typeof value.profile === 'string'
      ? value.profile
      : undefined

  /**
   * Acknowledge dispatch of every profile request, counting stored and fetched ones; persistence
   * keeps the worker alive.
   */
  function onPrefetch(event: ExtendableMessageEvent, value: Record<string, unknown>): boolean {
    const profile = profileOf(event, value)
    if (profile === undefined) return false
    const [reply] = event.ports
    const requests = profiles.get(profile)
    // A build without this asset list (an older worker, or a retired version) says so at once.
    if (!requests) {
      reply.postMessage({ dispatched: false })
      reply.close()
      return true
    }
    event.waitUntil(dispatchProfile(reply, profile, requests))
    return true
  }

  async function dispatchProfile(reply: MessagePort, profile: string, requests: AssetRequest[]) {
    const started = performance.now()
    const [unstored] = await Promise.all([cache.unstored(requests), dropClosed(profile)])
    const missing = new Set(unstored)
    // Requests marked later start once the rest settle; this reply does not wait for that.
    // Later downloads an earlier run of the profile left running, as a failed run releases them,
    // or paused wait for that too, so a retry's first wave has the link; unless they would soon
    // finish, as on a fast link. A pause this run's Prover takes meanwhile ends at its release.
    // With the first wave stored there is nothing to give way to.
    const later = requests.filter((r) => r.later)
    const immediate = requests.filter((r) => !r.later && missing.has(r))
    const waiting = immediate.length > 0 && cache.pause(later)
    if (!waiting && !held.has(profile)) cache.resume(later)
    const first = immediate.map((r) => cache.prefetch(r))
    const arrived = Promise.all(first.map((j) => j.received)).then((outcomes) =>
      outcomes.every((outcome) => outcome === 'received'),
    )
    if (waiting)
      void arrived.then(() => {
        if (!held.has(profile)) cache.resume(later)
      })
    const jobs = [
      ...first,
      ...later.filter((r) => missing.has(r)).map((r) => cache.prefetch(r, true)),
    ]
    const dispatch = Promise.all(jobs.map((j) => j.dispatched)).then((sources) => {
      const fetched = sources.filter((source) => source === 'network').length
      const g1 = requests.find((r) => isG1(r) && !missing.has(r))
      const crs = g1 ? { report: storedCrs(g1.bytes!) } : jobs.find((job) => job.crs)?.crs
      const took = fetched
        ? Promise.all(jobs.map((j) => j.received))
            // As in `remaining`: a stalled download settles with its one retry.
            .then((outcomes) =>
              outcomes.includes('stalled') ? Promise.all(jobs.map((j) => j.retry())) : undefined,
            )
            .then(() => performance.now() - started)
        : undefined
      downloads.set(profile, { took, crs })
      const ack = { dispatched: true, cached: requests.length - fetched, fetched }
      // Only an outstanding first wave needs more replies. Its own jobs already tell us
      // when to release later downloads, even if another popup dispatches the same profile.
      if (later.length && sources.slice(0, first.length).includes('network')) {
        reply.postMessage({ ...ack, firstWave: true })
        return reportFirstWave(reply, immediate, first, arrived)
      }
      reply.postMessage(ack)
      reply.close()
    })
    await Promise.all([dispatch, ...jobs.map((j) => j.complete)])
  }

  /**
   * Report the profile's still-running and missing retrievals, once the running ones settle, and
   * how long its downloads took when this Worker ran them.
   */
  function onDownloads(event: ExtendableMessageEvent, value: Record<string, unknown>): boolean {
    const profile = profileOf(event, value)
    const requests = profile === undefined ? undefined : profiles.get(profile)
    if (!requests) return false
    const [reply] = event.ports
    const dispatch = downloads.get(profile!)
    event.waitUntil(
      Promise.all([cache.remaining(requests), dispatch?.took]).then(([report, took]) => {
        const crs = takeCrs(dispatch?.crs)
        reply.postMessage({ ...report, ...(took !== undefined && { took }), ...(crs && { crs }) })
        reply.close()
      }),
    )
    return true
  }

  /** Reuse the dispatch port and the same arrival promise that gates later downloads. */
  async function reportFirstWave(
    reply: MessagePort,
    first: AssetRequest[],
    jobs: ReturnType<AssetCache['prefetch']>[],
    arrived: Promise<boolean>,
  ): Promise<void> {
    const total = first.reduce((sum, r) => sum + (r.bytes ?? 0), 0)
    const progress = () => jobs.reduce((sum, job) => sum + job.progress(), 0)
    const report = () => reply.postMessage({ received: progress(), total })
    report()
    const timer = setInterval(report, PROGRESS_INTERVAL_MS)
    try {
      const success = await arrived
      reply.postMessage({ received: success ? total : progress(), total, arrived: success })
    } finally {
      clearInterval(timer)
      reply.close()
    }
  }

  /** Forget the pauses of closed windows: none of them can send its release. */
  async function dropClosed(profile: string): Promise<void> {
    const owners = held.get(profile)
    if (!owners) return
    await Promise.all(
      Array.from(owners, async ([owner, expiry]) => {
        if (await scope.clients.get(owner)) return
        clearTimeout(expiry)
        owners.delete(owner)
      }),
    )
    if (owners.size === 0 && held.get(profile) === owners) held.delete(profile)
  }

  /** Release only this client's pause. A duplicate or late release cannot lift another's. */
  function release(profile: string, owner: string, later: AssetRequest[]) {
    const owners = held.get(profile)
    if (!owners?.has(owner)) return
    clearTimeout(owners.get(owner))
    owners.delete(owner)
    if (owners.size === 0) {
      held.delete(profile)
      cache.resume(later)
    }
  }

  /** Keep competing proof downloads off the link while a short-lived token request is sent. */
  function onPriority(event: ExtendableMessageEvent, value: Record<string, unknown>): boolean {
    const profile = profileOf(event, value)
    const requests = profile === undefined ? undefined : profiles.get(profile)
    const source = event.source
    if (profile === undefined || !requests || !source || !('id' in source)) return false
    const owner = source.id
    const later = requests.filter((r) => r.later)
    const pause = value.type === 'ceremony-pause'
    if (!pause) release(profile, owner, later)
    else if (cache.pause(later) && later.length) {
      const owners = held.get(profile) ?? new Map<string, ReturnType<typeof setTimeout>>()
      if (!owners.has(owner)) {
        owners.set(
          owner,
          setTimeout(() => release(profile, owner, later), MAX_PAUSE_MS),
        )
        held.set(profile, owners)
      }
    }
    const [reply] = event.ports
    reply.postMessage(pause ? { paused: true } : { released: true })
    reply.close()
    return true
  }

  /** Hand over the kept lifecycle marks, removing them; the asker forwards them. */
  function onJournal(event: ExtendableMessageEvent, value: Record<string, unknown>): boolean {
    if (!hasExactKeys(value, ['type']) || event.ports.length !== 1) return false
    const [reply] = event.ports
    event.waitUntil(
      journal.drain().then((marks) => {
        reply.postMessage({ marks })
        reply.close()
      }),
    )
    return true
  }

  const handlers: Record<string, typeof onClaim> = {
    'ceremony-claim': onClaim,
    'ceremony-prefetch': onPrefetch,
    'ceremony-downloads': onDownloads,
    'ceremony-journal': onJournal,
    'ceremony-pause': onPriority,
    'ceremony-release': onPriority,
  }

  scope.addEventListener('install', (event) => {
    // Prefetch waits for installation, so it never waits on Cache Storage: activation holds
    // these marks, which its own write follows on the journal's queue.
    const { id } = mark('root-worker-install', 'started')
    // WebKit's update check can install the build already active again, about a second after a
    // navigation: taking over then drops a port a Prover handed the active Worker to keep. That
    // copy waits instead, and a new build, at its own URL, still takes over at once.
    const active = scope.registration.active
    const reinstall = active !== null && active.scriptURL === scope.location.href
    event.waitUntil(
      Promise.all([reinstall || scope.skipWaiting(), routeNavigations(event)]).then(() => {
        mark('root-worker-install', 'finished', id)
      }),
    )
  })
  scope.addEventListener('activate', (event) => {
    const { id } = mark('root-worker-activate', 'started')
    // Kept alive until every mark so far is written; activation already waits on Cache Storage.
    event.waitUntil(
      Promise.all([cache.reconcile(allowed.values()), scope.clients.claim()]).then(
        () => mark('root-worker-activate', 'finished', id).written,
      ),
    )
  })
  scope.addEventListener('fetch', (event) => {
    // Without static routes, a page load reaches this Worker before the network. Apart from a
    // Prover document, it goes on there; the hold only keeps this Worker until it is marked.
    if (event.request.mode === 'navigate') event.waitUntil(mark('root-worker-navigation').written)
    if (event.request.method !== 'GET') return
    const page =
      event.request.mode === 'navigate' ? documents[new URL(event.request.url).pathname] : undefined
    // This build's own Prover document, never another image's from the network.
    if (page) return event.respondWith(new Response(page.body, { headers: page.headers }))
    const spec = allowed.get(
      requestKey({
        url: event.request.url,
        range: event.request.headers.get('range') ?? undefined,
      }),
    )
    if (!spec) return
    const { response, complete } = cache.load(spec)
    event.respondWith(response)
    event.waitUntil(complete)
  })
  scope.addEventListener('message', (event) => {
    const value: unknown = event.data
    // Other traffic, including the popup port keeper's, passes untouched.
    if (!isRecord(value) || typeof value.type !== 'string' || !Object.hasOwn(handlers, value.type))
      return
    const handled = sameOriginClient(event.source) && handlers[value.type](event, value)
    // An invalid ceremony request gets no reply; its ports close.
    if (!handled) for (const port of event.ports) port.close()
  })
}
