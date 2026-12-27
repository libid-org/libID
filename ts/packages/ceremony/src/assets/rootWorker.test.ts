import { beforeEach, expect, it, vi } from 'vitest'

const {
  constructed,
  load,
  prefetch,
  unstored,
  pause,
  resume,
  reconcile,
  remaining,
  received,
  record,
  drain,
} = vi.hoisted(() => ({
  constructed: vi.fn(),
  load: vi.fn(),
  prefetch: vi.fn(),
  unstored: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  reconcile: vi.fn(),
  remaining: vi.fn(),
  received: vi.fn(),
  record: vi.fn(),
  drain: vi.fn(),
}))

vi.mock('./journal.js', () => ({
  Journal: class {
    record = record
    drain = drain
  },
}))

vi.mock('./cache.js', async (original) => ({
  ...(await original<typeof import('./cache.js')>()),
  AssetCache: class {
    constructor(...args: unknown[]) {
      constructed(...args)
    }
    load = load
    prefetch = prefetch
    unstored = unstored
    pause = pause
    resume = resume
    reconcile = reconcile
    remaining = remaining
  },
}))

vi.mock('@libid/popup/worker', () => ({ installPortKeeper: vi.fn() }))

vi.mock('virtual:ceremony-assets', () => ({
  requestsByProfile: {
    'google/1': [{ url: '/asset' }],
    'google/2': [
      { url: `/ccdp/assets/crs/${'1'.repeat(64)}/g1_compressed.dat`, bytes: 4 },
      { url: '/key' },
    ],
    'github/1': [{ url: '/a' }, { url: '/b' }],
    'x/1': [{ url: '/g1.dat', range: 'bytes=0-1', bytes: 2 }],
    'x/2': [
      { url: '/proof', later: true, bytes: 7 },
      { url: '/notary', bytes: 5 },
    ],
    'x/3': [
      { url: '/proof', later: true, bytes: 7 },
      { url: '/notary', bytes: 5 },
      { url: '/module', bytes: 3 },
    ],
  },
  allowedRequests: [
    { url: '/proof', bytes: 7 },
    { url: '/asset' },
    { url: '/g1.dat', range: 'bytes=0-1' },
  ],
  documents: {
    '/ccdp/v1/prover': { body: 'prover', headers: { 'content-type': 'text/html' } },
    '/ccdp/v1/prover/fallback': {
      body: 'fallback',
      headers: { 'content-type': 'text/html', 'cross-origin-embedder-policy': 'require-corp' },
    },
  },
}))

import { startRootWorker } from './rootWorker.js'

beforeEach(() => {
  load.mockReset()
  prefetch.mockReset()
  unstored.mockReset().mockImplementation(async (requests) => requests)
  pause.mockReset()
  resume.mockReset()
  reconcile.mockReset()
  remaining.mockReset()
  received.mockReset().mockReturnValue(0)
  record.mockReset()
  drain.mockReset()
})

/** The events of the marks recorded so far, as `event/phase`. */
const marks = () =>
  record.mock.calls.map(([m]) => (m.phase ? `${m.event}/${m.phase}` : m.event) as string)

const PREFETCH = 'https://ccdp.example/ccdp/v1/prefetch'

const ROOT = 'https://ccdp.example/ccdp/assets/0123456789ab/root.js'

/** Start the worker on a scope double; `dispatch(type, event)` runs its listener for `type`. */
function start(scope: Record<string, unknown> = {}) {
  const handlers = new Map<string, (event: unknown) => void>()
  startRootWorker({
    location: { origin: 'https://ccdp.example', href: ROOT },
    registration: { active: null },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    ...scope,
  } as unknown as ServiceWorkerGlobalScope)
  return (type: string, event: unknown) => handlers.get(type)!(event)
}

const port = () => ({ postMessage: vi.fn(), close: vi.fn() })

/** Let a dispatch learn what is stored. */
const listed = () => new Promise((resolve) => setTimeout(resolve))

it.each(['fetch', 'message'])(
  'keeps %s lifetime tied to persistence after response delivery [CSP-017]',
  async (type) => {
    const complete = Promise.withResolvers<void>()
    const response = Promise.resolve(new Response(new Uint8Array([1])))
    load.mockReturnValue({
      dispatched: Promise.resolve('network'),
      response,
      complete: complete.promise,
    })
    prefetch.mockReturnValue({ dispatched: Promise.resolve('network'), complete: complete.promise })
    const dispatch = start()
    const waits: Promise<unknown>[] = []
    const respondWith = vi.fn()
    dispatch(type === 'fetch' ? 'fetch' : 'message', {
      request: new Request('https://ccdp.example/asset'),
      respondWith,
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      data: { type: 'ceremony-prefetch', profile: 'google/1' },
      ports: [port()],
      source: { url: PREFETCH },
    })
    expect(waits).toHaveLength(1)
    let settled = false
    void waits[0].then(() => {
      settled = true
    })
    await listed()
    expect(settled).toBe(false)
    if (type === 'fetch') {
      expect(respondWith).toHaveBeenCalledWith(response)
      expect(prefetch).not.toHaveBeenCalled()
    } else {
      expect(load).not.toHaveBeenCalled()
    }
    complete.resolve()
    await waits[0]
    expect(settled).toBe(true)
  },
)

