import { PopupError } from '@libid/popup'
import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterEach, beforeEach, expect, it, type Mock, vi } from 'vitest'
import { CeremonyError } from '../../errors.js'
import { deriveCodeChallenge } from '../../platforms/authorization.js'
import type { ProverContext } from '../../platforms/context.js'
import { type PlatformId, platforms, supportedPlatforms } from '../../platforms/index.js'
import { FakeBroadcastChannel } from '../../testing/channels.js'
import {
  CEREMONY_ID,
  type FakeDocumentUi,
  fakeDocumentUi,
  proveIdentity,
  returnSamples,
} from '../../testing/index.js'
import type { IdentityProof } from '../index.js'
import type { OAuthReturn } from '../navigation.js'
import { messages, popupErrorMessages } from '../uiMessages.js'
import { startProver } from './prover.js'

/** A result the document delivers as a valid IdentityProof. */
const proofOf = (platformId: PlatformId = 'google'): Omit<IdentityProof, 'type'> => ({
  identity: { platformId, oauthClientId: 'client', userId: '1', userName: 'a@b.c' },
  proof: {},
})

const {
  accept,
  currentWindow,
  claimRootWorker,
  drainJournal,
  pauseDownloads,
  releaseDownloads,
  remainingDownloads,
  prove,
} = vi.hoisted(() => ({
  accept: vi.fn(),
  currentWindow: vi.fn((raw = '') => ({
    opened: true,
    fragment: raw.replace(/^#/, '').replace(/^!libid-popup-claim=[0-9a-f]{64}(?:&|$)/, ''),
  })),
  claimRootWorker: vi.fn(),
  drainJournal: vi.fn<typeof import('../../assets/registration.js').drainJournal>(),
  pauseDownloads: vi.fn(),
  releaseDownloads: vi.fn(),
  remainingDownloads: vi.fn(),
  prove: vi.fn(
    async (_context: ProverContext): Promise<Omit<IdentityProof, 'type'>> => ({
      identity: { platformId: 'google', oauthClientId: 'client', userId: '1', userName: 'a@b.c' },
      proof: {},
    }),
  ),
}))

vi.mock('@libid/popup', async (original) => ({
  ...(await original<typeof import('@libid/popup')>()),
  accept,
  currentWindow,
}))

vi.mock('../../assets/registration.js', () => ({
  claimRootWorker,
  drainJournal,
  pauseDownloads,
  releaseDownloads,
  remainingDownloads,
}))

vi.mock('../../platforms/google/1/prover.js', () => ({ prove }))

vi.mock('../../platforms/x/1/prover.js', () => ({ prove }))

vi.mock('../../platforms/github/1/prover.js', () => ({ prove }))

vi.mock('../../platforms/telegram/1/prover.js', () => ({ prove }))

vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

type Spied<T, K extends keyof T> = T & Record<K, Mock>

/** The shared double; `on` and `send` are spied for handler lookups and send overrides. */
function spiedConnection(ready: 'resolved' | 'pending' = 'resolved') {
  const connection = fakeConnection({ peerOrigin: 'https://app.test', ready })
  vi.spyOn(connection, 'on')
  vi.spyOn(connection, 'send')
  return connection as Spied<FakeConnection, 'on' | 'send'>
}

let connection: ReturnType<typeof spiedConnection>
let ui: Spied<FakeDocumentUi, 'stop' | 'trackProof' | 'finishProof' | 'delivered'>

/** The Prover document's private fragment carrying `oauthReturn`. */
const inputFor = (oauthReturn: OAuthReturn) =>
  new URLSearchParams({
    ceremonyId: CEREMONY_ID,
    applicationOrigin: 'https://app.test',
    oauthQuery: oauthReturn.query,
    oauthFragment: oauthReturn.fragment,
  }).toString()

/** The private fragment carrying `platformId`'s `outcome` return sample. */
const proverInput = (
  platformId: PlatformId = 'google',
  outcome: 'accepted' | 'denied' = 'accepted',
) => inputFor(returnSamples(platformId)[outcome].oauthReturn)

/** Readiness, with where this document's load spent its time. */
const proverStarted = {
  type: 'event',
  event: 'prover',
  phase: 'started',
  timestamp: expect.any(Number),
  instrumentation: {
    attributes: {
      'document-startup-ms': expect.any(Number),
      'connection-ms': expect.any(Number),
    },
  },
}

/** The message types the document sent, in order. */
const sentTypes = () => connection.sent.map((message) => message.type)

beforeEach(() => {
  vi.stubGlobal('window', { close: vi.fn() })
  connection = spiedConnection()
  ui = fakeDocumentUi() as typeof ui
  for (const method of ['stop', 'trackProof', 'finishProof', 'delivered'] as const)
    vi.spyOn(ui, method)
  accept.mockImplementation(() => connection)
  remainingDownloads.mockReturnValue(new Promise(() => {}))
  vi.stubGlobal('location', { origin: 'https://ccdp.test' })
  vi.stubGlobal('crossOriginIsolated', true)
  vi.stubGlobal('Worker', vi.fn())
  currentWindow.mockImplementation((raw = '') => ({
    opened: true,
    fragment: raw.replace(/^#/, '').replace(/^!libid-popup-claim=[0-9a-f]{64}(?:&|$)/, ''),
  }))
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it.each(supportedPlatforms)(
  'passes validated %s routing to the platform without ledger decoding [LIBID-OAUTH-021] [LIBID-BROWSER-003]',
  async (platformId) => {
    vi.stubGlobal('location', { origin: 'https://ccdp.test' })
    vi.stubGlobal('crossOriginIsolated', true)
    vi.stubGlobal('Worker', vi.fn())
    await startProver(proverInput(platformId))
    expect(accept).toHaveBeenCalledWith(
      currentWindow.mock.results[0].value,
      expect.objectContaining({ allowedApplicationOrigins: ['https://app.test'] }),
    )
    expect(connection.on.mock.calls.map(([codec]) => codec.type)).toEqual(['prove-identity'])
    const handler = connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')?.[1]
    expect(connection.send).toHaveBeenCalledWith(proverStarted)
    handler(proveIdentity(platformId, { notaryAddress: 'https://local-notary.test' }))
    await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
    const context = prove.mock.calls[0][0]
    expect(ui.trackProof).toHaveBeenCalledExactlyOnceWith(
      platforms[platformId].versions[1].progressWeights,
    )
    expect(context.request.notaryAddress).toBe('https://local-notary.test')
    expect(context.tokenFirst).toBe(platforms[platformId].versions[1].tokenFirst)
    expect(context).not.toHaveProperty('ledgerId')
    // The prover gets the admitted credential, never the raw return or the ceremony state.
    expect(context.credential).toBe(returnSamples(platformId).accepted.credential)
    expect(context.codeVerifier).toBe(context.request.codeVerifier)
    expect(context).not.toHaveProperty('oauthReturn')
    expect(context).not.toHaveProperty('ceremonyId')
  },
)

it('reports where its load and connection waited, without the root claim [LIBID-BROWSER-029]', async () => {
  let elapsed = 40
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    { workerStart: 0, fetchStart: 5, responseStart: 12, responseEnd: 20, domInteractive: 30 },
  ] as unknown as PerformanceEntryList)
  connection = spiedConnection('pending')
  const claim = Promise.withResolvers<void>()
  claimRootWorker.mockReturnValue(claim.promise)
  const run = startProver(proverInput())
  elapsed = 240
  connection.settle()
  // Let the connection's continuation run before the claim lands.
  await new Promise((resolve) => setTimeout(resolve))
  expect(connection.sent).toEqual([])
  elapsed = 990
  claim.resolve()
  await run
  expect(connection.sent).toEqual([
    {
      ...proverStarted,
      timestamp: performance.timeOrigin + 990,
      instrumentation: {
        attributes: {
          'document-startup-ms': 40,
          'connection-ms': 200,
          'navigation-worker-ms': 0,
          'navigation-fetch-ms': 5,
          'navigation-response-ms': 12,
          'navigation-response-end-ms': 20,
          'navigation-dom-interactive-ms': 30,
        },
      },
    },
  ])
})

it.each([
  ['a denial', proverInput('google', 'denied'), { type: 'user-denied' }],
  [
    'a return without this ceremony state',
    inputFor({ query: '', fragment: '#error=access_denied' }),
    { type: 'ceremony-failed', event: 'authorization', message: 'Invalid OAuth return' },
  ],
])(
  'settles %s before loading its prover [LIBID-OAUTH-018] [LIBID-OAUTH-021]',
  async (_name, fragment, sent) => {
    await startProver(fragment)
    connection.receive(proveIdentity())
    await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
    expect(connection.sent.at(-1)).toEqual(sent)
    expect(prove).not.toHaveBeenCalled()
    expect(ui.trackProof).not.toHaveBeenCalled()
  },
)

it.each([
  { platformId: 'google', platformCeremonyVersion: 2 },
  { platformId: 'github', platformCeremonyVersion: 0 },
  { platformId: 'future', platformCeremonyVersion: 1 },
])(
  'refuses unbundled $platformId/$platformCeremonyVersion before proving [LIBID-ASSET-007] [KIT-023]',
  async (pair) => {
    await startProver(proverInput())
    // Exercise document dispatch directly: the wire codec also rejects unknown platforms.
    connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')![1]({
      ...proveIdentity('google'),
      ...pair,
    })
    await vi.waitFor(() =>
      expect(ui.events).toContainEqual({
        status: 'failed',
        event: 'prover',
        message: messages.invalidProvingRequest,
        timestamp: expect.any(Number),
      }),
    )
    expect(connection.send).toHaveBeenLastCalledWith({
      type: 'ceremony-failed',
      event: 'prover',
      message: messages.invalidProvingRequest,
    })
    expect(prove).not.toHaveBeenCalled()
    expect(ui.trackProof).not.toHaveBeenCalled()
    expect(ui.stop).toHaveBeenCalledOnce()
  },
)

