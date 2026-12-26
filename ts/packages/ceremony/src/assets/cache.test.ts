import { afterEach, expect, it, vi } from 'vitest'
import { AssetCache, PAUSE_WORTH_MS } from './cache.js'
import { takeCrs } from './crs.js'
import { NETWORK_RETRIES } from './download.js'
import type { AssetRequest } from './index.js'
import { Journal } from './journal.js'

const spec = { url: 'https://assets.example/g1', range: 'bytes=0-1', bytes: 2 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Deliver `request` through an empty cache whose network answers with `response`. */
function served(response: Response, request: AssetRequest = spec) {
  vi.stubGlobal('caches', {
    open: async () => ({ match: async () => undefined, put: async () => {} }),
  })
  vi.stubGlobal('fetch', async () => response)
  return new AssetCache('https://ccdp.example').load(request).response
}

/** A body of `bytes` zero bytes under `init`. */
const body = (bytes: number, init: ResponseInit = {}) => new Response(new Uint8Array(bytes), init)

it('joins pending downloads and preserves independent readers and worker CSP in stored bodies [CSP-019] [LIBID-ASSET-019] [LIBID-ASSET-021] [LIBID-PROVER-016]', async () => {
  const stored = new Map<string, Response>()
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (k: string) => stored.get(k)?.clone(),
      put: async (k: string, r: Response) => {
        stored.set(k, r)
      },
      delete: async (k: string) => stored.delete(k),
    }),
  })
  let resolve!: (response: Response) => void
  const fetching = vi.fn(
    () =>
      new Promise<Response>((r) => {
        resolve = r
      }),
  )
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  const first = cache.load(spec)
  await first.dispatched
  expect(fetching).toHaveBeenCalledTimes(1)
  const second = cache.load(spec)
  await second.dispatched
  expect(fetching).toHaveBeenCalledTimes(1)
  resolve(
    new Response(new Uint8Array([4, 5]), {
      status: 206,
      headers: {
        'Content-Security-Policy': "default-src 'none'",
        'Content-Range': 'bytes 0-1/100',
      },
    }),
  )
  const [a, b] = await Promise.all([first.response, second.response])
  expect([a.status, b.status]).toEqual([206, 206])
  expect(a.headers.get('content-range')).toBe('bytes 0-1/100')
  const [saved] = stored.values()
  expect(saved.status).toBe(200)
  expect(new Uint8Array(await saved.clone().arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  expect(new Uint8Array(await a.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  expect(new Uint8Array(await b.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  const hit = await cache.load(spec).response
  expect(hit.status).toBe(206)
  expect(hit.headers.get('content-security-policy')).toBe("default-src 'none'")
  expect(fetching).toHaveBeenCalledTimes(1)
})

it.each([200, 404])('rejects status %i for range fetches [LIBID-ASSET-021]', async (status) => {
  await expect(served(body(2, { status }))).rejects.toThrow('Invalid asset response')
})

it('allows unexposed range headers but rejects exposed mismatches and wrong lengths [LIBID-ASSET-021]', async () => {
  await expect(served(body(2, { status: 206 }))).resolves.toBeInstanceOf(Response)
  await expect(
    served(body(2, { status: 206, headers: { 'Content-Range': 'bytes 2-3/100' } })),
  ).rejects.toThrow('Unexpected asset range')
  await expect(
    served(body(2, { status: 206, headers: { 'Content-Length': '3' } })),
  ).rejects.toThrow('Unexpected asset size')
})

it('checks the exposed length only where the encoding is visible too [LIBID-ASSET-021]', async () => {
  const declared = { url: spec.url, bytes: 100 }
  const compressed = () => body(100, { headers: { 'Content-Length': '40' } })
  await expect(served(compressed(), declared)).rejects.toThrow('Unexpected asset size')
  const cors = Object.defineProperty(compressed(), 'type', { value: 'cors' })
  await expect(served(cors, declared)).resolves.toBeInstanceOf(Response)
})

it('rejects a malformed Content-Range even without a requested range [LIBID-ASSET-021]', async () => {
  for (const range of ['bytes 0-1/0x10', 'bytes 0-1', 'items 0-1/2'])
    await expect(
      served(body(2, { headers: { 'Content-Range': range } }), { url: spec.url }),
    ).rejects.toThrow('Unexpected asset range')
})

it('storage denial still fetches; failed bodies never become a reusable flight [LIBID-ASSET-019]', async () => {
  vi.stubGlobal('caches', {
    open: async () => {
      throw new Error('denied')
    },
  })
  const fetcher = vi.fn(async () => new Response(new Uint8Array([1]), { status: 206 }))
  vi.stubGlobal('fetch', fetcher)
  const cache = new AssetCache('https://ccdp.example')
  await expect(cache.load(spec).response).rejects.toThrow('Incomplete')
  await expect(cache.load(spec).response).rejects.toThrow('Incomplete')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it.each(['application/wasm', 'text/javascript'])(
  'returns ordinary cached %s bodies without consuming them',
  async (mime) => {
    const hit = new Response(new Uint8Array([4, 5]), {
      headers: {
        'Content-Type': mime,
        'Content-Length': '2',
        'Content-Security-Policy': "default-src 'none'",
      },
    })
    vi.stubGlobal('caches', { open: async () => ({ match: async () => hit }) })
    const fetching = vi.fn()
    vi.stubGlobal('fetch', fetching)
    const loaded = new AssetCache('https://ccdp.example').load({
      url: 'https://ccdp.example/asset',
      bytes: 2,
      mime,
    })
    const result = await loaded.response
    await loaded.dispatched
    expect(result).toBe(hit)
    expect(hit.bodyUsed).toBe(false)
    expect(fetching).not.toHaveBeenCalled()
    expect(result.headers.get('content-security-policy')).toBe("default-src 'none'")
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  },
)

it.each(['miss', 'denied'])(
  'uses the browser HTTP cache after a Cache Storage %s, retaining request options [LIBID-ASSET-021]',
  async (storage) => {
    vi.stubGlobal('caches', {
      open: async () => {
        if (storage === 'denied') throw new Error('denied')
        return { match: async () => undefined, put: async () => {} }
      },
    })
    const fetching = vi.fn(async () => new Response(new Uint8Array([4, 5]), { status: 206 }))
    vi.stubGlobal('fetch', fetching)
    const clone = vi.spyOn(Response.prototype, 'clone')
    const response = await new AssetCache('https://ccdp.example').load(spec).response
    if (storage === 'denied') expect(clone).not.toHaveBeenCalled()
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
    expect(fetching).toHaveBeenCalledWith(spec.url, {
      credentials: 'omit',
      mode: 'cors',
      redirect: 'error',
      headers: { Range: spec.range },
      cache: 'force-cache',
      signal: expect.any(AbortSignal),
    })
  },
)

it.each([
  { 'Content-Type': 'text/html', 'Content-Length': '2' },
  { 'Content-Type': 'application/wasm', 'Content-Length': '3' },
])(
  'rejects invalid cached metadata and validates the fetched body [LIBID-ASSET-019]',
  async (headers) => {
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async () => new Response(new Uint8Array([4, 5]), { headers }),
        put: async () => {},
      }),
    })
    const fetching = vi.fn(
      async () =>
        new Response(new Uint8Array([4]), {
          headers: { 'Content-Type': 'application/wasm' },
        }),
    )
    vi.stubGlobal('fetch', fetching)
    await expect(
      new AssetCache('https://ccdp.example').load({
        url: 'https://ccdp.example/asset.wasm',
        bytes: 2,
        mime: 'application/wasm',
      }).response,
    ).rejects.toThrow('Incomplete')
    expect(fetching).toHaveBeenCalledTimes(1)
  },
)

it.each([false, true])(
  'delivers validated bytes before persistence, keeping joiners until write completion (range=%s) [LIBID-ASSET-019] [LIBID-ASSET-021]',
  async (range) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const stored = new Map<string, Response>()
    const put = vi.fn(async (key: string, response: Response) => {
      await held
      stored.set(key, response)
    })
    vi.stubGlobal('caches', {
      open: async () => ({ match: async (key: string) => stored.get(key)?.clone(), put }),
    })
    const fetcher = vi.fn(
      async () => new Response(new Uint8Array([4, 5]), { status: range ? 206 : 200 }),
    )
    vi.stubGlobal('fetch', fetcher)
    const cache = new AssetCache('https://ccdp.example')
    const spec = {
      url: 'https://ccdp.example/asset',
      bytes: 2,
      ...(range ? { range: 'bytes=0-1' } : {}),
    }
    const first = cache.load(spec)
    let complete = false
    void first.complete.then(() => {
      complete = true
    })
    const a = await first.response
    expect(Array.from(new Uint8Array(await a.arrayBuffer()))).toEqual([4, 5])
    expect(a.status).toBe(range ? 206 : 200)
    expect(complete).toBe(false)
    expect(stored.size).toBe(0)
    const joined = cache.load(spec)
    expect(joined.complete).toBe(first.complete)
    expect(Array.from(new Uint8Array(await (await joined.response).arrayBuffer()))).toEqual([4, 5])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledTimes(1)
    release()
    await first.complete
    expect(complete).toBe(true)
    await cache.load(spec).response
    expect(fetcher).toHaveBeenCalledTimes(1)
  },
)

it('absorbs failed writes, releases the pending entry and retries later [LIBID-ASSET-019]', async () => {
  let reject!: (error: Error) => void
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async () => undefined,
      put: () =>
        new Promise<void>((_, r) => {
          reject = r
        }),
    }),
  })
  const fetcher = vi.fn(async () => new Response(new Uint8Array([4, 5])))
  vi.stubGlobal('fetch', fetcher)
  const cache = new AssetCache('https://ccdp.example')
  const spec = { url: 'https://ccdp.example/asset', bytes: 2 }
  const first = cache.load(spec)
  await first.response
  reject(new Error('quota'))
  await first.complete
  const second = cache.load(spec)
  await second.response
  expect(fetcher).toHaveBeenCalledTimes(2)
  reject(new Error('quota'))
  await second.complete
})