it('acknowledges prefetch dispatch on its port once every profile request is dispatched [LIBID-BROWSER-029]', async () => {
  const dispatched = Promise.withResolvers<string>()
  prefetch.mockReturnValue({
    dispatched: dispatched.promise,
    complete: Promise.resolve(),
  })
  const reply = port()
  const waits: Promise<unknown>[] = []
  start()('message', {
    data: { type: 'ceremony-prefetch', profile: 'google/1' },
    ports: [reply],
    source: { url: PREFETCH },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  await listed()
  // Profile paths are prefetched at the worker's origin without reading cached bodies.
  expect(prefetch).toHaveBeenCalledExactlyOnceWith({ url: 'https://ccdp.example/asset' })
  expect(load).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(reply.postMessage).not.toHaveBeenCalled()
  dispatched.resolve('network')
  await waits[0]
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
    dispatched: true,
    cached: 0,
    fetched: 1,
  })
  expect(reply.close).toHaveBeenCalledOnce()
})

it('counts stored and fetched profile requests in the acknowledgement [LIBID-BROWSER-029]', async () => {
  for (const source of ['cache', 'network'])
    prefetch.mockReturnValueOnce({
      dispatched: Promise.resolve(source),
      complete: Promise.resolve(),
    })
  const reply = port()
  const waits: Promise<unknown>[] = []
  start()('message', {
    data: { type: 'ceremony-prefetch', profile: 'github/1' },
    ports: [reply],
    source: { url: PREFETCH },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  await waits[0]
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
    dispatched: true,
    cached: 1,
    fetched: 1,
  })
  expect(load).not.toHaveBeenCalled()
})

it('starts no lookup for a stored request and still reports its G1 as reused [LIBID-BROWSER-029]', async () => {
  prefetch.mockReturnValue({
    dispatched: Promise.resolve('network'),
    received: Promise.resolve('received'),
    complete: Promise.resolve(),
  })
  unstored.mockImplementation(async (requests) => requests.slice(1))
  remaining.mockResolvedValue({ pending: 0, missing: 0 })
  const dispatch = start()
  const { reply, waits } = message(dispatch, 'ceremony-prefetch', 'google/2')
  await waits[0]
  expect(prefetch).toHaveBeenCalledExactlyOnceWith({ url: 'https://ccdp.example/key' })
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
    dispatched: true,
    cached: 1,
    fetched: 1,
  })
  const report = message(dispatch, 'ceremony-downloads', 'google/2')
  await report.waits[0]
  expect(report.reply.postMessage.mock.calls[0][0].crs).toEqual({
    'crs-source': 'exact',
    'crs-size': 4,
    'crs-reused-bytes': 4,
    'crs-fetch-bytes': 0,
    'crs-attempts': 0,
    'crs-transfer-bytes': 0,
  })
})