it.each([
  { error: new Error('Invalid GitHub id'), event: 'prover' },
  {
    error: new CeremonyError('token-attestation', 'Notarization request timed out'),
    event: 'token-attestation',
  },
])(
  'reports fallback and gracefully retires failure: $error.message [LIBID-OAUTH-029] [LIBID-OAUTH-030] [LIBID-BROWSER-015] [LIBID-BROWSER-030]',
  async ({ error, event }) => {
    vi.stubGlobal('location', { origin: 'https://ccdp.test', pathname: '/ccdp/v1/prover/fallback' })
    prove.mockImplementationOnce(async (context) => {
      context.emit({ event: 'proof-worker-bootstrap', phase: 'started', timestamp: 12 })
      throw error
    })
    await startProver(proverInput('github'))
    expect(connection.sent).toEqual([
      { type: 'event', event: 'prover-fallback', timestamp: performance.timeOrigin },
      proverStarted,
    ])
    connection.receive(proveIdentity('github'))
    await vi.waitFor(() => expect(sentTypes()).toContain('ceremony-failed'))
    // Exactly one failure report follows the forwarded observation: no proof, no finished prover.
    expect(connection.sent.slice(2)).toEqual([
      { type: 'event', event: 'proof-worker-bootstrap', phase: 'started', timestamp: 12 },
      { type: 'ceremony-failed', event, message: error.message },
    ])
    expect(ui.events.filter((e) => e.status === 'failed')).toHaveLength(1)
    expect(prove.mock.calls[0][0].signal.aborted).toBe(true)
    expect(ui.stop).toHaveBeenCalledOnce()
  },
)