it('delivers validated bytes even if Cache Storage throws synchronously on write', async () => {
  const put = vi.fn(() => {
    throw new Error('storage disabled')
  })
  vi.stubGlobal('caches', { open: async () => ({ match: async () => undefined, put }) })
  vi.stubGlobal('fetch', async () => new Response('data'))
  const load = new AssetCache('https://ccdp.example').load(local)
  expect(await (await load.response).text()).toBe('data')
  await load.complete
  expect(put).toHaveBeenCalledOnce()
})

it('reconciles exact URLs and ranges across the whole release without rewriting retained entries [TEST-DIST-07]', async () => {
  const origin = 'https://ccdp.example'
  const required = [
    { url: `${origin}/ccdp/assets/shared/v1.js` },
    { url: `${origin}/ccdp/assets/shared/v2.js` },
    { url: `${origin}/ccdp/assets/another-platform.wasm` },
    { url: 'https://external.test/crs', range: 'bytes=0-1' },
    { url: 'https://external.test/crs', range: 'bytes=2-3' },
  ]
  const obsolete = [
    { url: `${origin}/ccdp/assets/old.js` },
    { url: 'https://external.test/crs', range: 'bytes=0-3' },
  ]
  const stored = new Map<string, Response>()
  const deleted = vi.fn(async (key: Request) => stored.delete(key.url))
  const open = vi.fn(async (_name: string) => ({
    match: async (key: string) => stored.get(key)?.clone(),
    put: async (key: string, value: Response) => {
      stored.set(key, value)
    },
    keys: async () => [...stored.keys()].map((key) => new Request(key)),
    delete: deleted,
  }))
  vi.stubGlobal('caches', { open })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    body(2, { status: (init.headers as Record<string, string>).Range ? 206 : 200 }),
  )
  const cache = new AssetCache(origin)
  for (const spec of required) await cache.load(spec).complete
  const retained = new Map(stored)
  for (const spec of obsolete) await cache.load(spec).complete
  const unrelated = `${origin}/another-app`
  stored.set(unrelated, new Response('untouched'))
  const other = stored.get(unrelated)
  await cache.reconcile(required)
  expect(stored.size).toBe(required.length + 1)
  for (const [key, response] of retained) expect(stored.get(key)).toBe(response)
  expect(stored.get(unrelated)).toBe(other)
  expect(deleted).toHaveBeenCalledTimes(2)
  await cache.reconcile(required)
  expect(deleted).toHaveBeenCalledTimes(2)
  expect(open.mock.calls.every(([name]) => name === 'libid-ceremony-assets-v1')).toBe(true)
})

it.each(['open', 'keys', 'delete'])(
  'failed reconciliation at %s does not disable asset delivery [TEST-DIST-07]',
  async (failure) => {
    const origin = 'https://ccdp.example'
    const denied = () => {
      throw new Error('storage denied')
    }
    vi.stubGlobal('caches', {
      open: async () => {
        if (failure === 'open') denied()
        return {
          keys: async () => {
            if (failure === 'keys') denied()
            return [new Request(`${origin}/__libid_ceremony_cache__/obsolete`)]
          },
          delete: async () => denied(),
          match: async () => undefined,
          put: async () => {},
        }
      },
    })
    vi.stubGlobal('fetch', async () => body(2))
    const cache = new AssetCache(origin)
    const spec = { url: `${origin}/current`, bytes: 2 }
    await expect(cache.reconcile([spec])).resolves.toBeUndefined()
    const loaded = cache.load(spec)
    expect((await (await loaded.response).arrayBuffer()).byteLength).toBe(2)
    await loaded.complete
  },
)

it('names each load source and settles only network retrievals still running [LIBID-BROWSER-029]', async () => {
  const stored = new Map<string, Response>()
  const persisting = Promise.withResolvers<void>()
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (k: string) => stored.get(k)?.clone(),
      keys: async () => [...stored.keys()].map((k) => new Request(k)),
      // Persistence outlives delivery, keeping a settled load pending.
      put: async (k: string, r: Response) => {
        await persisting.promise
        stored.set(k, r)
      },
    }),
  })
  const network = Promise.withResolvers<Response>()
  const fetching = vi.fn(() => network.promise)
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  const full = { url: 'https://assets.example/wasm', bytes: 1 }
  const first = cache.load(full)
  expect(await first.dispatched).toBe('network')
  // A joiner shares the running retrieval and its source.
  expect(await cache.load(full).dispatched).toBe('network')
  expect(fetching).toHaveBeenCalledOnce()
  const settled = vi.fn()
  // `spec` is neither loading nor stored.
  void cache.remaining([full, spec]).then(settled)
  await new Promise((resolve) => setTimeout(resolve))
  expect(settled).not.toHaveBeenCalled()
  network.resolve(new Response(new Uint8Array([1])))
  await first.response
  await vi.waitFor(() =>
    expect(settled).toHaveBeenCalledExactlyOnceWith({ pending: 1, missing: 1 }),
  )
  // Delivered but still persisting: neither running nor missing, and a joiner reads its bytes.
  expect(await cache.remaining([full])).toEqual({ pending: 0, missing: 0 })
  expect(await cache.load(full).dispatched).toBe('cache')
  expect(fetching).toHaveBeenCalledOnce()
  persisting.resolve()
  await first.complete
  // Stored: a later load is a cache hit, and its lookup is not a retrieval.
  const hit = cache.load(full)
  expect(await cache.remaining([full])).toEqual({ pending: 0, missing: 0 })
  expect(await hit.dispatched).toBe('cache')
  await hit.complete

  // A failed retrieval is settled too, and is missing afterwards.
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }))
  const failed = cache.load(spec)
  await failed.dispatched
  const report = cache.remaining([spec])
  await expect(failed.response).rejects.toThrow('Invalid asset response')
  expect(await report).toEqual({ pending: 1, missing: 1 })
  await failed.complete
  expect(await cache.remaining([spec])).toEqual({ pending: 0, missing: 1 })
})

it('counts every spec missing when Cache Storage is inaccessible [LIBID-BROWSER-029]', async () => {
  vi.stubGlobal('caches', {
    open: async () => {
      throw new DOMException('denied', 'SecurityError')
    },
  })
  expect(await new AssetCache('https://ccdp.example').remaining([spec])).toEqual({
    pending: 0,
    missing: 1,
  })
})