/** Dispatch `profile` to `dispatch`, returning the reply port and the kept waits. */
function message(dispatch: ReturnType<typeof start>, type: string, profile: string, id = 'client') {
  const reply = port()
  const waits: Promise<unknown>[] = []
  dispatch('message', {
    data: { type, profile },
    ports: [reply],
    source: { url: PREFETCH, id },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  return { reply, waits }
}

/** Fetch every request, the notary's arrival standing for the first wave's. */
function gatedPrefetch(notary: Promise<void>, outcome = 'received') {
  prefetch.mockImplementation((_, later = false) => ({
    dispatched: Promise.resolve('network'),
    received: later ? Promise.resolve('received') : notary.then(() => outcome),
    retry: () => undefined,
    watch: vi.fn(),
    progress: received,
    complete: Promise.resolve(),
  }))
}

it('prefetches later requests once the others arrive, acknowledging all at once [LIBID-BROWSER-029]', async () => {
  const notary = Promise.withResolvers<void>()
  gatedPrefetch(notary.promise)
  pause.mockReturnValue(true)
  const { reply, waits } = message(start(), 'ceremony-prefetch', 'x/2')
  await listed()
  expect(prefetch.mock.calls).toEqual([
    [{ url: 'https://ccdp.example/notary', bytes: 5 }],
    [{ url: 'https://ccdp.example/proof', later: true, bytes: 7 }, true],
  ])
  // Held before any is dispatched.
  expect(pause).toHaveBeenCalledExactlyOnceWith([proof])
  expect(pause.mock.invocationCallOrder[0]).toBeLessThan(prefetch.mock.invocationCallOrder[0])
  await vi.waitFor(() =>
    expect(reply.postMessage).toHaveBeenNthCalledWith(1, {
      dispatched: true,
      firstWave: true,
      cached: 0,
      fetched: 2,
    }),
  )
  expect(reply.close).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()
  notary.resolve()
  await waits[0]
  expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
})

const proof = { url: 'https://ccdp.example/proof', later: true, bytes: 7 }

it("pauses the profile's later downloads and continues them at its release [LIBID-BROWSER-029]", () => {
  const dispatch = start()
  pause.mockReturnValue(true)
  const paused = message(dispatch, 'ceremony-pause', 'x/2')
  expect(pause).toHaveBeenCalledExactlyOnceWith([proof])
  expect(resume).not.toHaveBeenCalled()
  expect(paused.reply.postMessage).toHaveBeenCalledExactlyOnceWith({ paused: true })
  expect(paused.reply.close).toHaveBeenCalledOnce()
  const released = message(dispatch, 'ceremony-release', 'x/2')
  expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
  expect(released.reply.postMessage).toHaveBeenCalledExactlyOnceWith({ released: true })
  // A profile without later requests pauses nothing.
  message(dispatch, 'ceremony-pause', 'github/1')
  expect(pause).toHaveBeenLastCalledWith([])
})

it('continues at once a pause an earlier run left when the rest would soon finish [LIBID-BROWSER-029]', async () => {
  gatedPrefetch(Promise.resolve())
  pause.mockReturnValue(false)
  const dispatch = start()
  message(dispatch, 'ceremony-pause', 'x/2')
  await message(dispatch, 'ceremony-prefetch', 'x/2').waits[0]
  expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
  expect(resume.mock.invocationCallOrder[0]).toBeLessThan(prefetch.mock.invocationCallOrder[0])
})

it("leaves a pause the Prover takes before the rest arrive to the Prover's release [LIBID-BROWSER-029]", async () => {
  const notary = Promise.withResolvers<void>()
  gatedPrefetch(notary.promise)
  pause.mockReturnValue(true)
  const dispatch = start()
  message(dispatch, 'ceremony-prefetch', 'x/2')
  message(dispatch, 'ceremony-pause', 'x/2')
  notary.resolve()
  await new Promise((resolve) => setTimeout(resolve))
  expect(resume).not.toHaveBeenCalled()
  message(dispatch, 'ceremony-release', 'x/2')
  expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
})

it.each(['ceremony-pause', 'ceremony-release'])(
  'answers no %s for an unknown profile [LIBID-BROWSER-029]',
  (type) => {
    const { reply } = message(start(), type, 'other/1')
    expect(reply.postMessage).not.toHaveBeenCalled()
    expect(reply.close).toHaveBeenCalledOnce()
    expect(pause).not.toHaveBeenCalled()
    expect(resume).not.toHaveBeenCalled()
  },
)

it('gives the cache every allowed request at its absolute URL, as it stores them [LIBID-ASSET-021]', () => {
  constructed.mockReset()
  start()
  expect(constructed).toHaveBeenCalledOnce()
  expect(constructed.mock.calls[0].slice(0, 2)).toEqual([
    'https://ccdp.example',
    [
      { url: 'https://ccdp.example/proof', bytes: 7 },
      { url: 'https://ccdp.example/asset' },
      { url: 'https://ccdp.example/g1.dat', range: 'bytes=0-1' },
    ],
  ])
})

it('dispatches ranged CRS prefetch through cache.prefetch without calling load', async () => {
  prefetch.mockReturnValueOnce({
    dispatched: Promise.resolve('cache'),
    complete: Promise.resolve(),
  })
  const reply = port()
  const waits: Promise<unknown>[] = []
  start()('message', {
    data: { type: 'ceremony-prefetch', profile: 'x/1' },
    ports: [reply],
    source: { url: PREFETCH },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  await waits[0]
  expect(prefetch).toHaveBeenCalledExactlyOnceWith({
    url: 'https://ccdp.example/g1.dat',
    range: 'bytes=0-1',
    bytes: 2,
  })
  expect(load).not.toHaveBeenCalled()
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
    dispatched: true,
    cached: 1,
    fetched: 0,
  })
})

it('reports running and missing profile retrievals once the running ones settle [LIBID-BROWSER-029]', async () => {
  const settled = Promise.withResolvers<{ pending: number; missing: number }>()
  remaining.mockReturnValue(settled.promise)
  const reply = port()
  const waits: Promise<unknown>[] = []
  start()('message', {
    data: { type: 'ceremony-downloads', profile: 'github/1' },
    ports: [reply],
    source: { url: 'https://ccdp.example/ccdp/v1/prover' },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  // Only running retrievals are joined; the report starts none.
  expect(remaining).toHaveBeenCalledExactlyOnceWith([
    { url: 'https://ccdp.example/a' },
    { url: 'https://ccdp.example/b' },
  ])
  expect(load).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(reply.postMessage).not.toHaveBeenCalled()
  settled.resolve({ pending: 2, missing: 1 })
  await waits[0]
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({ pending: 2, missing: 1 })
  expect(reply.close).toHaveBeenCalledOnce()
})

it('reports how long a prefetch that fetched took until its downloads settled [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  const download = Promise.withResolvers<void>()
  prefetch.mockReturnValue({
    dispatched: Promise.resolve('network'),
    received: download.promise,
    complete: Promise.resolve(),
  })
  remaining.mockResolvedValue({ pending: 1, missing: 0 })
  const dispatch = start()
  const ask = (type: string, url: string) => {
    const reply = port()
    const waits: Promise<unknown>[] = []
    dispatch('message', {
      data: { type, profile: 'github/1' },
      ports: [reply],
      source: { url },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    })
    return { reply, waits }
  }
  ask('ceremony-prefetch', PREFETCH)
  await vi.advanceTimersByTimeAsync(1500)
  const report = ask('ceremony-downloads', 'https://ccdp.example/ccdp/v1/prover')
  download.resolve()
  await report.waits[0]
  expect(report.reply.postMessage).toHaveBeenCalledExactlyOnceWith({
    pending: 1,
    missing: 0,
    took: 1500,
  })
  // A later ceremony served from the cache reports no download, not the earlier one's.
  prefetch.mockReturnValue({
    dispatched: Promise.resolve('cache'),
    received: Promise.resolve(),
    complete: Promise.resolve(),
  })
  await ask('ceremony-prefetch', PREFETCH).waits[0]
  const warm = ask('ceremony-downloads', 'https://ccdp.example/ccdp/v1/prover')
  await warm.waits[0]
  expect(warm.reply.postMessage).toHaveBeenCalledExactlyOnceWith({ pending: 1, missing: 0 })
  vi.useRealTimers()
})

it('reports the first wave on the dispatch port without rechecking storage [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  try {
    const notary = Promise.withResolvers<void>()
    gatedPrefetch(notary.promise)
    received.mockReturnValueOnce(0).mockReturnValueOnce(3)
    const { reply, waits } = message(start(), 'ceremony-prefetch', 'x/2')
    await vi.advanceTimersByTimeAsync(250)
    expect(received).toHaveBeenCalledTimes(2)
    expect(reply.postMessage.mock.calls).toEqual([
      [{ dispatched: true, firstWave: true, cached: 0, fetched: 2 }],
      [{ received: 0, total: 5 }],
      [{ received: 3, total: 5 }],
    ])
    notary.resolve()
    await waits[0]
    expect(reply.postMessage).toHaveBeenLastCalledWith({ received: 5, total: 5, arrived: true })
    expect(reply.close).toHaveBeenCalledOnce()
    expect(remaining).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['cache', 'network'])(
  'ends at dispatch for a cached first wave with later requests from %s [LIBID-BROWSER-029]',
  async (later) => {
    prefetch.mockImplementation((_, after) => ({
      dispatched: Promise.resolve(after ? later : 'cache'),
      received: Promise.resolve(),
      complete: Promise.resolve(),
    }))
    const { reply, waits } = message(start(), 'ceremony-prefetch', 'x/2')
    await waits[0]
    const fetched = later === 'network' ? 1 : 0
    expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
      dispatched: true,
      cached: 2 - fetched,
      fetched,
    })
    expect(reply.close).toHaveBeenCalledOnce()
    expect(remaining).not.toHaveBeenCalled()
    expect(received).not.toHaveBeenCalled()
  },
)

it('counts a stalled download as settled once its retry is [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  try {
    const retry = Promise.withResolvers<string>()
    prefetch.mockReturnValue({
      dispatched: Promise.resolve('network'),
      received: Promise.resolve('stalled'),
      retry: () => retry.promise,
      complete: Promise.resolve(),
    })
    remaining.mockResolvedValue({ pending: 1, missing: 0 })
    const dispatch = start()
    message(dispatch, 'ceremony-prefetch', 'github/1')
    await vi.advanceTimersByTimeAsync(2000)
    retry.resolve('received')
    await vi.advanceTimersByTimeAsync(0)
    const report = message(dispatch, 'ceremony-downloads', 'github/1')
    await report.waits[0]
    expect(report.reply.postMessage).toHaveBeenCalledExactlyOnceWith({
      pending: 1,
      missing: 0,
      took: 2000,
    })
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  {
    state: 'part of the first wave is missing',
    missing: '/module',
    pauses: 1,
    starts: [expect.objectContaining({ url: 'https://ccdp.example/module' })],
    replies: [
      [{ dispatched: true, firstWave: true, cached: 2, fetched: 1 }],
      [{ received: 0, total: 3 }],
      [{ received: 3, total: 3, arrived: true }],
    ],
  },
  {
    state: 'only a later request is missing',
    missing: '/proof',
    pauses: 0,
    starts: [expect.objectContaining({ url: 'https://ccdp.example/proof' }), true],
    replies: [[{ dispatched: true, cached: 2, fetched: 1 }]],
  },
])(
  'fetches and counts only what is missing when $state [LIBID-BROWSER-029]',
  async ({ missing, pauses, starts, replies }) => {
    pause.mockReturnValue(true)
    unstored.mockImplementation(async (requests: { url: string }[]) =>
      requests.filter((r) => r.url.endsWith(missing)),
    )
    gatedPrefetch(Promise.resolve())
    const { reply, waits } = message(start(), 'ceremony-prefetch', 'x/3')
    await waits[0]
    expect(prefetch).toHaveBeenCalledExactlyOnceWith(...starts)
    expect(reply.postMessage.mock.calls).toEqual(replies)
    expect(reply.close).toHaveBeenCalledOnce()
    // A stored first wave leaves running later downloads alone; a pause is released either way.
    expect(pause).toHaveBeenCalledTimes(pauses)
    expect(resume).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ url: 'https://ccdp.example/proof' }),
    ])
  },
)