it.each(['delivered', 'send-failed', 'ui-failed', 'closed-during-paint'])(
  'gives the UI a paint opportunity before delivery: %s [LIBID-BROWSER-024]',
  async (outcome) => {
    await startProver(proverInput())
    let painted!: () => void
    ui.finishProof.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          painted = resolve
        }),
    )
    if (outcome === 'send-failed')
      connection.send.mockImplementation((message) => {
        if (message.type === 'identity-proof') throw new Error('Delivery failed')
        connection.sent.push(message)
      })
    if (outcome === 'ui-failed') {
      ui.finishProof.mockRejectedValueOnce(new Error('UI unavailable'))
      ui.trackProof.mockImplementation(() => {
        throw new Error('UI unavailable')
      })
      ui.delivered.mockImplementation(() => {
        throw new Error('UI unavailable')
      })
    }
    connection.receive(proveIdentity())
    await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(ui.finishProof).toHaveBeenCalledOnce())
    if (outcome !== 'ui-failed') {
      expect(sentTypes()).not.toContain('identity-proof')
      if (outcome === 'closed-during-paint') connection.end()
      await Promise.resolve()
      painted()
    }
    await vi.waitFor(() => expect(ui.stop).toHaveBeenCalled())
    if (outcome === 'closed-during-paint') {
      expect(ui.delivered).not.toHaveBeenCalled()
      expect(sentTypes()).not.toContain('identity-proof')
    } else if (outcome === 'send-failed') {
      expect(ui.delivered).not.toHaveBeenCalled()
      expect(sentTypes()).toContain('ceremony-failed')
    } else {
      expect(ui.delivered).toHaveBeenCalledOnce()
      const index = sentTypes().indexOf('identity-proof')
      expect(connection.send.mock.invocationCallOrder[index]).toBeLessThan(
        ui.delivered.mock.invocationCallOrder[0],
      )
      expect(sentTypes()).not.toContain('ceremony-failed')
    }
    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({ event: 'prover', phase: 'finished' }),
    )
  },
)

