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

test('proves again from the decompressed G1 points an earlier proof stored, cut to its size [LIBID-ASSET-022]', async ({
  page,
}) => {
  test.setTimeout(240_000)
  /** Bytes under bb.js's key in idb-keyval's default store; `extra` bytes are appended first. */
  const stored = (extra = 0) =>
    page.evaluate(async (extra) => {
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
      if (points && extra) {
        const larger = new Uint8Array(points.length + extra)
        larger.set(points)
        await done(store().put(larger, 'g1Data'))
      }
      db.close()
      return (points?.length ?? 0) + (points ? extra : 0)
    }, extra)
  const size = SRS_POINTS * 64
  await verifyBrowserProof('bearer_link', await page.evaluate(() => window.proveBearerFixture()))
  await expect.poll(() => stored(), { timeout: 10_000 }).toBe(size)
  // Points past the circuit's, as a larger circuit stores; the engine must take only its own.
  expect(await stored(size)).toBe(2 * size)
  await verifyBrowserProof('bearer_link', await page.evaluate(() => window.proveBearerFixture()))
  // Had it downloaded G1 instead, the worker would have stored its own decompressed points by
  // the end of its grace period.
  await page.waitForTimeout(1500)
  expect(await stored()).toBe(2 * size)
})

for (const { platform, sessions: count, alongsideProving } of notaryCases)
  test(`real ${platform} notary: ${count} session(s)${alongsideProving ? ' alongside proving [LIBID-PROVER-001] [LIBID-PROVER-015] [LIBID-ASSET-009]' : ''} [LIBID-PROVER-019] @live`, async ({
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
        async ({ platform, count, alongsideProving }) =>
          // One shared-runtime coexistence check per engine; X still exercises
          // both one and two real sessions without regenerating the same proof.
          Promise.all([
            alongsideProving ? window.proveBearerFixture() : null,
            window.notarizeRequests(count, platform),
          ]),
        { platform, count, alongsideProving },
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