it('keeps progress on each dispatch port until its own first wave settles [LIBID-BROWSER-029]', async () => {
  const dispatch = start()
  const slow = Promise.withResolvers<void>()
  gatedPrefetch(slow.promise)
  const first = message(dispatch, 'ceremony-prefetch', 'x/2')
  await listed()
  gatedPrefetch(Promise.resolve())
  const second = message(dispatch, 'ceremony-prefetch', 'x/2')
  await second.waits[0]
  expect(second.reply.close).toHaveBeenCalledOnce()
  expect(first.reply.close).not.toHaveBeenCalled()
  slow.resolve()
  await first.waits[0]
  expect(first.reply.close).toHaveBeenCalledOnce()
  expect(remaining).not.toHaveBeenCalled()
})

it('claims a same-origin client before acknowledging on its port', async () => {
  const claim = Promise.withResolvers<void>()
  const clients = { claim: vi.fn(() => claim.promise) }
  const reply = port()
  const waits: Promise<unknown>[] = []
  start({ clients })('message', {
    data: { type: 'ceremony-claim' },
    ports: [reply],
    source: { url: 'https://ccdp.example/ccdp/v1/prover' },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  expect(clients.claim).toHaveBeenCalledOnce()
  expect(waits).toHaveLength(1)
  await Promise.resolve()
  expect(reply.postMessage).not.toHaveBeenCalled()
  claim.resolve()
  await waits[0]
  expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({ claimed: true })
  expect(reply.close).toHaveBeenCalledOnce()
})

it('a reinstall of the build already active waits; another build takes over at once', () => {
  const waitUntil = () => {}
  for (const [active, takesOver] of [
    [ROOT, false],
    ['https://ccdp.example/ccdp/assets/ba9876543210/root.js', true],
  ] as const) {
    const skipWaiting = vi.fn(async () => {})
    start({ skipWaiting, registration: { active: { scriptURL: active } } })('install', {
      waitUntil,
    })
    expect(skipWaiting).toHaveBeenCalledTimes(takesOver ? 1 : 0)
  }
})

it('reconciles every allowed URL/range on activation while claiming clients [TEST-DIST-07]', async () => {
  const waits: unknown[] = []
  const skipWaiting = vi.fn(async () => {})
  const clients = { claim: vi.fn(async () => {}) }
  const dispatch = start({ skipWaiting, clients })
  const waitUntil = (p: unknown) => waits.push(p)
  dispatch('install', { waitUntil })
  expect(skipWaiting).toHaveBeenCalledOnce()
  dispatch('activate', { waitUntil })
  expect(clients.claim).toHaveBeenCalledOnce()
  expect(reconcile).toHaveBeenCalledOnce()
  expect([...reconcile.mock.calls[0][0]]).toEqual([
    { url: 'https://ccdp.example/proof', bytes: 7 },
    { url: 'https://ccdp.example/asset' },
    { url: 'https://ccdp.example/g1.dat', range: 'bytes=0-1' },
  ])
  expect(waits).toHaveLength(2)
  await Promise.all(waits)
})

it.each([
  ['a non-GET request', 'POST', 'https://ccdp.example/asset', {}],
  ['an unlisted URL', 'GET', 'https://ccdp.example/other', {}],
  ['a listed URL with another range', 'GET', 'https://ccdp.example/g1.dat', { Range: 'bytes=0-9' }],
  ['a ranged asset without its range', 'GET', 'https://ccdp.example/g1.dat', {}],
])('leaves %s to the network', (_, method, url, headers) => {
  const respondWith = vi.fn()
  const waitUntil = vi.fn()
  start()('fetch', { request: new Request(url, { method, headers }), respondWith, waitUntil })
  expect(respondWith).not.toHaveBeenCalled()
  expect(waitUntil).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
})

it('serves an allowed range from the cache', () => {
  const response = Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 206 }))
  load.mockReturnValue({ response, complete: Promise.resolve() })
  const respondWith = vi.fn()
  start()('fetch', {
    request: new Request('https://ccdp.example/g1.dat', { headers: { Range: 'bytes=0-1' } }),
    respondWith,
    waitUntil: vi.fn(),
  })
  expect(load).toHaveBeenCalledExactlyOnceWith({
    url: 'https://ccdp.example/g1.dat',
    range: 'bytes=0-1',
  })
  expect(respondWith).toHaveBeenCalledWith(response)
})

