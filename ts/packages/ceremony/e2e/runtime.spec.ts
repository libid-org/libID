import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { SRS_POINTS } from '../src/barretenberg/circuits/bearer-link/parameters.js'
import { expect, test } from './fixtures.js'
import { notaryCases } from './platforms.js'
import { notary, runtime } from './topology.js'
import { verifyBrowserProof } from './verify.js'

// Controlled circuit inputs and runtime.ts's unauthenticated requests; no live OAuth credentials.

test.beforeEach(async ({ page }) => {
  await page.goto(`http://localhost:${runtime}/index.html`)
  await page.waitForFunction(() => typeof window.proveBearerFixture === 'function')
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true)
})

test('proves again from the decompressed G1 points an earlier proof stored, cut to its size, and replaces changed ones [LIBID-ASSET-022]', async ({
  page,
}) => {
  test.setTimeout(240_000)
  /**
   * Bytes under bb.js's key in idb-keyval's default store. First `extra` bytes are appended, or
   * the first byte is changed.
   */
  const stored = ({ extra = 0, changed = false } = {}) =>
    page.evaluate(
      async ({ extra, changed }) => {
        const done = <T>(request: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
        const opening = indexedDB.open('keyval-store')
        opening.onupgradeneeded = () => opening.result.createObjectStore('keyval')
        const db = await done(opening)
        const store = () => db.transaction('keyval', 'readwrite').objectStore('keyval')
        const points: Uint8Array | undefined = await done(store().get('g1Data'))
        if (points && (extra || changed)) {
          const larger = new Uint8Array(points.length + extra)
          larger.set(points)
          if (changed) larger[0] ^= 1
          await done(store().put(larger, 'g1Data'))
        }
        db.close()
        return (points?.length ?? 0) + (points ? extra : 0)
      },
      { extra, changed },
    )
  const size = SRS_POINTS * 64
  await verifyBrowserProof('bearer_link', await page.evaluate(() => window.proveBearerFixture()))
  await expect.poll(() => stored(), { timeout: 10_000 }).toBe(size)
  // Points past the circuit's, as a larger circuit stores; the engine must take only its own.
  expect(await stored({ extra: size })).toBe(2 * size)
  await verifyBrowserProof('bearer_link', await page.evaluate(() => window.proveBearerFixture()))
  // Had it downloaded G1 instead, the worker would have stored its own decompressed points by
  // the end of its grace period.
  await page.waitForTimeout(1500)
  expect(await stored()).toBe(2 * size)
  // Changed points give way to those of a new download.
  expect(await stored({ changed: true })).toBe(2 * size)
  await verifyBrowserProof('bearer_link', await page.evaluate(() => window.proveBearerFixture()))
  await expect.poll(() => stored()).toBe(size)
})

for (const { platform, sessions: count, alongsideProving, serial } of notaryCases)
  test(`real ${platform} notary: ${count} session(s)${serial ? ' set up in series' : ''}${alongsideProving ? ' alongside proving [LIBID-PROVER-001] [LIBID-PROVER-015] [LIBID-ASSET-009]' : ''} [LIBID-PROVER-019] @live`, async ({
    page,
  }) => {
    test.setTimeout(480000)
    const logs: string[] = []
    page.on('requestfailed', (request) => {
      const url = new URL(request.url())
      logs.push(`Request failed: ${url.origin}${url.pathname}: ${request.failure()?.errorText}`)
    })
    page.on('console', (message) => {
      const text = message.text()
      if (/sdk-core\/src\/prover\.rs|session driver|HTTP connection error/.test(text))
        logs.push(text)
    })
    const run = () =>
      page.evaluate(
        async ({ platform, count, alongsideProving, serial }) =>
          // One shared-runtime coexistence check per engine; X still exercises
          // both one and two real sessions without regenerating the same proof.
          Promise.all([
            alongsideProving ? window.proveBearerFixture() : null,
            window.notarizeRequests(count, platform, serial),
          ]),
        { platform, count, alongsideProving, serial },
      )
    // The sessions reach the live X and GitHub APIs: one retry absorbs a transient failure there.
    const [proof, attestations] = await run()
      .catch((error: unknown) => {
        console.error('Retrying after:', String(error), JSON.stringify(logs.splice(0)))
        return run()
      })
      .catch((error: unknown) => {
        // These sessions contain only runtime.ts's synthetic, unauthenticated requests.
        console.error('Notary runtime progress:', JSON.stringify(logs))
        throw error
      })
    if (alongsideProving) await verifyBrowserProof('bearer_link', proof!)
    expect(attestations).toHaveLength(count)
    for (const attestation of attestations) {
      expect(attestation.sent).toBeGreaterThan(0)
      expect(attestation.received).toBeGreaterThan(0)
      expect(attestation.attestedData).toBeGreaterThan(0)
    }
  })

for (const stall of ['send', 'reveal'] as const)
  test(`caller abort of a notary ${stall} stall closes real sockets and workers [LIBID-BROWSER-010]`, async ({
    page,
  }) => {
    // Pass through real setup, then withhold replies. Keep the page and relay alive
    // while asserting cleanup so test teardown cannot make a leaked socket pass.
    let stalled = false
    const sockets = new Set<Socket>()
    const relay = createServer((client) => {
      const upstream = connect(notary, '127.0.0.1')
      sockets.add(client).add(upstream)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      client.on('close', () => {
        sockets.delete(client)
        upstream.destroy()
      })
      upstream.on('close', () => {
        sockets.delete(upstream)
        client.destroy()
      })
      client.pipe(upstream)
      upstream.on('data', (data) => {
        if (!stalled) client.write(data)
      })
    })
    const listening = once(relay, 'listening')
    relay.listen(0, '127.0.0.1')
    await listening
    try {
      const address = relay.address()
      if (!address || typeof address === 'string') throw new Error('Missing relay port')
      const prepare = () =>
        page.evaluateHandle(async (notaryAddress) => {
          const abort = new AbortController()
          const notary = new window.NotaryRuntime(notaryAddress, abort.signal)
          const request = {
            url: 'https://api.x.com/2/users/me',
            method: 'GET' as const,
            headers: {
              Host: new TextEncoder().encode('api.x.com'),
              Connection: new TextEncoder().encode('close'),
            },
            body: new Uint8Array(),
          }
          const sessions = await Promise.all([
            notary.prepare(request.url),
            notary.prepare(request.url),
          ])
          return {
            abort,
            notary,
            sessions,
            request,
            transcripts: [] as { sent: Uint8Array; received: Uint8Array }[],
          }
        }, `http://127.0.0.1:${address.port}`)
      const release = (handle: Awaited<ReturnType<typeof prepare>>) =>
        handle
          .evaluate(({ abort }) => abort.abort())
          .catch(() => {})
          .then(() => handle.dispose())
      let runtime = await prepare()
      try {
        expect(sockets.size).toBe(4)
        expect(page.workers().length).toBeGreaterThan(0)
        if (stall === 'reveal') {
          const sendAll = (handle: typeof runtime) =>
            handle.evaluate(async (state) => {
              state.transcripts = await Promise.all(
                state.sessions.map((s) => s.send(state.request)),
              )
            })
          // These sends reach the live X API: one retry, on fresh sessions, absorbs a transient
          // failure there. The stall below never retries.
          await sendAll(runtime).catch(async (error: unknown) => {
            console.error('Retrying setup after:', String(error))
            await release(runtime)
            await expect.poll(() => sockets.size, { timeout: 5000 }).toBe(0)
            runtime = await prepare()
            expect(sockets.size).toBe(4)
            await sendAll(runtime)
          })
        }
        stalled = true
        const outcome = await runtime.evaluate(async (state, stall) => {
          const settled = Promise.allSettled(
            state.sessions.map(async (session, i) => {
              if (stall === 'send') return session.send(state.request)
              const transcript = state.transcripts[i]
              const revealed = await session.reveal({
                sent: [{ start: 0, end: transcript.sent.length }],
                received: [{ start: 0, end: transcript.received.length }],
              })
              return revealed.attestation
            }),
          )
          // Nothing inside the runtime gives up on a stall; the caller's deadline does.
          await new Promise((resolve) => setTimeout(resolve, 2000))
          state.abort.abort(new Error('Caller deadline'))
          const results = await settled
          return {
            aborted: state.notary.signal.aborted,
            results: results.map((r) =>
              r.status === 'rejected' ? r.reason.message : 'unexpected success',
            ),
          }
        }, stall)
        expect(outcome).toEqual({
          aborted: true,
          results: ['Caller deadline', 'Caller deadline'],
        })
        await expect.poll(() => sockets.size, { timeout: 5000 }).toBe(0)
        await expect.poll(() => page.workers().length, { timeout: 5000 }).toBe(0)
      } finally {
        await release(runtime)
      }
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
    }
  })

/**
 * A TCP relay to the notary that keeps every live socket and, per browser connection, the bytes
 * it sent after its upgrade request. `cut` names a connection to drop once its 101 has passed.
 */
async function notaryRelay(cut?: number) {
  const sockets = new Set<Socket>()
  const connections: { sentAfterUpgrade: number; cut: boolean }[] = []
  const relay = createServer((client) => {
    const upstream = connect(notary, '127.0.0.1')
    const connection = { sentAfterUpgrade: 0, cut: false }
    const index = connections.push(connection) - 1
    sockets.add(client).add(upstream)
    const drop = () => {
      client.destroy()
      upstream.destroy()
    }
    for (const socket of [client, upstream])
      socket.on('error', drop).on('close', () => {
        sockets.delete(socket)
        drop()
      })
    let head: Buffer | undefined = Buffer.alloc(0)
    client.on('data', (data: Buffer) => {
      if (head) {
        head = Buffer.concat([head, data])
        const end = head.indexOf('\r\n\r\n')
        if (end >= 0) {
          connection.sentAfterUpgrade = head.length - end - 4
          head = undefined
        }
      } else connection.sentAfterUpgrade += data.length
      upstream.write(data)
    })
    upstream.on('data', (data: Buffer) => {
      if (index !== cut || !data.subarray(0, 12).equals(Buffer.from('HTTP/1.1 101')))
        return void client.write(data)
      // The browser opens the socket; the connection is then lost while it idles.
      client.write(data, () => {
        connection.cut = true
        setTimeout(drop, 50)
      })
    })
  })
  const listening = once(relay, 'listening')
  relay.listen(0, '127.0.0.1')
  await listening
  const address = relay.address()
  if (!address || typeof address === 'string') throw new Error('Missing relay port')
  return {
    address: `http://127.0.0.1:${address.port}`,
    sockets,
    connections,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
    },
  }
}