it.each(['delivered', 'ui-failed', 'denied', 'failed', 'send-failed', 'closed-during-paint'])(
  'ends its connection to close its window only after sending a proof: %s [TEST-CCDP-08B] [LIBID-BROWSER-032]',
  async (outcome) => {
    const close = vi.spyOn(connection, 'close')
    if (outcome === 'failed') prove.mockRejectedValueOnce(new Error('Invalid Google id'))
    if (outcome === 'ui-failed')
      ui.delivered.mockImplementation(() => {
        throw new Error('UI unavailable')
      })
    if (outcome === 'send-failed')
      connection.send.mockImplementation((message) => {
        if (message.type === 'identity-proof') throw new PopupError('send-unavailable')
        connection.sent.push(message)
      })
    let painted!: () => void
    if (outcome === 'closed-during-paint')
      ui.finishProof.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            painted = resolve
          }),
      )
    await startProver(proverInput('google', outcome === 'denied' ? 'denied' : 'accepted'))
    connection.receive(proveIdentity())
    if (outcome === 'closed-during-paint') {
      await vi.waitFor(() => expect(ui.finishProof).toHaveBeenCalledOnce())
      connection.end()
      painted()
    }
    await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
    await Promise.resolve()
    if (outcome === 'delivered' || outcome === 'ui-failed') {
      expect(close).toHaveBeenCalledOnce()
      expect(window.close).not.toHaveBeenCalled()
      const index = sentTypes().indexOf('identity-proof')
      expect(connection.send.mock.invocationCallOrder[index]).toBeLessThan(
        close.mock.invocationCallOrder[0],
      )
      expect(sentTypes().at(-1)).toBe('identity-proof')
    } else {
      expect(close).not.toHaveBeenCalled()
      expect(window.close).toHaveBeenCalledOnce()
      expect(ui.stop).toHaveBeenCalledBefore(vi.mocked(window.close))
      if (outcome !== 'closed-during-paint') {
        expect(sentTypes().at(-1)).toBe(outcome === 'denied' ? 'user-denied' : 'ceremony-failed')
        expect(connection.send.mock.invocationCallOrder.at(-1)).toBeLessThan(
          ui.stop.mock.invocationCallOrder[0],
        )
      }
      expect(sentTypes()).not.toContain('identity-proof')
    }
    if (outcome === 'send-failed') expect(sentTypes().at(-1)).toBe('ceremony-failed')
  },
)

it.each(['denied', 'failed'])(
  'closes its window only once its last message has left: %s [TEST-CCDP-08A] [LIBID-BROWSER-033]',
  async (outcome) => {
    if (outcome === 'failed') prove.mockRejectedValueOnce(new Error('Invalid Google id'))
    const lookup = Promise.withResolvers<undefined>()
    let lastSent: string | undefined
    const getRegistration = () => {
      lastSent = sentTypes().at(-1)
      return lookup.promise
    }
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration } })
    await startProver(proverInput('google', outcome === 'denied' ? 'denied' : 'accepted'))
    connection.receive(proveIdentity())
    await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
    // Only a lookup sent after the last message can vouch for it.
    expect(lastSent).toBe(outcome === 'denied' ? 'user-denied' : 'ceremony-failed')
    await new Promise((resolve) => setTimeout(resolve))
    expect(window.close).not.toHaveBeenCalled()
    lookup.resolve(undefined)
    await vi.waitFor(() => expect(window.close).toHaveBeenCalledOnce())
  },
)