it.each([
  [{ type: 'ceremony-claim' }, 'https://evil.example/page'],
  [{ type: 'ceremony-claim', extra: true }, 'https://ccdp.example/ccdp/v1/prover'],
  [{ type: 'ceremony-prefetch', profile: 'google/1' }, 'https://evil.example/page'],
  [{ type: 'ceremony-downloads', profile: 'google/1' }, 'https://evil.example/page'],
  [{ type: 'ceremony-downloads', profile: 'other/1' }, 'https://ccdp.example/ccdp/v1/prover'],
  [{ type: 'ceremony-downloads', profile: 'toString' }, 'https://ccdp.example/ccdp/v1/prover'],
])('closes the ports of an invalid ceremony request %j from %s without replying', (data, url) => {
  const claim = vi.fn(async () => {})
  const reply = port()
  const waitUntil = vi.fn()
  start({ clients: { claim } })('message', { data, ports: [reply], source: { url }, waitUntil })
  expect(reply.close).toHaveBeenCalledOnce()
  expect(reply.postMessage).not.toHaveBeenCalled()
  expect(waitUntil).not.toHaveBeenCalled()
  expect(claim).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
  expect(prefetch).not.toHaveBeenCalled()
  expect(remaining).not.toHaveBeenCalled()
})

it.each([
  ['a claim with two ports', { type: 'ceremony-claim' }, 2, PREFETCH],
  ['a prefetch without a port', { type: 'ceremony-prefetch', profile: 'google/1' }, 0, PREFETCH],
  ['a non-string profile', { type: 'ceremony-prefetch', profile: ['google/1'] }, 1, PREFETCH],
  [
    'a download report without a port',
    { type: 'ceremony-downloads', profile: 'google/1' },
    0,
    PREFETCH,
  ],
  ['a request without a client source', { type: 'ceremony-claim' }, 1, undefined],
])('closes every port of %s without replying', (_, data, count, url) => {
  const claim = vi.fn(async () => {})
  const ports = Array.from({ length: count }, port)
  const waitUntil = vi.fn()
  start({ clients: { claim } })('message', {
    data,
    ports,
    source: url === undefined ? null : { url },
    waitUntil,
  })
  for (const reply of ports) {
    expect(reply.close).toHaveBeenCalledOnce()
    expect(reply.postMessage).not.toHaveBeenCalled()
  }
  expect(waitUntil).not.toHaveBeenCalled()
  expect(claim).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
  expect(prefetch).not.toHaveBeenCalled()
})

