import type { PopupConnection } from '@libid/popup'
import { expect, it, vi } from 'vitest'
import { VERSIONS_PATH } from '../../assets/keys.js'
import { createCCDPClient } from './client.js'
import { warm } from './warm.js'

vi.mock('./warm.js', async (original) => {
  const actual = await original<typeof import('./warm.js')>()
  return { ...actual, warm: vi.fn(actual.warm) }
})

const wireConfig = {
  ccdpOrigin: 'https://ccdp.test',
  platforms: { google: { clientId: 'client' } },
}

it('creates a client from the Bridge record, then the Distribution list, refusing other options before fetching; either failing fails creation [LIBID-MOD-011] [LIBID-MOD-017]', async () => {
  const unfetched = vi.fn()
  vi.stubGlobal('fetch', unfetched)
  await expect(
    // @ts-expect-error Unknown options are rejected at runtime too.
    createCCDPClient({ oauthBridge: 'https://bridge.test', ccdpOrigin: 'https://ccdp.test' }),
  ).rejects.toThrow('Invalid client options')
  expect(unfetched).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  const init = { mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error' }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const create = (record: () => Response, list: () => Response) => {
    const fetch = vi.fn(async (url: string) =>
      url === `https://bridge.test/api/v1/ceremony/config`
        ? record()
        : url === `https://ccdp.test${VERSIONS_PATH}`
          ? list()
          : new Response('Not found', { status: 404 }),
    )
    vi.stubGlobal('fetch', fetch)
    return {
      fetch,
      client: createCCDPClient({ oauthBridge: 'https://bridge.test' }).finally(() =>
        vi.unstubAllGlobals(),
      ),
    }
  }
  // The Bridge alone configures github; the Distribution alone lists x and future.
  const { platforms } = wireConfig
  const github = { clientId: 'client', clientCredential: 'credential' }
  const created = create(
    () => json({ ...wireConfig, platforms: { ...platforms, github } }),
    () => json({ ccdpVersions: [1], platforms: { google: [1], x: [1], future: [1] } }),
  )
  const client = await created.client
  expect(created.fetch.mock.calls).toEqual([
    [`https://bridge.test/api/v1/ceremony/config`, init],
    [`https://ccdp.test${VERSIONS_PATH}`, init],
  ])
  expect(client.enabledPlatforms).toEqual(['google'])
  expect(client.enabledVersions('google')).toEqual([1])
  // A ceremony cannot select a platform left out, whichever of the two records left it out.
  const conn = { connectionId: crypto.randomUUID() } as PopupConnection<never>
  for (const platform of ['x', 'github', 'future'])
    expect(() =>
      client.new(conn, platform as 'x', 'testnet' as never, new Uint8Array(32), new Uint8Array()),
    ).toThrow('Invalid ceremony selection')
  for (const [record, list, listRead] of [
    [() => json('Unavailable', 503), () => json({ google: [1] }), false],
    [() => json(wireConfig), () => new Response('Not found', { status: 404 }), true],
    [
      () => json(wireConfig),
      () => json({ ccdpVersions: [1], platforms: { google: [1, 1] } }),
      true,
    ],
    [() => json(wireConfig), () => json([1]), true],
    [() => json(wireConfig), () => json({ ccdpVersions: [2], platforms: { google: [1] } }), true],
    [() => json(wireConfig), () => new Response('{', { status: 200 }), true],
  ] as const) {
    const failed = create(record, list)
    await expect(failed.client).rejects.toThrow()
    expect(failed.fetch).toHaveBeenCalledTimes(listRead ? 2 : 1)
  }
})