it.each(['before', 'after'])(
  'shows the transport failure locally %s readiness [TEST-CCDP-08]',
  async (when) => {
    const error = new PopupError('fallback-failed')
    connection = spiedConnection(when === 'before' ? 'pending' : 'resolved')
    const run = startProver(proverInput())
    if (when === 'after') await run
    connection.send.mockImplementation(() => {
      throw new Error('unreachable')
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    connection.end({ outcome: 'failed', code: error.code })
    if (when === 'before') connection.settle(error)
    await run
    await vi.waitFor(() =>
      expect(ui.events).toContainEqual({
        status: 'failed',
        event: 'prover',
        message: popupErrorMessages[error.code],
        timestamp: expect.any(Number),
      }),
    )
    expect(prove).not.toHaveBeenCalled()
    expect(ui.stop).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
  },
)

it.each(['before-ready', 'duplicate', 'after-denial'])(
  'consumes the private return once: %s [LIBID-OAUTH-019]',
  async (when) => {
    connection = spiedConnection('pending')
    let finish!: () => void
    if (when === 'duplicate')
      prove.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(proofOf())
          }),
      )
    const run = startProver(proverInput('google', when === 'after-denial' ? 'denied' : 'accepted'))
    const request = proveIdentity()
    if (when === 'before-ready') {
      connection.receive(request)
      connection.settle()
      await run
      await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
      expect(prove).not.toHaveBeenCalled()
      expect(sentTypes()).not.toContain('event')
    } else if (when === 'duplicate') {
      connection.settle()
      await run
      connection.receive(request)
      await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
      connection.receive(request)
      await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
      finish()
      await Promise.resolve()
      expect(prove).toHaveBeenCalledOnce()
      expect(prove.mock.calls[0][0].signal.aborted).toBe(true)
    } else {
      connection.settle()
      await run
      connection.receive(request)
      await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
      connection.receive(request)
      await Promise.resolve()
      expect(prove).not.toHaveBeenCalled()
    }
    const count = (type: string) => sentTypes().filter((sent) => sent === type).length
    expect(count('ceremony-failed')).toBe(when === 'after-denial' ? 0 : 1)
    expect(count('user-denied')).toBe(when === 'after-denial' ? 1 : 0)
    expect(count('identity-proof')).toBe(0)
  },
)

it('reports an unreadable Prover fragment locally without accepting a connection [LIBID-OAUTH-030]', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await startProver('ceremonyId=invalid')
  expect(accept).not.toHaveBeenCalled()
  expect(ui.failures).toEqual([messages.returnToApplication('Invalid navigation fields')])
  expect(log).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
})

it.each([
  ['crossOriginIsolated', false],
  ['SharedArrayBuffer', undefined],
  ['Worker', undefined],
])(
  'refuses to prove without isolation: %s is %s [CSP-016] [LIBID-MOD-012] [LIBID-OAUTH-010] [LIBID-BROWSER-015]',
  async (name, value) => {
    vi.stubGlobal(name, value)
    await startProver(proverInput())
    expect(connection.sent).toEqual([
      {
        type: 'ceremony-failed',
        event: 'prover',
        message: popupErrorMessages['isolation-unavailable'],
      },
    ])
    expect(claimRootWorker).not.toHaveBeenCalled()
    expect(ui.stop).toHaveBeenCalledOnce()
  },
)

it('leaves quietly when popup moves the run to the isolated fallback, releasing its capture [LIBID-BROWSER-022] [LIBID-OAUTH-023]', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  connection = spiedConnection('pending')
  void startProver(proverInput())
  // Popup reports the hop, releases this page and replaces it; its `ready` stays pending.
  accept.mock.calls[0][1].onDiagnostic({ code: 'isolation-fallback', timestamp: 1 })
  connection.end()
  await connection.closed
  await new Promise((resolve) => setTimeout(resolve))
  // Leaving ends this run: a request reaching it later admits nothing from the dropped return.
  expect(ui.stop).toHaveBeenCalledOnce()
  connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')![1](proveIdentity())
  await new Promise((resolve) => setTimeout(resolve))
  expect(prove).not.toHaveBeenCalled()
  expect(ui.events.filter((event) => event.status !== 'active')).toEqual([])
  expect(connection.sent).toEqual([])
  expect(log).not.toHaveBeenCalled()
})

it('announces no readiness when the connection ends while the root worker is claimed [LIBID-BROWSER-022]', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const claim = Promise.withResolvers<void>()
  claimRootWorker.mockReturnValueOnce(claim.promise)
  const run = startProver(proverInput())
  await vi.waitFor(() => expect(claimRootWorker).toHaveBeenCalledOnce())
  const claimSignal = claimRootWorker.mock.calls[0][0] as AbortSignal
  expect(claimSignal).toBeInstanceOf(AbortSignal)
  expect(claimSignal.aborted).toBe(false)
  connection.end()
  await connection.closed
  expect(claimSignal.aborted).toBe(true)
  claim.resolve()
  await run
  expect(ui.events).toContainEqual(
    expect.objectContaining({ status: 'failed', message: messages.proverClosed }),
  )
  // The ended connection cannot carry the report; its loss is logged locally.
  expect(connection.sent).toEqual([])
  expect(log).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
  expect(ui.stop).toHaveBeenCalledOnce()
})