it.each(['other/1', 'toString'])(
  'answers a request for an asset list it does not serve, %s, at once',
  (profile) => {
    const reply = port()
    const waitUntil = vi.fn()
    start()('message', {
      data: { type: 'ceremony-prefetch', profile },
      ports: [reply],
      source: { url: PREFETCH },
      waitUntil,
    })
    expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({ dispatched: false })
    expect(reply.close).toHaveBeenCalledOnce()
    expect(waitUntil).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    expect(prefetch).not.toHaveBeenCalled()
  },
)

it.each([
  ['popup port keeper traffic', { type: 'popup-port' }],
  ['an inherited message type', { type: 'toString' }],
  ['a constructor message type', { type: 'constructor' }],
  ['a non-record', 'ceremony-claim'],
  ['null', null],
])('passes %s through untouched', (_, data) => {
  const reply = port()
  const waitUntil = vi.fn()
  start()('message', { data, ports: [reply], source: { url: PREFETCH }, waitUntil })
  expect(reply.close).not.toHaveBeenCalled()
  expect(reply.postMessage).not.toHaveBeenCalled()
  expect(waitUntil).not.toHaveBeenCalled()
})

it('routes page loads but the Prover documents to the network at install, and marks install and activation [LIBID-BROWSER-029] [CSP-018]', async () => {
  const waits: Promise<unknown>[] = []
  const addRoutes = vi.fn(async (_: object) => {})
  const dispatch = start({ skipWaiting: async () => {}, clients: { claim: async () => {} } })
  expect(marks()).toEqual(['root-worker-start'])
  dispatch('install', { waitUntil: (p: Promise<unknown>) => waits.push(p), addRoutes })
  // The first matching rule wins.
  expect(addRoutes.mock.calls).toEqual([
    [{ condition: { urlPattern: '/ccdp/v1/prover#*' }, source: 'fetch-event' }],
    [{ condition: { urlPattern: '/ccdp/v1/prover/fallback#*' }, source: 'fetch-event' }],
    [{ condition: { requestMode: 'navigate' }, source: 'network' }],
  ])
  // A browser activates only once installation settles.
  await Promise.all(waits)
  dispatch('activate', { waitUntil: (p: Promise<unknown>) => waits.push(p) })
  await Promise.all(waits)
  expect(marks()).toEqual([
    'root-worker-start',
    'root-worker-install/started',
    'root-worker-install/finished',
    'root-worker-activate/started',
    'root-worker-activate/finished',
  ])
  // Each finish pairs with its start by operation ID.
  const ids = record.mock.calls.map(([m]) => m.operationId)
  expect(ids[2]).toBe(ids[1])
  expect(ids[4]).toBe(ids[3])
  expect(new Set(ids).size).toBe(3)
})