it('names the requests without a stored copy from one listing, and all of them when it fails [LIBID-BROWSER-029]', async () => {
  const stored = new Map<string, Response>()
  const match = vi.fn(async (k: string) => stored.get(k)?.clone())
  const keys = vi.fn(async () => [...stored.keys()].map((k) => new Request(k)))
  vi.stubGlobal('caches', {
    open: async () => ({
      match,
      keys,
      put: async (k: string, r: Response) => {
        stored.set(k, r)
      },
    }),
  })
  vi.stubGlobal('fetch', async () => body(2, { status: 206 }))
  const cache = new AssetCache('https://ccdp.example')
  await cache.load(spec).complete
  match.mockClear()
  // The same file at another range is another entry.
  const specs = [
    { url: 'https://assets.example/plain', bytes: 2 },
    spec,
    { ...spec, range: 'bytes=0-3', bytes: 4 },
  ]
  expect(await cache.unstored(specs)).toEqual([specs[0], specs[2]])
  expect(keys).toHaveBeenCalledOnce()
  expect(match).not.toHaveBeenCalled()
  keys.mockRejectedValueOnce(new DOMException('denied', 'SecurityError'))
  expect(await cache.unstored(specs)).toEqual(specs)
})

it('streams ranged cached bodies as 206 without eagerly consuming them', async () => {
  const hit = new Response(new Uint8Array([4, 5]), {
    headers: {
      'Content-Length': '2',
      'Content-Range': 'bytes 0-1/100',
    },
  })
  vi.stubGlobal('caches', { open: async () => ({ match: async () => hit }) })
  const fetching = vi.fn()
  vi.stubGlobal('fetch', fetching)
  const loaded = new AssetCache('https://ccdp.example').load(spec)
  const result = await loaded.response
  expect(result.body).toBe(hit.body)
  expect(await loaded.dispatched).toBe('cache')
  expect(hit.bodyUsed).toBe(false)
  expect(fetching).not.toHaveBeenCalled()
  expect(result.status).toBe(206)
  expect(result.headers.get('content-range')).toBe('bytes 0-1/100')
  expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  await loaded.complete
})

it('propagates a lone reader cancelling to the cached stream', async () => {
  const cancel = vi.fn()
  const hit = new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '2' } })
  vi.stubGlobal('caches', { open: async () => ({ match: async () => hit }) })
  const result = await new AssetCache('https://ccdp.example').load(spec).response
  const cancelled = result.body!.cancel('stopped')
  expect(cancel).toHaveBeenCalledExactlyOnceWith('stopped')
  await cancelled
})

it('clones only for additional readers of a cache hit and retires the shared lookup', async () => {
  const match = vi.fn(
    async () =>
      new Response(new Uint8Array([4, 5]), {
        headers: { 'Content-Length': '2' },
      }),
  )
  vi.stubGlobal('caches', { open: async () => ({ match }) })
  const clone = vi.spyOn(Response.prototype, 'clone')
  const cache = new AssetCache('https://ccdp.example')
  const job = cache.prefetch(spec)
  const first = cache.load(spec)
  const second = cache.load(spec)
  expect(await job.dispatched).toBe('cache')
  expect(second.complete).toBe(first.complete)
  const [a, b] = await Promise.all([first.response, second.response])
  expect(match).toHaveBeenCalledOnce()
  expect(clone).toHaveBeenCalledOnce()
  expect(new Uint8Array(await b.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  expect(new Uint8Array(await a.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  const next = await cache.load(spec).response
  expect(match).toHaveBeenCalledTimes(2)
  expect(new Uint8Array(await next.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
  expect(clone).toHaveBeenCalledOnce()
})

it('warm prefetch validates ranged cached metadata without consuming or locking the body', async () => {
  const hit = new Response(new Uint8Array([4, 5]), {
    headers: {
      'Content-Length': '2',
      'Content-Range': 'bytes 0-1/100',
    },
  })
  vi.stubGlobal('caches', { open: async () => ({ match: async () => hit }) })
  const fetching = vi.fn()
  vi.stubGlobal('fetch', fetching)
  const job = new AssetCache('https://ccdp.example').prefetch(spec)
  expect(await job.dispatched).toBe('cache')
  await job.complete
  expect(hit.bodyUsed).toBe(false)
  expect(hit.body?.locked).toBe(false)
  expect(fetching).not.toHaveBeenCalled()
})

it.each([
  ['wrong status', { status: 206, headers: { 'Content-Length': '2' } }],
  ['missing Content-Length', { headers: {} }],
  ['wrong Content-Length', { headers: { 'Content-Length': '1' } }],
  ['Content-Encoding present', { headers: { 'Content-Length': '2', 'Content-Encoding': 'gzip' } }],
  [
    'mismatched Content-Range',
    { headers: { 'Content-Length': '2', 'Content-Range': 'bytes 2-3/100' } },
  ],
])('evicts and refetches cached ranged entries with %s on prefetch and load', async (_, init) => {
  for (const mode of ['prefetch', 'load'] as const) {
    const stored = new Map<string, Response>()
    const del = vi.fn(async () => true)
    const put = vi.fn(async (k: string, r: Response) => {
      stored.set(k, r)
    })
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async () => new Response(new Uint8Array([4, 5]), init),
        delete: del,
        put,
      }),
    })
    const fetching = vi.fn(
      async () =>
        new Response(new Uint8Array([6, 7]), {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-1/100' },
        }),
    )
    vi.stubGlobal('fetch', fetching)
    const cache = new AssetCache('https://ccdp.example')
    if (mode === 'prefetch') {
      const job = cache.prefetch(spec)
      expect(await job.dispatched).toBe('network')
      await job.complete
    } else {
      const job = cache.load(spec)
      expect(await job.dispatched).toBe('network')
      const response = await job.response
      expect(response.status).toBe(206)
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([6, 7]))
      await job.complete
    }
    expect(del).toHaveBeenCalledOnce()
    expect(fetching).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledOnce()
    expect(stored.size).toBe(1)
  }
})

it('joins single-flight fetches between prefetch and load and cleans up failed prefetches', async () => {
  const stored = new Map<string, Response>()
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (k: string) => stored.get(k)?.clone(),
      put: async (k: string, r: Response) => {
        stored.set(k, r)
      },
      delete: async (k: string) => stored.delete(k),
    }),
  })
  const network = Promise.withResolvers<Response>()
  const fetching = vi.fn(() => network.promise)
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  const first = cache.prefetch(spec)
  expect(await first.dispatched).toBe('network')
  const second = cache.prefetch(spec)
  const loaded = cache.load(spec)
  expect(await second.dispatched).toBe('network')
  expect(await loaded.dispatched).toBe('network')
  expect(second.complete).toBe(first.complete)
  expect(loaded.complete).toBe(first.complete)
  expect(fetching).toHaveBeenCalledOnce()
  network.resolve(
    new Response(new Uint8Array([8, 9]), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-1/100' },
    }),
  )
  const response = await loaded.response
  expect(response.status).toBe(206)
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([8, 9]))
  await first.complete

  // A failed prefetch settles without unhandled rejection and releases its pending flight.
  const other = { url: 'https://assets.example/missing', range: 'bytes=0-1', bytes: 2 }
  const failing = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', failing)
  const failed = cache.prefetch(other)
  expect(await failed.dispatched).toBe('network')
  await failed.complete
  await expect(cache.load(other).response).rejects.toThrow('Invalid asset response')
  expect(failing).toHaveBeenCalledTimes(2)
})