it('drops prover observations produced after the document ended [LIBID-BROWSER-015] [LIBID-BROWSER-022] [LIBID-BROWSER-030]', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  prove.mockImplementationOnce(async ({ signal, emit }) => {
    await new Promise((resolve) => signal.addEventListener('abort', resolve))
    emit({ event: 'proof-worker-bootstrap', phase: 'started', timestamp: 12 })
    return proofOf()
  })
  await startProver(proverInput())
  connection.receive(proveIdentity())
  await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
  connection.end()
  await prove.mock.results[0].value
  expect(ui.events).toContainEqual(
    expect.objectContaining({ status: 'failed', message: messages.proverClosed }),
  )
  expect(connection.sent).toEqual([proverStarted])
  expect(log).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
  expect(ui.events).not.toContainEqual(expect.objectContaining({ event: 'proof-worker-bootstrap' }))
})

it.each([
  { event: 'proof-worker-bootstrap', core: false },
  { event: 'token-fetch', core: true },
])('fails proving only when a core observation cannot be sent: $event', async ({ event, core }) => {
  connection.send.mockImplementation((message) => {
    if (message.type === 'event' && message.event === event) throw new Error('observation lost')
    connection.sent.push(message)
  })
  prove.mockImplementationOnce(async ({ emit }) => {
    emit({ event, phase: 'started', timestamp: 12 })
    return proofOf('github')
  })
  await startProver(proverInput('github'))
  connection.receive(proveIdentity('github'))
  await vi.waitFor(() => expect(ui.stop).toHaveBeenCalledOnce())
  expect(connection.sent.slice(1)).toEqual([
    core
      ? { type: 'ceremony-failed', event: 'prover', message: 'observation lost' }
      : { type: 'identity-proof', ...proofOf('github') },
  ])
  // A lost extension observation still reaches local observers; a core loss ends the run.
  expect(ui.events.some((e) => 'event' in e && e.event === event)).toBe(!core)
})

it.each(['delivers', 'fails'])(
  'drops the note of its opener when the run %s [LIBID-BROWSER-036]',
  async (end) => {
    const removeItem = vi.fn()
    vi.stubGlobal('localStorage', Object.create({ getItem: () => null, removeItem }))
    if (end === 'fails') prove.mockRejectedValueOnce(new Error('proof failed'))
    await startProver(proverInput('github'))
    expect(removeItem).not.toHaveBeenCalled()
    connection.receive(proveIdentity('github'))
    await vi.waitFor(() =>
      expect(removeItem).toHaveBeenCalledExactlyOnceWith(`libid-ccdp/opener/${CEREMONY_ID}`),
    )
    expect(sentTypes()).toContain(end === 'fails' ? 'ceremony-failed' : 'identity-proof')
  },
)

it("releases the profile's held downloads once per run, however often the prover asks [LIBID-BROWSER-029]", async () => {
  prove.mockImplementationOnce(async (context) => {
    context.releaseDownloads()
    context.releaseDownloads()
    return proofOf('x')
  })
  await startProver(proverInput('x'))
  const handler = connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')?.[1]
  handler(proveIdentity('x'))
  await vi.waitFor(() => expect(sentTypes()).toContain('identity-proof'))
  expect(releaseDownloads).toHaveBeenCalledExactlyOnceWith('x/1')
})

it("pauses the profile's downloads as often as the prover asks, but never after its run [LIBID-BROWSER-029]", async () => {
  prove.mockImplementationOnce(async (context) => {
    for (let i = 0; i < 2; i++) {
      context.pauseDownloads()
      context.releaseDownloads()
    }
    return proofOf('x')
  })
  await startProver(proverInput('x'))
  const handler = connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')?.[1]
  handler(proveIdentity('x'))
  await vi.waitFor(() => expect(sentTypes()).toContain('identity-proof'))
  const { pauseDownloads: late } = prove.mock.calls[0][0]
  await vi.waitFor(() => {
    pauseDownloads.mockClear()
    late()
    expect(pauseDownloads).not.toHaveBeenCalled()
  })
  expect(releaseDownloads.mock.calls).toEqual([['x/1'], ['x/1']])
})