it('forwards an optional AbortSignal to both discovery fetches and stops on abort', async () => {
  const unfetched = vi.fn()
  vi.stubGlobal('fetch', unfetched)
  try {
    await expect(
      // @ts-expect-error Non-AbortSignal values are rejected at runtime too.
      createCCDPClient({ oauthBridge: 'https://bridge.test', signal: {} }),
    ).rejects.toThrow('Invalid client options')
    expect(unfetched).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }

  const controller = new AbortController()
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted()
    return url === `https://bridge.test/api/v1/ceremony/config`
      ? Response.json(wireConfig)
      : Response.json({ ccdpVersions: [1], platforms: { google: [1] } })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    const client = await createCCDPClient({
      oauthBridge: 'https://bridge.test',
      signal: controller.signal,
    })
    expect(client.enabledPlatforms).toEqual(['google'])
    const init = {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    }
    expect(fetch.mock.calls).toEqual([
      ['https://bridge.test/api/v1/ceremony/config', init],
      [`https://ccdp.test${VERSIONS_PATH}`, init],
    ])

    await createCCDPClient({ oauthBridge: 'https://bridge.test', signal: undefined })
    expect(fetch.mock.calls[2][1]).not.toHaveProperty('signal')

    const preAborted = new AbortController()
    preAborted.abort(new Error('Already timed out'))
    await expect(
      createCCDPClient({ oauthBridge: 'https://bridge.test', signal: preAborted.signal }),
    ).rejects.toThrow('Already timed out')
    expect(fetch).toHaveBeenCalledTimes(5)
  } finally {
    vi.unstubAllGlobals()
  }

  // Aborting while Bridge config settles rejects the Distribution version fetch immediately.
  const midAbort = new AbortController()
  const midFetch = vi.fn(async (_url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted()
    midAbort.abort(new Error('Setup timed out'))
    return Response.json(wireConfig)
  })
  vi.stubGlobal('fetch', midFetch)
  try {
    await expect(
      createCCDPClient({ oauthBridge: 'https://bridge.test', signal: midAbort.signal }),
    ).rejects.toThrow('Setup timed out')
    expect(midFetch).toHaveBeenCalledTimes(2)
    expect(midFetch.mock.calls[1][1]?.signal).toBe(midAbort.signal)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('frames the CCDP page only once the Bridge record and a usable version list are read [LIBID-MOD-022]', async () => {
  const list = { ccdpVersions: [1], platforms: { google: [1] } }
  const serve = (record: unknown, versions: unknown, status = 200) => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return url.endsWith(VERSIONS_PATH)
        ? Response.json(versions, { status })
        : Response.json(record)
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
  }
  try {
    vi.mocked(warm).mockClear()
    const fetch = serve(wireConfig, list)
    await createCCDPClient({ oauthBridge: 'https://bridge.test' })
    expect(vi.mocked(warm).mock.calls).toEqual([['https://ccdp.test']])
    expect(vi.mocked(warm).mock.invocationCallOrder[0]).toBeGreaterThan(
      fetch.mock.invocationCallOrder[1],
    )
    vi.mocked(warm).mockClear()
    // No platform both sides enable: no ceremony can run, so no frame.
    serve(wireConfig, { ccdpVersions: [1], platforms: { x: [1] } })
    await createCCDPClient({ oauthBridge: 'https://bridge.test' })
    expect(warm).not.toHaveBeenCalled()
    // @ts-expect-error Unknown options are rejected before anything else.
    await expect(createCCDPClient({ oauthBridge: 'https://bridge.test', x: 1 })).rejects.toThrow()
    for (const [record, versions, status] of [
      ['Unavailable', list, 200],
      [wireConfig, list, 503],
      [wireConfig, { ...list, ccdpVersions: [2] }, 200],
      [wireConfig, { ...list, platforms: { google: [1, 1] } }, 200],
    ] as const) {
      serve(record, versions, status)
      await expect(createCCDPClient({ oauthBridge: 'https://bridge.test' })).rejects.toThrow()
    }
    // Aborted while the list is read.
    const controller = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith(VERSIONS_PATH)) controller.abort(new Error('Setup timed out'))
        init?.signal?.throwIfAborted()
        return Response.json(wireConfig)
      }),
    )
    await expect(
      createCCDPClient({ oauthBridge: 'https://bridge.test', signal: controller.signal }),
    ).rejects.toThrow('Setup timed out')
    expect(warm).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