const EARLY_SOCKET = {
  reused: "X's identity session sets up on the socket opened during token setup [LIBID-PROVER-018]",
  dropped:
    "X's identity session replaces the socket opened during token setup when it is dropped while idle [LIBID-PROVER-018]",
  abandoned:
    'A caller aborting after token setup closes the socket opened during it and the worker [LIBID-PROVER-018] [LIBID-BROWSER-010]',
}

for (const fault of ['reused', 'dropped', 'abandoned'] as const)
  test(EARLY_SOCKET[fault], async ({ page }) => {
    const relay = await notaryRelay(fault === 'dropped' ? 1 : undefined)
    try {
      // Setup only: neither session sends, so nothing reaches X.
      const runtime = await page.evaluateHandle(async (notaryAddress) => {
        const abort = new AbortController()
        const setups: Record<string, number> = {}
        const notary = new window.NotaryRuntime(notaryAddress, abort.signal, (event) => {
          const connectMs = event.instrumentation?.attributes?.['connect-ms']
          if (event.phase === 'finished' && typeof connectMs === 'number')
            setups[event.event] = connectMs
        })
        await notary.prepare(
          'https://api.x.com/2/oauth2/token',
          { setup: 'token-setup', fetch: 'token-fetch', attestation: 'token-attestation' },
          { connectNext: true },
        )
        return { abort, notary, setups }
      }, relay.address)
      try {
        await expect.poll(() => relay.connections.length).toBe(2)
        if (fault === 'abandoned') {
          await runtime.evaluate(({ abort }) => abort.abort())
          await expect.poll(() => relay.sockets.size, { timeout: 5000 }).toBe(0)
          await expect.poll(() => page.workers().length, { timeout: 5000 }).toBe(0)
          return
        }
        if (fault === 'dropped') {
          await expect.poll(() => relay.connections[1].cut).toBe(true)
          // The browser sees the lost connection before the identity session asks for it.
          await page.waitForTimeout(500)
        }
        // The spare carried nothing past its upgrade while the token session set up.
        expect(relay.connections[1].sentAfterUpgrade).toBe(0)
        const setups = await runtime.evaluate(async ({ notary, setups }) => {
          await notary.prepare('https://api.x.com/2/users/me', {
            setup: 'identity-setup',
            fetch: 'identity-fetch',
            attestation: 'identity-attestation',
          })
          return setups
        })
        expect(relay.connections).toHaveLength(fault === 'reused' ? 2 : 3)
        expect(relay.connections.at(-1)!.sentAfterUpgrade).toBeGreaterThan(0)
        if (fault === 'reused') expect(setups['identity-setup']).toBeLessThan(50)
        else expect(setups['identity-setup']).toBeGreaterThan(0)
      } finally {
        await runtime.evaluate(({ abort }) => abort.abort()).catch(() => {})
        await runtime.dispose()
      }
    } finally {
      await relay.close()
    }
  })