const crs = {
  'crs-source': 'suffix',
  'crs-size': 4,
  'crs-reused-bytes': 2,
  'crs-fetch-bytes': 2,
  'crs-attempts': 1,
}
it.each([
  [
    { pending: 1, missing: 0, crs },
    { pending: 1, missing: 0, 'remaining-ms': 3000, ...crs },
  ],
  [
    { pending: 2, missing: 0 },
    { pending: 2, missing: 0, 'remaining-ms': 3000 },
  ],
  [
    { pending: 0, missing: 0 },
    { pending: 0, missing: 0, 'remaining-ms': 0 },
  ],
  [
    { pending: 1, missing: 0, took: 9000 },
    { pending: 1, missing: 0, 'remaining-ms': 3000, 'download-ms': 9000 },
  ],
  // A lost or failed retrieval leaves the wait and the download time unknown, never zero.
  [
    { pending: 0, missing: 2, took: 150 },
    { pending: 0, missing: 2 },
  ],
  [new Error('Missing controlling Service Worker'), undefined],
])(
  'reports downloads still running after proving began (%j) without delaying the proof [LIBID-BROWSER-029]',
  async (settled, attributes) => {
    const report = Promise.withResolvers<{ pending: number; missing: number }>()
    remainingDownloads.mockReturnValue(report.promise)
    const proof = Promise.withResolvers<Omit<IdentityProof, 'type'>>()
    prove.mockReturnValueOnce(proof.promise)
    let elapsed = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    await startProver(proverInput('github'))
    const handler = connection.on.mock.calls.find(([codec]) => codec.type === 'prove-identity')?.[1]
    handler(proveIdentity('github'))
    // Proving starts at once; the report only observes.
    await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
    expect(remainingDownloads).toHaveBeenCalledExactlyOnceWith('github/1', expect.any(AbortSignal))
    const signal = remainingDownloads.mock.calls[0][1] as AbortSignal
    expect(signal.aborted).toBe(false)
    elapsed = 4000
    if (settled instanceof Error) report.reject(settled)
    else report.resolve(settled)
    proof.resolve(proofOf('github'))
    await vi.waitFor(() => expect(sentTypes()).toContain('identity-proof'))
    expect(signal.aborted).toBe(true)
    const download = connection.sent.filter(
      (message) => 'event' in message && message.event === 'asset-download',
    )
    expect(download).toEqual(
      attributes
        ? [
            {
              type: 'event',
              event: 'asset-download',
              timestamp: performance.timeOrigin + 4000,
              instrumentation: { attributes },
            },
          ]
        : [],
    )
  },
)

it('claims the root worker concurrently with readiness when isolated and reports early claim failure once connected', async () => {
  connection = spiedConnection('pending')
  const claim = Promise.withResolvers<void>()
  claimRootWorker.mockReturnValueOnce(claim.promise)
  const run = startProver(proverInput())
  expect(claimRootWorker).toHaveBeenCalledOnce()
  claim.reject(new Error('Missing controlling Service Worker'))
  await Promise.resolve()
  await Promise.resolve()
  expect(connection.sent).toEqual([])
  expect(ui.stop).not.toHaveBeenCalled()
  connection.settle()
  await run
  expect(connection.sent).toEqual([
    {
      type: 'ceremony-failed',
      event: 'prover',
      message: 'Missing controlling Service Worker',
    },
  ])
  expect(ui.stop).toHaveBeenCalledOnce()
})

it('does not claim the root worker before readiness when not isolated', async () => {
  vi.stubGlobal('crossOriginIsolated', false)
  connection = spiedConnection('pending')
  const run = startProver(proverInput())
  await Promise.resolve()
  expect(claimRootWorker).not.toHaveBeenCalled()
  connection.settle()
  await run
  expect(claimRootWorker).not.toHaveBeenCalled()
  expect(connection.sent).toEqual([
    {
      type: 'ceremony-failed',
      event: 'prover',
      message: popupErrorMessages['isolation-unavailable'],
    },
  ])
  expect(ui.stop).toHaveBeenCalledOnce()
})

it('forwards a journaled stall while proving continues after a missing download [LIBID-BROWSER-029]', async () => {
  const worker = {}
  vi.stubGlobal('navigator', { serviceWorker: { controller: worker } })
  remainingDownloads.mockResolvedValueOnce({ pending: 1, missing: 1 })
  const attributes = {
    file: 'client.wasm',
    'bytes-held': 1024,
    'silent-ms': 30000,
    retry: 'succeeded' as const,
  }
  drainJournal.mockResolvedValueOnce([
    { event: 'asset-download-stall', operationId: 'op', timestamp: 7, attributes },
  ])
  const proof = Promise.withResolvers<Omit<IdentityProof, 'type'>>()
  prove.mockReturnValueOnce(proof.promise)
  await startProver(proverInput('x'))
  connection.receive(proveIdentity('x'))
  await vi.waitFor(() =>
    expect(connection.sent).toContainEqual({
      type: 'event',
      event: 'asset-download-stall',
      timestamp: 7,
      instrumentation: { operationId: 'op', attributes },
    }),
  )
  expect(drainJournal).toHaveBeenCalledExactlyOnceWith(worker, expect.any(AbortSignal))
  proof.resolve(proofOf('x'))
  await vi.waitFor(() => expect(sentTypes()).toContain('identity-proof'))
})