it('holds a later prefetch miss until its release, joined by loads and counted as running [LIBID-BROWSER-029]', async () => {
  vi.stubGlobal('caches', {
    open: async () => ({ match: async () => undefined, put: async () => {} }),
  })
  const ranged = { status: 206, headers: { 'Content-Range': 'bytes 0-1/100' } }
  const fetching = vi.fn(async () => body(2, ranged))
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  cache.pause([spec])
  const job = cache.prefetch(spec, true)
  // Dispatched at once, so the popup moves on; the fetch waits.
  expect(await job.dispatched).toBe('network')
  const loaded = cache.load(spec)
  const running = cache.remaining([spec])
  await new Promise((r) => setTimeout(r))
  expect(fetching).not.toHaveBeenCalled()
  cache.resume([spec])
  await job.received
  expect(fetching).toHaveBeenCalledOnce()
  expect((await loaded.response).status).toBe(206)
  expect(await running).toEqual({ pending: 1, missing: 0 })
  await job.complete
  // Another profile's prefetch, which does not mark it later, needs a held asset now.
  const other = { ...spec, url: 'https://assets.example/g2' }
  cache.pause([other])
  const held = cache.prefetch(other, true)
  await held.dispatched
  cache.prefetch(other)
  await held.received
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('counts bytes on the original flight even after its cache write settles', async () => {
  vi.stubGlobal('caches', {
    open: async () => ({ match: async () => undefined, put: async () => {} }),
  })
  const body = new TransformStream<Uint8Array, Uint8Array>()
  const writer = body.writable.getWriter()
  vi.stubGlobal('fetch', async () => new Response(body.readable, { status: 200 }))
  const cache = new AssetCache('https://ccdp.example')
  const streamed = { url: 'https://ccdp.example/streamed', bytes: 4 }
  const job = cache.prefetch(streamed)
  await job.dispatched
  expect(job.progress()).toBe(0)
  await writer.write(new Uint8Array([1, 2, 3]))
  await vi.waitFor(() => expect(job.progress()).toBe(3))
  await writer.write(new Uint8Array([4]))
  await writer.close()
  await job.complete
  expect(job.progress()).toBe(4)
})

it('awaits in-flight cache lookups before classifying remaining loads and checks idle specs via keys [LIBID-BROWSER-029]', async () => {
  const origin = 'https://ccdp.example'
  const cachedSpec = { url: 'https://assets.example/cached', bytes: 1 }
  const missedSpec = { url: 'https://assets.example/missed', bytes: 1 }
  const idleStored = { url: 'https://assets.example/idle-stored', bytes: 1 }
  const idleMissing = { url: 'https://assets.example/idle-missing', bytes: 1 }
  const stored = new Map<string, Response>()
  const lookupGate = Promise.withResolvers<void>()
  let gateActive = false
  const match = vi.fn(async (k: string) => {
    if (gateActive) await lookupGate.promise
    return stored.get(k)?.clone()
  })
  const keys = vi.fn(async () => [...stored.keys()].map((k) => new Request(k)))
  vi.stubGlobal('caches', {
    open: async () => ({
      match,
      keys,
      put: async (k: string, r: Response) => {
        stored.set(k, r)
      },
    }),
  })
  const network = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([1]))),
  )
  const cache = new AssetCache(origin)
  await cache.load(cachedSpec).complete
  await cache.load(idleStored).complete
  match.mockClear()
  keys.mockClear()

  // Hold cache lookups open so both loads are in the 'lookup' stage when remaining() starts.
  gateActive = true
  vi.stubGlobal(
    'fetch',
    vi.fn(() => network.promise),
  )
  const hitLoad = cache.load(cachedSpec)
  const missLoad = cache.load(missedSpec)
  const settled = vi.fn()
  const report = cache.remaining([cachedSpec, missedSpec, idleStored, idleMissing]).then((r) => {
    settled(r)
    return r
  })
  await vi.waitFor(() => expect(keys).toHaveBeenCalledOnce())
  // Idle specs were checked through a single keys() call, never cache.match().
  expect(match).toHaveBeenCalledTimes(2)
  expect(settled).not.toHaveBeenCalled()

  lookupGate.resolve()
  expect(await hitLoad.dispatched).toBe('cache')
  expect(await missLoad.dispatched).toBe('network')
  await new Promise((resolve) => setTimeout(resolve))
  // The missed lookup became a running retrieval, so remaining() still waits for it.
  expect(settled).not.toHaveBeenCalled()

  network.resolve(new Response(new Uint8Array([2])))
  expect(await report).toEqual({ pending: 1, missing: 1 })
  await Promise.all([hitLoad.complete, missLoad.complete])
})

it('coalesces concurrent caches.open calls without retaining a handle across cache deletion', async () => {
  let stored = new Map<string, Response>()
  let failOpen = false
  const open = vi.fn(async () => {
    if (failOpen) throw new Error('storage unavailable')
    const backing = stored
    return {
      match: async (k: string) => backing.get(k)?.clone(),
      keys: async () => [...backing.keys()].map((k) => new Request(k)),
      put: async (k: string, r: Response) => {
        backing.set(k, r)
      },
      delete: async (k: string) => backing.delete(k),
    }
  })
  vi.stubGlobal('caches', { open })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([1, 2]))),
  )

  const a = { url: 'https://assets.example/a', bytes: 2 }
  const b = { url: 'https://assets.example/b', bytes: 2 }
  const cache = new AssetCache('https://ccdp.example')
  // Concurrent prefetches share one in-flight caches.open() call.
  await Promise.all([cache.prefetch(a).complete, cache.prefetch(b).complete])
  expect(open).toHaveBeenCalledTimes(1)
  expect(stored.size).toBe(2)

  // External cache deletion replaces the backing store; the next load opens the fresh handle.
  stored = new Map<string, Response>()
  await cache.load(a).complete
  expect(open).toHaveBeenCalledTimes(2)
  expect(stored.size).toBe(1)

  // A failed open clears the in-flight slot so a later call recovers once storage is available.
  failOpen = true
  await cache.load(b).complete
  expect(open).toHaveBeenCalledTimes(3)
  failOpen = false
  await cache.load(b).complete
  expect(open).toHaveBeenCalledTimes(4)
  expect(stored.size).toBe(2)
})

/** Cache Storage double keeping what it stores. */
function memoryCaches() {
  const stored = new Map<string, Response>()
  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (k: string) => stored.get(k)?.clone(),
      put: async (k: string, r: Response) => {
        stored.set(k, r)
      },
      delete: async (k: string) => stored.delete(k),
    }),
  })
  return stored
}

interface Answer {
  status?: number
  headers?: HeadersInit
  chunks: number[][]
  /** The body stays open after its chunks, as a retrieval still running. */
  open?: true
  /** The network drops the body after its chunks. */
  drop?: true
}

/** A network whose nth call streams the nth answer; an abort of the call's signal errors it. */
function streaming(...answers: Answer[]) {
  const fetching = vi.fn(async (_url: string, init: RequestInit) => {
    const answer = answers[fetching.mock.calls.length - 1]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of answer.chunks) controller.enqueue(new Uint8Array(chunk))
        if (answer.drop) return
        if (!answer.open) controller.close()
        else init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason))
      },
      // A dropped body errors once its chunks are read: an error discards queued chunks.
      pull(controller) {
        if (answer.drop) controller.error(new TypeError('Load failed'))
      },
    })
    return new Response(body, { status: answer.status ?? 200, headers: answer.headers })
  })
  vi.stubGlobal('fetch', fetching)
  return fetching
}

const local = { url: 'https://ccdp.example/ccdp/assets/proof.wasm', bytes: 4 }

/** A CRS file of the bytes 1 to 4 under its hash; this origin answers it unencoded, with ranges. */
const crs = {
  url: 'https://ccdp.example/ccdp/assets/crs/9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a/g2.dat',
  bytes: 4,
}

/** What the origin answers a CRS file with. */
const ranges = { 'Accept-Ranges': 'bytes' }

/**
 * Hold `performance.now()` at 0, where retrievals start; the returned setter moves it, so a pause
 * at 10 s sees a link slow enough to pause.
 */
function slowClock() {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  return (at: number) => now.mockReturnValue(at)
}