it.each([
  ['lacks the API', undefined],
  [
    'rejects the rule',
    () => {
      throw new TypeError('invalid rule')
    },
  ],
  ['refuses asynchronously', async () => Promise.reject(new TypeError('invalid rule'))],
])('still installs when the browser %s', async (_, refuse) => {
  const waits: Promise<unknown>[] = []
  const addRoutes = refuse && vi.fn(refuse)
  start({ skipWaiting: async () => {} })('install', {
    waitUntil: (p: Promise<unknown>) => waits.push(p),
    addRoutes,
  })
  await Promise.all(waits)
  // A refused rule drops no other.
  if (addRoutes) expect(addRoutes).toHaveBeenCalledTimes(3)
  expect(marks()).toContain('root-worker-install/finished')
})

it('serves its own Prover documents to page loads, and nothing else [CSP-018]', async () => {
  const fetch = start()
  const served = async (request: object) => {
    const respondWith = vi.fn()
    fetch('fetch', {
      request: { method: 'GET', mode: 'navigate', headers: new Headers(), ...request },
      respondWith,
      waitUntil: vi.fn(),
    })
    const response: Response | undefined = respondWith.mock.calls[0]?.[0]
    return (
      response && { body: await response.text(), headers: Object.fromEntries(response.headers) }
    )
  }
  expect(await served({ url: 'https://ccdp.example/ccdp/v1/prover#ceremonyId=a' })).toEqual({
    body: 'prover',
    headers: { 'content-type': 'text/html' },
  })
  expect(await served({ url: 'https://ccdp.example/ccdp/v1/prover/fallback' })).toEqual({
    body: 'fallback',
    headers: { 'content-type': 'text/html', 'cross-origin-embedder-policy': 'require-corp' },
  })
  for (const request of [
    { url: 'https://ccdp.example/ccdp/v1/prover/' },
    { url: 'https://ccdp.example/ccdp/v1/prover', method: 'POST' },
    { url: 'https://ccdp.example/ccdp/v1/prover', mode: 'same-origin' },
  ])
    expect(await served(request)).toBeUndefined()
  expect(marks().filter((m) => m === 'root-worker-navigation')).toHaveLength(4)
})

it('marks page loads that reach the fetch handler, which still declines them', () => {
  const respondWith = vi.fn()
  start()('fetch', {
    // Node cannot construct a navigation Request.
    request: { method: 'GET', mode: 'navigate', url: PREFETCH, headers: new Headers() },
    respondWith,
    waitUntil: vi.fn(),
  })
  expect(marks()).toEqual(['root-worker-start', 'root-worker-navigation'])
  expect(respondWith).not.toHaveBeenCalled()
})

