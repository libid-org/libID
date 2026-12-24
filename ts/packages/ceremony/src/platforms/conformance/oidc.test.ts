import { describe, expect, it, vi } from 'vitest'
import { CeremonyError } from '../../errors.js'
import { fixtures, oidcPlatforms } from '../../testing/index.js'
import type { EvidenceChange } from './fixtures.js'
import { destroy, engineOutcome, generate, notarization } from './mocks.js'
import {
  beforeProving,
  expectNoProvingWork,
  oidcFailures,
  proverKinds,
  proverOf,
  type Staged,
  stageOidc,
  tagged,
} from './stages.js'

vi.mock('../../assets/index.js', async (original) =>
  (await import('./mocks.js')).assetsModule(await original()),
)
vi.mock('../../barretenberg/engine.js', async () => (await import('./mocks.js')).engineModule)
vi.mock('../../notary/session.js', async () => (await import('./mocks.js')).sessionModule)

/** How far a staged run's key request reported getting. */
const keyPhases = (staged: Staged) =>
  staged.events.filter((e) => e.event === 'signing-key-fetch').map((e) => e.phase)

describe.each(oidcPlatforms)('%s OIDC prover', (platformId) => {
  const fixture = fixtures[platformId]
  const failures = oidcFailures(platformId)
  const tags = `${proverKinds.oidc.tags} [LIBID-OAUTH-007] [LIBID-OAUTH-021] ${fixture.specTests.prover}`

  it.each(Object.entries(fixture.rejectedBinding))(
    'rejects a well-formed proof with a mismatched %s [LIBID-OAUTH-014]',
    (_change, rebind) => {
      const { identity, proof } = rebind(fixture)
      expect(() => fixture.validation.validateProof(proof, identity, fixture.digest)).toThrow(
        'public input mismatch',
      )
    },
  )

  it.each(Object.entries(fixture.rejectedEvidence))(
    tagged('rejects evidence with %s before generating a proof', tags),
    async (_name, change: EvidenceChange) => {
      const staged = stageOidc(platformId, 'accepted', {
        idToken: change.idToken?.(fixture.evidence.idToken),
        jwk: change.jwk?.(fixture.evidence.jwk),
        swap: change.swap,
      })
      await expect((await proverOf(platformId)).prove(staged.context)).rejects.toMatchObject({
        event: change.rejectedAt,
        ...(change.message === undefined ? {} : { message: change.message }),
      })
      if (change.rejectedAt === 'authorization' || change.rejectedAt === 'token-swap')
        expectNoProvingWork(staged.keys, 'engineBeforeToken' in fixture)
      expect(generate).not.toHaveBeenCalled()
      expect(notarization).not.toHaveBeenCalled()
    },
  )

  const { bridge } = fixture.evidence as { bridge?: { tokenUrl: string; keysUrl: string } }

  it(tagged('accepts its published signing key without optional members', tags), async () => {
    const staged = stageOidc(platformId, 'accepted', { jwk: fixture.evidence.minimalJwk })
    await expect((await proverOf(platformId)).prove(staged.context)).resolves.toEqual({
      identity: fixture.identity,
      proof: fixture.proof,
    })
  })

  it(
    tagged(
      'fetches its published signing key once, without credentials or redirects, cached unless Bridge-served, and opens no notary connection',
      tags,
    ),
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      await (await proverOf(platformId)).prove(staged.context)
      expect(staged.keys).toHaveBeenCalledOnce()
      expect(new URL(staged.keys.mock.calls[0][0]).protocol).toBe('https:')
      expect(staged.keys.mock.calls[0][1]).toMatchObject({
        credentials: 'omit',
        redirect: 'error',
        // Google's key set honours its Cache-Control; the Bridge's is read fresh every run.
        cache: bridge ? 'no-store' : 'default',
      })
      // The supplied notary address never opens a notary connection for this prover.
      expect(notarization).not.toHaveBeenCalled()
    },
  )

  it.runIf(bridge)(
    tagged('swaps its code once through the Bridge and reads its key set', tags),
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      const { request, codeVerifier, credential: code } = staged.context
      await (await proverOf(platformId)).prove(staged.context)
      expect(staged.swap).toHaveBeenCalledOnce()
      const [[url, init]] = staged.swap.mock.calls
      expect([String(url), String(staged.keys.mock.calls[0][0])]).toEqual([
        bridge!.tokenUrl,
        bridge!.keysUrl,
      ])
      expect(init).toMatchObject({
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      })
      expect(init!.headers).toEqual({ 'Content-Type': 'application/json' })
      expect(JSON.parse(String(init!.body))).toEqual({
        code,
        codeVerifier,
        redirectUri: request.redirectUri,
      })
    },
  )

  it('aborts a stalled signing key request when the proof backend fails', async () => {
    const staged = stageOidc(platformId, 'accepted')
    const backend = Promise.withResolvers<void>()
    engineOutcome.mockReturnValueOnce(backend.promise)
    const failure = new CeremonyError('zk-proof-preparation', 'Backend unavailable')
    staged.keys.mockImplementationOnce(async (_url, init) => {
      const signal = init!.signal!
      return new Response(
        new ReadableStream({
          start(stream) {
            signal.addEventListener('abort', () =>
              stream.error(new DOMException('Aborted', 'AbortError')),
            )
            backend.reject(failure)
          },
        }),
      )
    })
    await expect((await proverOf(platformId)).prove(staged.context)).rejects.toBe(failure)
    expect(staged.keys.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(staged.context.signal.aborted).toBe(false)
    expect(generate).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalledOnce()
  })

  it.runIf(platformId === 'telegram')(
    'aborts a stalled code swap when the proof backend fails',
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      const backend = Promise.withResolvers<void>()
      engineOutcome.mockReturnValueOnce(backend.promise)
      const failure = new CeremonyError('zk-proof-preparation', 'Backend unavailable')
      staged.swap.mockImplementationOnce(async (_url, init) => {
        const signal = init!.signal!
        return new Response(
          new ReadableStream({
            start(stream) {
              signal.addEventListener('abort', () =>
                stream.error(new DOMException('Aborted', 'AbortError')),
              )
              backend.reject(failure)
            },
          }),
        )
      })
      await expect((await proverOf(platformId)).prove(staged.context)).rejects.toBe(failure)
      expect(staged.swap.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(staged.context.signal.aborted).toBe(false)
      expect(generate).not.toHaveBeenCalled()
      expect(destroy).toHaveBeenCalledOnce()
    },
  )

  it.runIf(platformId === 'telegram')(
    'requests the keys while the code swap is pending',
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      const answer = staged.swap.getMockImplementation()!
      const swapping = Promise.withResolvers<void>()
      staged.swap.mockImplementationOnce(async (...request) => {
        await swapping.promise
        return answer(...request)
      })
      const proving = (await proverOf(platformId)).prove(staged.context)
      await vi.waitFor(() => expect(staged.keys).toHaveBeenCalledOnce())
      expect(generate).not.toHaveBeenCalled()
      swapping.resolve()
      await expect(proving).resolves.toBeDefined()
    },
  )

  it.runIf(platformId === 'telegram')(
    'reports a refused swap over a key request that failed first',
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      const swapping = Promise.withResolvers<Response>()
      staged.swap.mockReturnValueOnce(swapping.promise)
      staged.keys.mockRejectedValueOnce(new Error('No route'))
      const proving = (await proverOf(platformId)).prove(staged.context)
      await vi.waitFor(() => expect(staged.keys).toHaveBeenCalledOnce())
      await new Promise((resolve) => setTimeout(resolve))
      swapping.resolve(new Response(null, { status: 500 }))
      await expect(proving).rejects.toMatchObject({ event: 'token-swap' })
    },
  )

  it.runIf(platformId === 'telegram')(
    'ends a pending key request, never reported finished, when the swap is refused',
    async () => {
      const staged = stageOidc(platformId, 'accepted')
      staged.keys.mockReturnValueOnce(new Promise(() => {}))
      staged.swap.mockResolvedValueOnce(new Response(null, { status: 500 }))
      await expect((await proverOf(platformId)).prove(staged.context)).rejects.toMatchObject({
        event: 'token-swap',
      })
      expect(staged.keys.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(keyPhases(staged)).toEqual(['started'])
    },
  )

  it('never reports a key request finished when the set lacks the key', async () => {
    const staged = stageOidc(platformId, 'wrong-kid')
    await expect((await proverOf(platformId)).prove(staged.context)).rejects.toMatchObject({
      event: 'signing-key-fetch',
    })
    expect(keyPhases(staged)).toEqual(['started'])
  })

  it.each(Object.keys(failures) as (keyof typeof failures)[])(
    tagged('rejects %s before generating a proof', tags),
    async (outcome) => {
      const staged = stageOidc(platformId, outcome)
      await expect((await proverOf(platformId)).prove(staged.context)).rejects.toMatchObject(
        failures[outcome],
      )
      if (beforeProving.includes(outcome))
        expectNoProvingWork(staged.keys, 'engineBeforeToken' in fixture)
      else expect(destroy).toHaveBeenCalledOnce()
      expect(generate).not.toHaveBeenCalled()
      expect(notarization).not.toHaveBeenCalled()
    },
  )
})