/** Breaks: hand out a stored copy without comparing it; or keep one that does not match. */
it('checks a stored file against its pin on each read, drops one that differs and loads it anew [LIBID-ASSET-019]', async () => {
  const stored = memoryCaches()
  const fetching = streaming({ chunks: [[1, 2, 3, 4]] }, { chunks: [[1, 2, 3, 4]] })
  const code = {
    url: '/code.wasm',
    bytes: 4,
    sha256: '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a',
  }
  const cache = new AssetCache('https://ccdp.example')
  const read = async () => {
    const load = cache.load(code)
    const bytes = [...(await (await load.response).bytes())]
    await load.complete
    return bytes
  }
  expect(await read()).toEqual([1, 2, 3, 4])
  expect(await read()).toEqual([1, 2, 3, 4])
  expect(fetching).toHaveBeenCalledTimes(1)
  const [key] = stored.keys()
  stored.set(key, body(4, { headers: { 'Content-Length': '4' } }))
  expect(await read()).toEqual([1, 2, 3, 4])
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(await read()).toEqual([1, 2, 3, 4])
  expect(fetching).toHaveBeenCalledTimes(2)
})

/** Breaks: sum each stored copy as soon as it is asked for; or let one that cannot be read end the turns. */
it('holds one stored file at a time to compare it, and goes on after one that cannot be read [LIBID-ASSET-019]', async () => {
  const stored = memoryCaches()
  const sha256 = '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a'
  const files = ['/a.wasm', '/b.wasm', '/c.wasm'].map((url) => ({ url, bytes: 4, sha256 }))
  const fetching = streaming(...Array(4).fill({ chunks: [[1, 2, 3, 4]] }))
  const read = async (spec: (typeof files)[number]) => {
    const load = new AssetCache('https://ccdp.example').load(spec)
    const bytes = [...(await (await load.response).bytes())]
    await load.complete
    return bytes
  }
  for (const file of files) await read(file)
  const [broken] = stored.keys()
  stored.set(
    broken,
    new Response(new ReadableStream({ pull: (c) => c.error(new TypeError('Load failed')) }), {
      headers: { 'Content-Length': '4' },
    }),
  )
  let held = 0
  let most = 0
  const whole = Response.prototype.arrayBuffer
  vi.spyOn(Response.prototype, 'arrayBuffer').mockImplementation(async function (this: Response) {
    most = Math.max(most, ++held)
    try {
      return await whole.call(this)
    } finally {
      held--
    }
  })
  expect(await Promise.all(files.map(read))).toEqual(files.map(() => [1, 2, 3, 4]))
  expect(most).toBe(1)
  expect(fetching).toHaveBeenCalledTimes(4)
})

/** The init of `fetching`'s nth call. */
const initOf = (fetching: ReturnType<typeof streaming>, n: number) =>
  fetching.mock.calls[n][1] as RequestInit