it('holds activation and page loads until their marks are written, never installation [LIBID-BROWSER-029]', async () => {
  // A stalled Cache Storage: no journal write settles until released.
  const stored = Promise.withResolvers<void>()
  record.mockReturnValue(stored.promise)
  const waits: Promise<unknown>[] = []
  let dispatching = false
  // A browser accepts waitUntil only while the event is active; these holds are all synchronous.
  const waitUntil = (p: Promise<unknown>) => {
    if (!dispatching) throw new DOMException('Event is not active', 'InvalidStateError')
    waits.push(p)
  }
  const handle = start({ skipWaiting: async () => {}, clients: { claim: async () => {} } })
  const dispatch = (type: string, event: object) => {
    dispatching = true
    handle(type, { waitUntil, ...event })
    dispatching = false
  }
  dispatch('install', { addRoutes: async () => {} })
  // Prefetch waits for installation, which settles despite the stall.
  await Promise.all(waits)
  dispatch('activate', {})
  const activated = vi.fn()
  void waits.at(-1)!.then(activated)
  await vi.waitFor(() => expect(marks()).toContain('root-worker-activate/finished'))
  expect(activated).not.toHaveBeenCalled()
  dispatch('fetch', {
    request: { method: 'GET', mode: 'navigate', url: PREFETCH, headers: new Headers() },
    respondWith: vi.fn(),
  })
  expect(waits.at(-1)).toBe(stored.promise)
  stored.resolve()
  await vi.waitFor(() => expect(activated).toHaveBeenCalledOnce())
})

it('hands kept marks to a same-origin client and removes them [LIBID-BROWSER-029]', async () => {
  const kept = [{ event: 'root-worker-start', timestamp: 1, operationId: 'a' }]
  drain.mockResolvedValue(kept)
  const reply = port()
  const waits: Promise<unknown>[] = []
  start()('message', {
    data: { type: 'ceremony-journal' },
    ports: [reply],
    source: { url: PREFETCH },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  await Promise.all(waits)
  expect(reply.postMessage).toHaveBeenCalledWith({ marks: kept })
  expect(reply.close).toHaveBeenCalledOnce()
})

it('answers no malformed journal request', () => {
  const reply = port()
  start()('message', {
    data: { type: 'ceremony-journal', extra: 1 },
    ports: [reply],
    source: { url: PREFETCH },
    waitUntil: vi.fn(),
  })
  expect(drain).not.toHaveBeenCalled()
  expect(reply.close).toHaveBeenCalledOnce()
})

it.each(['failed', 'stalled'])(
  'releases later requests without reporting a %s first wave as complete',
  async (outcome) => {
    gatedPrefetch(Promise.resolve(), outcome)
    pause.mockReturnValue(true)
    const { reply, waits } = message(start(), 'ceremony-prefetch', 'x/2')
    await waits[0]
    expect(reply.postMessage).toHaveBeenLastCalledWith({ received: 0, total: 5, arrived: false })
    expect(reply.close).toHaveBeenCalledOnce()
    expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
  },
)

it('continues later downloads once the rest arrive when the pausing window is closed, not while it is open [LIBID-BROWSER-029]', async () => {
  gatedPrefetch(Promise.resolve())
  pause.mockReturnValue(true)
  const open = new Set(['first', 'second'])
  const get = async (id: string) => (open.has(id) ? { id } : undefined)
  const dispatch = start({ clients: { get } })
  message(dispatch, 'ceremony-pause', 'x/2', 'first')
  message(dispatch, 'ceremony-pause', 'x/2', 'second')
  open.delete('first')
  await message(dispatch, 'ceremony-prefetch', 'x/2', 'next').waits[0]
  expect(resume).not.toHaveBeenCalled()
  open.delete('second')
  await message(dispatch, 'ceremony-prefetch', 'x/2', 'next').waits[0]
  expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
})

it('holds a pause for a minute from the last time its Prover asked', async () => {
  vi.useFakeTimers()
  try {
    const dispatch = start({ clients: { get: async (id: string) => ({ id }) } })
    pause.mockReturnValue(true)
    message(dispatch, 'ceremony-pause', 'x/2', 'first')
    await vi.advanceTimersByTimeAsync(50_000)
    message(dispatch, 'ceremony-pause', 'x/2', 'first')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps overlapping Provers paused independently and expires a lost release [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  try {
    const dispatch = start({ clients: { get: async (id: string) => ({ id }) } })
    pause.mockReturnValue(true)
    message(dispatch, 'ceremony-pause', 'x/2', 'first')
    message(dispatch, 'ceremony-pause', 'x/2', 'second')
    gatedPrefetch(Promise.resolve())
    await message(dispatch, 'ceremony-prefetch', 'x/2', 'next').waits[0]
    message(dispatch, 'ceremony-release', 'x/2', 'first')
    message(dispatch, 'ceremony-release', 'x/2', 'first')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(resume).toHaveBeenCalledExactlyOnceWith([proof])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