/** X's fragment from a Callback that began `ageMs` ago, or from one that doesn't say when. */
const xInput = (ageMs?: number) =>
  proverInput('x') + (ageMs === undefined ? '' : `&returnedAt=${Date.now() - ageMs}`)

/** The renewal the Prover page hands X's prover. */
async function renewalFor(fragment: string, platformId: PlatformId = 'x') {
  prove.mockReturnValueOnce(new Promise(() => {}))
  await startProver(fragment)
  connection.receive(proveIdentity(platformId))
  await vi.waitFor(() => expect(prove).toHaveBeenCalledOnce())
  return prove.mock.calls[0][0].renewal
}

it('offers no renewal without a Callback that says when it began, nor for a long-lived code', async () => {
  expect(await renewalFor(xInput())).toBeNull()
  prove.mockClear()
  connection = spiedConnection()
  expect(await renewalFor(`${proverInput('github')}&returnedAt=${Date.now()}`, 'github')).toBeNull()
})

it.each([
  ['the time since Callback began', 21_000, 0, false],
  ['the time since Callback began', 22_000, 0, true],
  ['its own running time, when the wall clock went back', -60_000, 22_000, true],
])('measures the age of a code by %s: %i ms, %i ms', async (_name, ageMs, running, needed) => {
  vi.spyOn(performance, 'now').mockReturnValue(running)
  vi.spyOn(Date, 'now').mockReturnValue(1_798_174_800_000)
  expect((await renewalFor(xInput(ageMs)))?.needed()).toBe(needed)
})

it.each(['accepted', 'denied'] as const)(
  'asks X again for the same request, and settles a second answer: %s',
  async (outcome) => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
    const opened = { opener: 'prover', location: { href: '' } }
    vi.stubGlobal('window', { close: vi.fn(), open: () => opened })
    const renewal = await renewalFor(xInput(40_000))
    const { signal } = prove.mock.calls[0][0]
    const code = renewal!.renew({
      setupStarted: performance.now(),
      ready: Promise.resolve(),
      signal,
    })
    const settled = Promise.allSettled([code])
    await vi.waitFor(() =>
      expect(ui.renewal).toMatchObject({ platform: 'X', site: 'app.test', shown: 'offered' }),
    )
    expect(pauseDownloads).not.toHaveBeenCalled()
    ui.renewal!.press()
    expect(pauseDownloads).toHaveBeenCalledExactlyOnceWith('x/1')
    const { request } = prove.mock.calls[0][0]
    const url = new URL(opened.location.href)
    const state = url.searchParams.get('state')!
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: request.clientId,
      redirect_uri: request.redirectUri,
      code_challenge: deriveCodeChallenge(request.codeVerifier!),
    })
    const query = outcome === 'accepted' ? '?code=second' : '?error=access_denied'
    const page = new FakeBroadcastChannel(`libid-renewal-${state.slice('v1.renew.'.length)}`)
    page.postMessage({
      type: 'renewed-return',
      oauthReturn: { query: `${query}&state=${state}`, fragment: '' },
      returnedAt: Date.now(),
      waitedMs: 0,
    })
    page.close()
    const [result] = await settled
    // The value stays between the Prover and the renewal page.
    expect(JSON.stringify(connection.sent)).not.toContain(state.slice('v1.renew.'.length))
    if (outcome === 'accepted') {
      expect(result).toMatchObject({ status: 'fulfilled', value: { credential: 'second' } })
      expect(sentTypes()).not.toContain('user-denied')
    } else {
      expect(result.status).toBe('rejected')
      expect(sentTypes().at(-1)).toBe('user-denied')
      expect(signal.aborted).toBe(true)
    }
  },
)

it('unwraps a @libid/popup continuity envelope before parsing Prover fields', async () => {
  const token = 'b'.repeat(64)
  const wrapped = `#!libid-popup-claim=${token}&${proverInput('github')}`
  await startProver(wrapped)
  expect(currentWindow).toHaveBeenCalledWith(wrapped, { scope: '/' })
  expect(accept).toHaveBeenCalledWith(
    currentWindow.mock.results[0].value,
    expect.objectContaining({
      connectionId: CEREMONY_ID,
      allowedApplicationOrigins: ['https://app.test'],
    }),
  )
  connection.receive(proveIdentity('github'))
  await vi.waitFor(() => expect(sentTypes()).toContain('identity-proof'))
})

it('still rejects malformed double-hash Prover fragments after unwrapping', async () => {
  await startProver(`##${proverInput('github')}`)
  expect(accept).not.toHaveBeenCalled()
  expect(ui.failures).toEqual([messages.returnToApplication('Invalid navigation fields')])
})