it('pauses a running retrieval and continues it with the bytes it lacks [LIBID-BROWSER-029]', async () => {
  const clock = slowClock()
  const stored = memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const load = cache.prefetch(crs)
  await vi.waitFor(() => expect(load.progress()).toBe(2))
  clock(10_000)
  expect(cache.pause([crs])).toBe(true)
  expect(initOf(fetching, 0).signal!.aborted).toBe(true)
  await new Promise((resolve) => setTimeout(resolve))
  expect(fetching).toHaveBeenCalledOnce()
  cache.resume([crs])
  await load.received
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  await load.complete
  const [copy] = stored.values()
  expect(new Uint8Array(await copy.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(copy.headers.get('content-range')).toBeNull()
  expect(copy.headers.get('content-length')).toBe('4')
})

it.each([
  { status: 200, chunks: [[1, 2, 3, 4]] },
  { status: 206, headers: { 'Content-Range': 'bytes 1-3/4' }, chunks: [[2, 3, 4]] },
])(
  'refetches whole when a resumed retrieval is answered with $status but not the remainder [LIBID-BROWSER-029]',
  async (refused) => {
    const clock = slowClock()
    memoryCaches()
    const fetching = streaming({ headers: ranges, chunks: [[1, 2]], open: true }, refused, {
      chunks: [[1, 2, 3, 4]],
    })
    const cache = new AssetCache('https://ccdp.example')
    const load = cache.prefetch(crs)
    const response = cache.load(crs).response
    await vi.waitFor(() => expect(load.progress()).toBe(2))
    clock(10_000)
    cache.pause([crs])
    cache.resume([crs])
    expect(new Uint8Array(await (await response).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    )
    expect(fetching).toHaveBeenCalledTimes(3)
    expect(initOf(fetching, 2).headers).toEqual({})
  },
)

it('holds a retrieval that starts after a taken pause until the release [LIBID-BROWSER-029]', async () => {
  memoryCaches()
  const fetching = streaming({ chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  // Nothing is fetching, so the pause is taken; the Worker lost this asset before the Prover.
  cache.pause([local])
  const response = cache.load(local).response
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(fetching).not.toHaveBeenCalled()
  cache.resume([local])
  expect(new Uint8Array(await (await response).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(fetching).toHaveBeenCalledOnce()
})

it('serves a stored copy at once while its request is paused [LIBID-BROWSER-029]', async () => {
  memoryCaches()
  const fetching = streaming({ chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  await cache.prefetch(local).complete
  cache.pause([local])
  const loaded = cache.load(local)
  expect(await loaded.dispatched).toBe('cache')
  expect(new Uint8Array(await (await loaded.response).arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3, 4]),
  )
  expect(fetching).toHaveBeenCalledOnce()
})

it('keeps a paused retrieval paused for a document that loads it, until the release [LIBID-BROWSER-029]', async () => {
  const clock = slowClock()
  memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 1-3/4' }, chunks: [[2, 3, 4]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const load = cache.prefetch(crs)
  await vi.waitFor(() => expect(load.progress()).toBe(1))
  clock(10_000)
  cache.pause([crs])
  let settled = false
  const response = cache.load(crs).response.finally(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve))
  expect(settled).toBe(false)
  expect(fetching).toHaveBeenCalledOnce()
  cache.resume([crs])
  expect(new Uint8Array(await (await response).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=1-3' })
})

it.each([
  { at: PAUSE_WORTH_MS, wire: 4, paused: false },
  { at: PAUSE_WORTH_MS + 1, wire: 4, paused: true },
  { at: PAUSE_WORTH_MS, wire: undefined, paused: true },
])(
  'pauses every flight of the profile or none, by whether the rest takes over a second: at $at ms with wire $wire, $paused [LIBID-BROWSER-029]',
  async ({ at, wire, paused }) => {
    const clock = slowClock()
    memoryCaches()
    const fetching = streaming(
      { headers: ranges, chunks: [[1, 2, 3]], open: true },
      { headers: ranges, chunks: [[1]], open: true },
    )
    const near = { url: 'https://ccdp.example/ccdp/assets/near.wasm', bytes: 4, wire }
    const far = { url: 'https://ccdp.example/ccdp/assets/far.wasm', bytes: 4, wire }
    const cache = new AssetCache('https://ccdp.example')
    const nearJob = cache.prefetch(near)
    const farJob = cache.prefetch(far)
    await vi.waitFor(() => expect(nearJob.progress() + farJob.progress()).toBe(4))
    // 4 bytes read in `at` ms leave 4 bytes for another `at` ms; alone, `far` would take 3 `at`.
    clock(at)
    expect(cache.pause([near, far])).toBe(paused)
    expect(initOf(fetching, 0).signal!.aborted).toBe(paused)
    expect(initOf(fetching, 1).signal!.aborted).toBe(paused)
  },
)

it('weighs the rest by its bytes on the wire, not decoded [LIBID-BROWSER-029]', async () => {
  const clock = slowClock()
  memoryCaches()
  const fetching = streaming(
    { chunks: [new Array(88).fill(1)], open: true },
    { headers: ranges, chunks: [[1]], open: true },
  )
  // Brotli shrinks the engine 9 times; the raw copy arrives as it is.
  const engine = { url: 'https://ccdp.example/ccdp/assets/engine.wasm', bytes: 90, wire: 10 }
  const raw = { url: 'https://ccdp.example/ccdp/assets/raw.dat', bytes: 20, wire: 20 }
  const cache = new AssetCache('https://ccdp.example')
  const engineJob = cache.prefetch(engine)
  const rawJob = cache.prefetch(raw)
  await vi.waitFor(() => expect(engineJob.progress() + rawJob.progress()).toBe(89))
  // Decoded, 21 bytes after 89 in a second would take 0.24 s; on the wire 19.2 after 10.8, 1.8 s.
  clock(PAUSE_WORTH_MS)
  cache.pause([engine, raw])
  expect(initOf(fetching, 0).signal!.aborted).toBe(true)
  expect(initOf(fetching, 1).signal!.aborted).toBe(true)
})

it("counts a settled flight's bytes toward the rate [LIBID-BROWSER-029]", async () => {
  const clock = slowClock()
  memoryCaches()
  const fetching = streaming(
    { chunks: [[1, 2, 3, 4]] },
    { headers: ranges, chunks: [[1]], open: true },
  )
  const done = { url: 'https://ccdp.example/ccdp/assets/done.wasm', bytes: 4, wire: 4 }
  const rest = { url: 'https://ccdp.example/ccdp/assets/rest.wasm', bytes: 4, wire: 4 }
  const cache = new AssetCache('https://ccdp.example')
  await cache.prefetch(done).complete
  const load = cache.prefetch(rest)
  await vi.waitFor(() => expect(load.progress()).toBe(1))
  // 5 bytes in 1.5 s leave 3 for 0.9 s; the running flight's 1 byte alone would give 4.5 s.
  clock(1500)
  cache.pause([done, rest])
  expect(initOf(fetching, 1).signal!.aborted).toBe(false)
})

it('restarts a paused cross-origin range from its start [LIBID-BROWSER-029]', async () => {
  const clock = slowClock()
  memoryCaches()
  const fetching = streaming(
    { status: 206, chunks: [[4]], open: true },
    { status: 206, chunks: [[4, 5]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const load = cache.prefetch(spec)
  await vi.waitFor(() => expect(load.progress()).toBe(1))
  clock(10_000)
  cache.pause([spec])
  cache.resume([spec])
  await load.received
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=0-1' })
  expect(load.progress()).toBe(2)
})

it('restarts a paused local asset with a plain request, as Cloudflare answers it whole [LIBID-BROWSER-029]', async () => {
  const clock = slowClock()
  memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], open: true },
    { chunks: [[1, 2, 3, 4]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const load = cache.prefetch(local)
  await vi.waitFor(() => expect(load.progress()).toBe(2))
  clock(10_000)
  cache.pause([local])
  cache.resume([local])
  await load.received
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(initOf(fetching, 1).headers).toEqual({})
  expect(load.progress()).toBe(4)
})

it('retries a dropped CRS retrieval from the bytes it holds', async () => {
  vi.useFakeTimers()
  const stored = memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], drop: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  const load = new AssetCache('https://ccdp.example').prefetch(crs)
  await vi.advanceTimersByTimeAsync(1000)
  await load.complete
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  const [copy] = stored.values()
  expect(new Uint8Array(await copy.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
})

it('fetches a CRS file whole once when its resumed bytes do not match its hash [LIBID-ASSET-021]', async () => {
  vi.useFakeTimers()
  const stored = memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], drop: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[9, 9]] },
    { chunks: [[1, 2, 3, 4]] },
  )
  const load = new AssetCache('https://ccdp.example').prefetch(crs)
  await vi.advanceTimersByTimeAsync(1000)
  await load.complete
  expect(fetching).toHaveBeenCalledTimes(3)
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  expect(initOf(fetching, 2).headers).toEqual({})
  const [copy] = stored.values()
  expect(new Uint8Array(await copy.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
})

it('holds a retry through a pause and lets a joined reader consume the resumed CRS file', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], drop: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const job = cache.prefetch(crs)
  await vi.advanceTimersByTimeAsync(500)
  expect(job.progress()).toBe(2)
  expect(cache.pause([crs])).toBe(true)
  const joined = cache.load(crs)
  await vi.advanceTimersByTimeAsync(2000)
  expect(fetching).toHaveBeenCalledOnce()
  cache.resume([crs])
  const response = await joined.response
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  await job.complete
})

it('starts a dropped local retrieval over, and fails it after two retries', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming(
    { chunks: [[1, 2]], drop: true },
    { chunks: [[1]], drop: true },
    { chunks: [[1, 2, 3]], drop: true },
  )
  const cache = new AssetCache('https://ccdp.example')
  const failed = expect(cache.load(local).response).rejects.toThrow('Load failed')
  await vi.advanceTimersByTimeAsync(NETWORK_RETRIES * 1500)
  await failed
  expect(fetching).toHaveBeenCalledTimes(1 + NETWORK_RETRIES)
  expect(initOf(fetching, 1).headers).toEqual({})
})

it('does not retry a response the build refuses', async () => {
  memoryCaches()
  const fetching = streaming({ status: 404, chunks: [] })
  await expect(new AssetCache('https://ccdp.example').load(local).response).rejects.toThrow(
    'Invalid asset response',
  )
  expect(fetching).toHaveBeenCalledOnce()
})

it('retires a silent first wave, opens its gate and ignores a late answer [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  const stored = memoryCaches()
  const late = Promise.withResolvers<Response>()
  const fetching = vi
    .fn(async (url: string, _init: RequestInit) =>
      url === spec.url ? body(2, { status: 206 }) : body(4),
    )
    .mockReturnValueOnce(late.promise)
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  const first = cache.prefetch(local)
  cache.pause([spec])
  const later = cache.prefetch(spec, true)
  void first.received.then(() => cache.resume([spec]))
  await first.dispatched
  const remaining = cache.remaining([local])
  await vi.advanceTimersByTimeAsync(29_999)
  expect(fetching).toHaveBeenCalledOnce()
  cache.prefetch(local)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetching.mock.calls[0][1].signal!.aborted).toBe(true)
  expect(await first.received).toBe('stalled')
  expect(await remaining).toEqual({ pending: 1, missing: 1 })
  expect(await later.received).toBe('received')
  const cold = cache.load(local)
  await cold.complete
  late.resolve(new Response(new Uint8Array([1, 2, 3, 4])))
  await vi.advanceTimersByTimeAsync(0)
  expect(first.progress()).toBe(0)
  expect(fetching).toHaveBeenCalledTimes(3)
  expect(stored.size).toBe(2)
  expect(new Uint8Array(await (await cache.load(local).response).arrayBuffer())).toEqual(
    new Uint8Array(4),
  )
})

it('gives joined execution readers one shared retry after a stalled body [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming({ chunks: [[1]], open: true }, { chunks: [[4, 3, 2, 1]] })
  const cache = new AssetCache('https://ccdp.example')
  const first = cache.prefetch(local)
  await vi.advanceTimersByTimeAsync(29_000)
  expect(first.progress()).toBe(1)
  const readers = [cache.load(local), cache.load(local)]
  await vi.advanceTimersByTimeAsync(1000)
  expect(await first.received).toBe('stalled')
  expect(first.progress()).toBe(0)
  expect(initOf(fetching, 0).signal!.aborted).toBe(true)
  expect(fetching).toHaveBeenCalledTimes(2)
  for (const reader of readers) {
    expect(new Uint8Array(await (await reader.response).arrayBuffer())).toEqual(
      new Uint8Array([4, 3, 2, 1]),
    )
    await reader.complete
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('ends a twice-stalled read without another retry', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming({ chunks: [], open: true }, { chunks: [], open: true })
  const journal = new Journal('https://ccdp.example')
  const cache = new AssetCache('https://ccdp.example', [], journal.stall)
  cache.prefetch(local)
  const read = cache.load(local)
  const rejected = expect(read.response).rejects.toThrow('stalled')
  await vi.advanceTimersByTimeAsync(60_000)
  await rejected
  await read.complete
  const marks = await journal.drain()
  expect(marks.map((m) => m.attributes?.retry).sort()).toEqual(['none', 'stalled'])
  expect(new Set(marks.map((m) => m.operationId)).size).toBe(2)
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('asks again for any download silent for 30 seconds, and a later reader joins the new request [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming({ chunks: [[1]], open: true }, { chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  const first = cache.load(local)
  await vi.advanceTimersByTimeAsync(29_999)
  expect(fetching).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(initOf(fetching, 0).signal!.aborted).toBe(true)
  const second = cache.load(local)
  for (const { response } of [first, second])
    expect(new Uint8Array(await (await response).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    )
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('asks again for a silent later download once its pause ends, not counting the pause [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming({ chunks: [], open: true }, { chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  cache.pause([local])
  const later = cache.prefetch(local, true)
  await vi.advanceTimersByTimeAsync(45_000)
  expect(fetching).not.toHaveBeenCalled()
  cache.resume([local])
  await vi.advanceTimersByTimeAsync(29_999)
  expect(fetching).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(await later.received).toBe('stalled')
  expect(await later.retry()).toBe('received')
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('asks again 30 seconds after a pause ends when the browser never ends the paused request [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = vi
    .fn<() => Promise<Response>>()
    .mockReturnValueOnce(new Promise<Response>(() => {}))
    .mockImplementation(async () => new Response(new Uint8Array([1, 2, 3, 4])))
  vi.stubGlobal('fetch', fetching)
  const cache = new AssetCache('https://ccdp.example')
  const later = cache.prefetch(local, true)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(cache.pause([local])).toBe(true)
  await vi.advanceTimersByTimeAsync(45_000)
  cache.resume([local])
  await vi.advanceTimersByTimeAsync(29_999)
  expect(fetching).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(await later.received).toBe('stalled')
  expect(await later.retry()).toBe('received')
})

it('fetches anew for a reader that comes after both requests fell silent [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming(
    { chunks: [], open: true },
    { chunks: [], open: true },
    { chunks: [[1, 2, 3, 4]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  const failed = expect(cache.load(local).response).rejects.toThrow('stalled')
  await vi.advanceTimersByTimeAsync(60_000)
  await failed
  expect((await (await cache.load(local).response).arrayBuffer()).byteLength).toBe(4)
  expect(fetching).toHaveBeenCalledTimes(3)
})

it('continues a silent CRS download from the bytes it holds [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming(
    { headers: ranges, chunks: [[1, 2]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  const read = prefixCache().load(large)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(new Uint8Array(await (await read.response).arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3, 4]),
  )
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
})

it('lets a download wait while another receives bytes, and gives up 30 seconds after the last of them [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const busy = new TransformStream<Uint8Array, Uint8Array>()
  const writer = busy.writable.getWriter()
  const waiting = vi
    .fn(async (_init: RequestInit) => new Response(new Uint8Array(4)))
    .mockReturnValueOnce(new Promise(() => {}))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
    url === local.url ? waiting(init) : new Response(busy.readable),
  )
  const cache = new AssetCache('https://ccdp.example')
  const queued = cache.load(local)
  const ahead = cache.load({ url: 'https://ccdp.example/ahead', bytes: 3 })
  for (let n = 0; n < 3; n++) {
    await vi.advanceTimersByTimeAsync(20_000)
    await writer.write(new Uint8Array([n]))
  }
  await writer.close()
  await ahead.response
  await vi.advanceTimersByTimeAsync(29_999)
  expect(waiting).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(waiting).toHaveBeenCalledTimes(2)
  expect((await (await queued.response).arrayBuffer()).byteLength).toBe(4)
})

it('leaves a slow download alone while bytes keep arriving [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const fetching = vi.fn(async () => new Response(stream.readable))
  vi.stubGlobal('fetch', fetching)
  const read = new AssetCache('https://ccdp.example').load(local)
  for (let n = 0; n < 4; n++) {
    await vi.advanceTimersByTimeAsync(29_000)
    await writer.write(new Uint8Array([n]))
  }
  await writer.close()
  expect(new Uint8Array(await (await read.response).arrayBuffer())).toEqual(
    new Uint8Array([0, 1, 2, 3]),
  )
  expect(fetching).toHaveBeenCalledOnce()
})

it('keeps a first wave making slow progress alive through validation', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  vi.stubGlobal('fetch', async () => new Response(stream.readable))
  const job = new AssetCache('https://ccdp.example').prefetch(local)
  for (let n = 0; n < 4; n++) {
    await vi.advanceTimersByTimeAsync(19_000)
    await writer.write(new Uint8Array([n]))
  }
  await writer.close()
  expect(await job.received).toBe('received')
  expect(job.progress()).toBe(4)
  expect(vi.getTimerCount()).toBe(0)
})

it('counts a failed first-wave response as missing and lets a new flight fetch it', async () => {
  memoryCaches()
  streaming({ status: 503, chunks: [] }, { chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  const job = cache.prefetch(local)
  const remaining = cache.remaining([local])
  expect(await job.received).toBe('failed')
  expect(await remaining).toEqual({ pending: 1, missing: 1 })
  await cache.load(local).complete
  expect(job.progress()).toBe(0)
  const cached = cache.prefetch(local)
  expect(await cached.dispatched).toBe('cache')
  await cached.complete
  expect(cached.progress()).toBe(4)
})

it('restarts a stalled compressed file with a plain request, as Cloudflare answers a ranged one whole and unencoded [LIBID-BROWSER-029]', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming(
    { headers: { ...ranges, 'Content-Encoding': 'br' }, chunks: [[1, 2, 3]], open: true },
    { chunks: [[5, 6, 7, 8]] },
  )
  const cache = new AssetCache('https://ccdp.example')
  cache.prefetch({ ...local, wire: 3 })
  const read = cache.load(local)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(initOf(fetching, 1).headers).toEqual({})
  expect(new Uint8Array(await (await read.response).arrayBuffer())).toEqual(
    new Uint8Array([5, 6, 7, 8]),
  )
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('retries a stalled file during consent, before an execution reader arrives', async () => {
  vi.useFakeTimers()
  memoryCaches()
  const fetching = streaming({ chunks: [[1]], open: true }, { chunks: [[1, 2, 3, 4]] })
  const cache = new AssetCache('https://ccdp.example')
  const job = cache.prefetch(local)
  await vi.advanceTimersByTimeAsync(30_000)
  await job.complete
  expect(fetching).toHaveBeenCalledTimes(2)
  const load = cache.load(local)
  expect(await load.dispatched).toBe('cache')
  const body = await (await load.response).arrayBuffer()
  expect(new Uint8Array(body)).toEqual(new Uint8Array([1, 2, 3, 4]))
  expect(fetching).toHaveBeenCalledTimes(2)
})

/** A G1 file of `bytes` published under `pin`. */
const g1 = (pin: string, bytes: number) => ({
  url: `https://ccdp.example/ccdp/assets/crs/${pin}/g1_compressed.dat`,
  bytes,
})
// SHA-256 pins of [1, 2] and [1, 2, 3, 4], standing in for the two published G1 sizes.
const small = g1('a12871fee210fb8619291eaea194581cbd2531e4b23759d225f6806923f63222', 2)
const large = g1('9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a', 4)
const prefixCache = () => new AssetCache('https://ccdp.example', [small, large])

it('reports G1 bytes once per flight, distinguishing browser cache from Cache Storage', async () => {
  memoryCaches()
  streaming({ chunks: [[1, 2]] })
  const cache = prefixCache()
  const cold = cache.prefetch(small)
  const joined = cache.prefetch(small)
  await cold.complete
  const timing = vi.spyOn(performance, 'getEntriesByName').mockReturnValue([
    {
      startTime: cold.crs!.timing!.start,
      decodedBodySize: 2,
      transferSize: 0,
    } as PerformanceResourceTiming,
  ])
  expect(takeCrs(joined.crs)).toEqual({
    'crs-source': 'full',
    'crs-size': 2,
    'crs-reused-bytes': 0,
    'crs-fetch-bytes': 2,
    'crs-attempts': 1,
    'crs-transfer-bytes': 0,
  })
  expect(takeCrs(cold.crs)).toBeUndefined()
  const warm = cache.prefetch(small)
  await warm.complete
  expect(takeCrs(warm.crs)).toEqual({
    'crs-source': 'exact',
    'crs-size': 2,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 0,
    'crs-attempts': 0,
    'crs-transfer-bytes': 0,
  })
  expect(timing).toHaveBeenCalledExactlyOnceWith(small.url, 'resource')
})

it('reports a failed G1 body without crediting reuse or guessing its transfer size', async () => {
  memoryCaches()
  streaming({ chunks: [[1, 2]] }, { status: 416, chunks: [] }, { status: 503, chunks: [] })
  await prefixCache().prefetch(small).complete
  const job = prefixCache().prefetch(large)
  expect(await job.received).toBe('failed')
  vi.spyOn(performance, 'getEntriesByName').mockImplementation(() => {
    throw new Error('Unavailable')
  })
  expect(takeCrs(job.crs)).toEqual({
    'crs-source': 'failed',
    'crs-size': 4,
    'crs-reused-bytes': 0,
    'crs-fetch-bytes': 0,
    'crs-attempts': 2,
  })
})

it('reports a G1 file by its retry after a silent download, counting the bytes of both', async () => {
  vi.useFakeTimers()
  memoryCaches()
  streaming(
    { headers: ranges, chunks: [[1, 2]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  const job = prefixCache().prefetch(large)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await job.received).toBe('stalled')
  expect(await job.retry()).toBe('received')
  expect(takeCrs(job.crs)).toEqual({
    'crs-source': 'full',
    'crs-size': 4,
    'crs-reused-bytes': 0,
    'crs-fetch-bytes': 4,
    'crs-attempts': 2,
  })
})

it('counts as reused only stored G1 bytes when a suffix falls silent and is asked for again', async () => {
  memoryCaches()
  streaming({ chunks: [[1, 2]] })
  await prefixCache().prefetch(small).complete
  vi.useFakeTimers()
  streaming(
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 3-3/4' }, chunks: [[4]] },
  )
  const job = prefixCache().prefetch(large)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await job.received).toBe('stalled')
  expect(await job.retry()).toBe('received')
  expect(takeCrs(job.crs)).toEqual({
    'crs-source': 'suffix',
    'crs-size': 4,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 2,
    'crs-attempts': 2,
  })
})

it('extends a persisted G1 prefix once for prefetch and joined readers [LIBID-ASSET-021]', async () => {
  const stored = memoryCaches()
  const fetching = streaming(
    { chunks: [[1], [2]] },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3, 4]] },
  )
  await prefixCache().prefetch(small).complete
  const cache = prefixCache()
  const prefetch = cache.prefetch(large)
  const load = cache.load(large)
  expect(await prefetch.dispatched).toBe('network')
  await load.complete
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(initOf(fetching, 0).headers).toEqual({})
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  expect(stored.size).toBe(2)
  expect(takeCrs(prefetch.crs)).toEqual({
    'crs-source': 'suffix',
    'crs-size': 4,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 2,
    'crs-attempts': 1,
  })
  for (const response of [await load.response, await prefixCache().load(large).response]) {
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('4')
    expect(response.headers.has('content-range')).toBe(false)
    expect([...(await response.bytes())]).toEqual([1, 2, 3, 4])
  }
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('serves the smaller prefix from a larger G1 even while paused [LIBID-ASSET-021]', async () => {
  const stored = memoryCaches()
  const fetching = streaming({ chunks: [[1, 2, 3, 4]] })
  await prefixCache().prefetch(large).complete
  const cache = prefixCache()
  cache.pause([small])
  const prefetch = cache.prefetch(small, true)
  expect(await prefetch.dispatched).toBe('cache')
  await prefetch.complete
  expect(takeCrs(prefetch.crs)).toEqual({
    'crs-source': 'prefix',
    'crs-size': 2,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 0,
    'crs-attempts': 0,
    'crs-transfer-bytes': 0,
  })
  const hit = await prefixCache().load(small).response
  expect(hit.status).toBe(200)
  expect(hit.headers.get('content-length')).toBe('2')
  expect([...(await hit.bytes())]).toEqual([1, 2])
  expect(stored.size).toBe(2)
  expect(fetching).toHaveBeenCalledOnce()
  expect(initOf(fetching, 0).headers).toEqual({})
})

it.each([
  { status: 416, chunks: [] },
  { status: 206, headers: { 'Content-Range': 'bytes 1-2/4' }, chunks: [[3, 4]] },
  { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3]] },
  { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[8, 9]] },
])('falls back to the whole G1 file for an unusable remainder %j', async (answer) => {
  memoryCaches()
  const fetching = streaming({ chunks: [[1, 2]] }, answer, { chunks: [[1, 2, 3, 4]] })
  await prefixCache().prefetch(small).complete
  const cache = prefixCache()
  const job = cache.prefetch(large)
  const result = await cache.load(large).response
  expect([...(await result.bytes())]).toEqual([1, 2, 3, 4])
  expect(initOf(fetching, 1).headers).toEqual({ Range: 'bytes=2-3' })
  expect(initOf(fetching, 2).headers).toEqual({})
  const discarded =
    answer.headers?.['Content-Range'] === 'bytes 2-3/4' ? answer.chunks.flat().length : 0
  expect(takeCrs(job.crs)).toMatchObject({
    'crs-source': 'fallback',
    'crs-reused-bytes': 0,
    'crs-fetch-bytes': 4 + discarded,
    'crs-attempts': 2,
  })
})

it('accepts a complete G1 file when the server ignores the suffix range', async () => {
  memoryCaches()
  const fetching = streaming({ chunks: [[1, 2]] }, { chunks: [[1, 2, 3, 4]] })
  await prefixCache().prefetch(small).complete
  const cache = prefixCache()
  const job = cache.prefetch(large)
  const result = await cache.load(large).response
  expect([...(await result.bytes())]).toEqual([1, 2, 3, 4])
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(takeCrs(job.crs)).toMatchObject({
    'crs-source': 'fallback',
    'crs-reused-bytes': 0,
    'crs-fetch-bytes': 4,
    'crs-attempts': 1,
  })
})

it('rejects a stale larger G1 prefix', async () => {
  memoryCaches()
  const fetching = streaming({ chunks: [[9, 9, 3, 4]] }, { chunks: [[1, 2]] })
  await prefixCache().prefetch(large).complete
  const cache = prefixCache()
  const job = cache.prefetch(small)
  const load = cache.load(small)
  expect(await load.dispatched).toBe('network')
  expect([...(await (await load.response).bytes())]).toEqual([1, 2])
  expect(takeCrs(job.crs)?.['crs-source']).toBe('fallback')
  expect(fetching).toHaveBeenCalledTimes(2)
})

it('seeds only another G1 size from a stored G1', async () => {
  memoryCaches()
  const fetching = streaming({ chunks: [[1, 2, 3, 4]] }, { chunks: [[1, 2]] })
  await prefixCache().prefetch(large).complete
  // Another CRS file, even one whose pin the stored prefix would match, is fetched whole.
  const g2 = { ...small, url: small.url.replace('g1_compressed', 'g2') }
  const cache = new AssetCache('https://ccdp.example', [small, large, g2])
  const job = cache.prefetch(g2)
  expect(job.crs).toBeUndefined()
  expect(await job.dispatched).toBe('network')
  await job.complete
  expect(fetching).toHaveBeenCalledTimes(2)
  expect(initOf(fetching, 1).headers).toEqual({})
})

it('resumes a paused G1 suffix after both cached and downloaded bytes', async () => {
  memoryCaches()
  const fetching = streaming(
    { chunks: [[1, 2]] },
    { status: 206, headers: { 'Content-Range': 'bytes 2-3/4' }, chunks: [[3]], open: true },
    { status: 206, headers: { 'Content-Range': 'bytes 3-3/4' }, chunks: [[4]] },
  )
  await prefixCache().prefetch(small).complete
  const cache = prefixCache()
  const load = cache.load(large)
  const job = cache.prefetch(large)
  await vi.waitFor(() => expect(job.progress()).toBe(3))
  expect(cache.pause([large])).toBe(true)
  cache.resume([large])
  expect([...(await (await load.response).bytes())]).toEqual([1, 2, 3, 4])
  expect(initOf(fetching, 2).headers).toEqual({ Range: 'bytes=3-3' })
  vi.spyOn(performance, 'getEntriesByName').mockReturnValue(
    [0, 1].map(
      () =>
        ({
          startTime: job.crs!.timing!.start,
          decodedBodySize: 1,
          transferSize: 301,
        }) as PerformanceResourceTiming,
    ),
  )
  expect(takeCrs(job.crs)).toEqual({
    'crs-source': 'suffix',
    'crs-size': 4,
    'crs-reused-bytes': 2,
    'crs-fetch-bytes': 2,
    'crs-attempts': 2,
    'crs-transfer-bytes': 602,
  })
})
