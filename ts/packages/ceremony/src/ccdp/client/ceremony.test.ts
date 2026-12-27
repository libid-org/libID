import type { LedgerId } from '@libid/ledger'
import { type Message, type MessageType, PopupError } from '@libid/popup'
import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest'
import { CeremonyError } from '../../errors.js'
import type { CeremonyEvent, StageEvent } from '../../events.js'
import { identityNodes } from '../../identity.js'
import { LIBID_RS_ATTESTED_DATA } from '../../notary/fixtures/libid-rs.js'
import { deriveAuthorizationDigest, deriveCodeChallenge } from '../../platforms/authorization.js'
import { buildGooglePublicInputs } from '../../platforms/google/1/validation.js'
import {
  type Identity,
  type PlatformId,
  platforms,
  type SupportedCeremonyVersion,
  supportedPlatforms,
} from '../../platforms/index.js'
import { buildTelegramPublicInputs } from '../../platforms/telegram/1/validation.js'
import { b64urlDecode, b64urlEncode } from '../../primitives.js'
import {
  BRIDGE,
  CEREMONY_ID,
  ccdpClient,
  fixtures,
  platformConfig,
  testnet,
} from '../../testing/index.js'
import { CeremonyFailed, EventMessage, IdentityProof, UserDenied } from '../index.js'
import { messages, popupErrorMessages } from '../uiMessages.js'
import type { CCDPClient } from './client.js'
import { cool, warmAge } from './warm.js'

// Node has no document, so the frame itself is never made here: these only watch the calls.
vi.mock('./warm.js', async (original) => {
  const actual = await original<typeof import('./warm.js')>()
  return {
    ...actual,
    cool: vi.fn(actual.cool),
    warmAge: vi.fn(actual.warmAge),
  }
})

type Spied = FakeConnection & Record<'send' | 'navigate' | 'navigateAway' | 'close', Mock>

/** The shared connection double, with spies on the outbound calls tests count or replace. */
function spiedConnection(): Spied {
  const connection = fakeConnection({ connectionId: CEREMONY_ID, peerOrigin: 'https://ccdp.test' })
  for (const method of ['send', 'navigate', 'navigateAway', 'close'] as const)
    vi.spyOn(connection, method)
  opened.push(connection as Spied)
  return connection as Spied
}

const opened: Spied[] = []

// A run holds its ID, for every client, until its connection ends; none outlives its test.
afterEach(async () => {
  for (const connection of opened.splice(0)) await connection.close()
})

const id = CEREMONY_ID

/** Client derives the fixed callback from the Bridge origin. */
const redirectUri = `${BRIDGE}/auth/callback`

const wireConfig = {
  ccdpOrigin: 'https://ccdp.test',
  platforms: { google: { clientId: 'client' } },
}

/** A client whose Bridge record configures `platformId` alone, with its fixture registration. */
const clientFor = (platformId: PlatformId) =>
  ccdpClient({ ...wireConfig, platforms: { [platformId]: platformConfig(platformId) } })

/** A run on a fresh spied connection and client: Google version 1, transaction data [1, 2] by default. */
async function setup<P extends PlatformId = 'google'>({
  client,
  connection = spiedConnection(),
  platformId = 'google' as P,
  ledgerId = testnet,
  transactionData = new Uint8Array([1, 2]),
  version,
}: {
  client?: CCDPClient
  connection?: Spied
  platformId?: P
  ledgerId?: LedgerId
  transactionData?: Uint8Array
  version?: SupportedCeremonyVersion<P>
} = {}) {
  const ceremony = (client ?? (await ccdpClient(wireConfig))).new(
    connection,
    platformId,
    ledgerId,
    new Uint8Array(32),
    transactionData,
    version,
  )
  return { connection, ceremony, data: transactionData }
}

/** A CCDP event message, as the CCDP documents send readiness and observations. */
const event = (event: string, phase?: 'started' | 'finished', timestamp = 1) => ({
  type: 'event',
  event,
  ...(phase ? { phase } : {}),
  timestamp,
})

/** Prefetch readiness releases the authorization navigation. */
const prefetched = (connection: FakeConnection) =>
  connection.receive(event('prefetch-dispatch', 'finished', 1))

/** Prefetch, then Prover readiness, which releases the ProveIdentity request. */
function reachProving(connection: FakeConnection) {
  prefetched(connection)
  connection.receive(event('prover', 'started', 3))
}

/** The provider authorization URL: the run's one navigation away from the CCDP. */
function authorizationUrl(connection: FakeConnection) {
  const away = connection.navigations.filter((navigation) => navigation.away)
  expect(away).toHaveLength(1)
  return new URL(away[0].url)
}

/** The nonce a provider must carry for a run over `transactionData`. */
const expectedNonce = (
  authorizationNonce: Uint8Array,
  transactionData: Uint8Array,
  platformCeremonyVersion = 1,
) =>
  b64urlEncode(
    deriveAuthorizationDigest({
      operationDomain: new Uint8Array(32),
      transactionData,
      platformCeremonyVersion,
      authorizationNonce,
    }),
  )

const inbound: MessageType<Message>[] = [EventMessage, IdentityProof, UserDenied, CeremonyFailed]

/** The CCDP message types with a handler on `connection`, probed through its one-handler rule. */
const registered = (connection: FakeConnection) =>
  inbound
    .filter((type) => {
      try {
        connection.on(type, () => {})()
        return false
      } catch {
        return true
      }
    })
    .map(({ type }) => type)

const identity = {
  platformId: 'google' as const,
  oauthClientId: 'client',
  userId: '123456789012345678901',
  userName: 'a@b.c',
}

/** The digest the last authorization request carried as its nonce. */
function navigatedDigest(connection: FakeConnection) {
  const url = connection.navigations.filter((navigation) => navigation.away).at(-1)?.url
  return url ? b64urlDecode(new URL(url).searchParams.get('nonce')!)! : new Uint8Array(32)
}

function proofFor(connection: FakeConnection, claimed: Identity<'google'> = identity) {
  const digest = navigatedDigest(connection)
  const fields = { tokenExpiresAt: 42, signingKeyModulus: new Uint8Array(256) }
  return {
    identityProof: new Uint8Array([1]),
    ...fields,
    publicInputs: buildGooglePublicInputs(digest, claimed, fields),
  }
}

function telegramProofFor(connection: FakeConnection, claimed: Identity<'telegram'>) {
  const fields = { tokenIssuedAt: 42, signingKeyModulus: new Uint8Array(256) }
  return {
    identityProof: new Uint8Array([1]),
    ...fields,
    publicInputs: buildTelegramPublicInputs(navigatedDigest(connection), claimed, fields),
  }
}

describe('Client [LIBID-MOD-014] [LIBID-OAUTH-021] [LIBID-PROVER-021]', () => {
  it('uses distinct origins and frozen input; never receives raw OAuth return [TEST-CCDP-01] [LIBID-MOD-018] [LIBID-OAUTH-016] [LIBID-OAUTH-027] [LIBID-BROWSER-020]', async () => {
    const { connection: c, ceremony, data } = await setup()
    const events: string[] = []
    ceremony.onEvent((e) => events.push(e.status === 'active' ? `${e.event}.${e.phase}` : e.status))
    data[0] = 9
    const pending = ceremony.proveUserIdentity()
    const [prefetch] = c.navigations
    expect(prefetch).toMatchObject({ url: 'https://ccdp.test/ccdp/v1/prefetch', away: false })
    expect(`${prefetch.url}#${prefetch.fragment}`).toBe(ceremony.launchUrl)
    prefetched(c)
    expect(c.navigations.map((navigation) => navigation.away)).toEqual([false, true])
    c.receive(event('prover', 'started', 3))
    expect(c.sent).toEqual([
      {
        type: 'prove-identity',
        platformId: 'google',
        platformCeremonyVersion: 1,
        clientId: 'client',
        redirectUri,
        codeVerifier: null,
        notaryAddress: testnet.notaryAddress(),
      },
    ])
    c.receive({ type: 'identity-proof', identity, proof: proofFor(c) })
    const result = await pending
    if (result.status !== 'accepted') throw new Error('Expected accepted')
    expect(result.identity).toEqual({ ...identity, ...identityNodes(identity) })
    expect(Object.keys(result.oauthProof)).toEqual([
      'platformCeremonyVersion',
      'authorizationNonce',
      'authorizationDigest',
      'proof',
      'expiresAt',
    ])
    expect(result.oauthProof.expiresAt).toBe(42)
    expect(result.oauthProof.authorizationDigest).toEqual(
      deriveAuthorizationDigest({
        operationDomain: new Uint8Array(32),
        transactionData: new Uint8Array([1, 2]),
        platformCeremonyVersion: 1,
        authorizationNonce: result.oauthProof.authorizationNonce,
      }),
    )
    expect(result.oauthProof.authorizationDigest).toHaveLength(32)
    const authorization = authorizationUrl(c)
    expect(authorization.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(authorization.searchParams.get('nonce')).toBe(
      expectedNonce(result.oauthProof.authorizationNonce, new Uint8Array([1, 2])),
    )
    expect(result.oauthProof.proof.identityProof).toEqual(new Uint8Array([1]))
    const lifecycle = [
      'prefetch-dispatch.started',
      'prefetch-dispatch.finished',
      'authorization.started',
      'prover.started',
      'completed',
    ]
    expect(events).toEqual(lifecycle)
    expect(c.close).not.toHaveBeenCalled()
    c.receive({ type: 'identity-proof', identity, proof: proofFor(c) })
    expect(events).toEqual(lifecycle)
    await expect(ceremony.proveUserIdentity()).rejects.toThrow('one-shot')
  })
  it('closing the connection wins over late delivery without a CCDP cancel [LIBID-OAUTH-024] [LIBID-OAUTH-025] [LIBID-BROWSER-018]', async () => {
    const { connection: c, ceremony } = await setup()
    const rejection = expect(ceremony.proveUserIdentity()).rejects.toBeInstanceOf(CeremonyError)
    await c.close()
    c.receive({ type: 'identity-proof', identity, proof: proofFor(c) })
    await rejection
    expect(c.close).toHaveBeenCalledOnce()
    expect(c.sent).toEqual([])
  })
  it('protocol CeremonyFailed remains a failure even with cancellation-like text [LIBID-OAUTH-022]', async () => {
    const { connection, ceremony } = await setup()
    const events: CeremonyEvent[] = []
    ceremony.onEvent((event) => events.push(event))
    const result = ceremony.proveUserIdentity()
    connection.receive({
      type: 'ceremony-failed',
      event: 'authorization',
      message: 'Ceremony canceled',
    })
    await expect(result).rejects.toBeInstanceOf(CeremonyError)
    expect(events.at(-1)).toMatchObject({ status: 'failed', event: 'authorization' })
  })
  it.each([
    {
      name: 'an expired authorization',
      reason: 'authorization-expired',
      expected: 'authorization-expired',
    },
    { name: 'another refusal', reason: undefined, expected: undefined },
  ])('exposes the reason a platform-refusal reported for $name', async ({ reason, expected }) => {
    const { connection, ceremony } = await setup()
    const result = ceremony.proveUserIdentity()
    reachProving(connection)
    connection.receive({
      type: 'event',
      event: 'platform-refusal',
      timestamp: 1,
      instrumentation: {
        attributes: { operation: 'token-fetch', status: 400, ...(reason && { reason }) },
      },
    })
    connection.receive({
      type: 'ceremony-failed',
      event: 'token-fetch',
      message: 'X did not accept the sign-in',
    })
    const failure = await result.catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CeremonyError)
    expect((failure as CeremonyError).reason).toBe(expected)
  })
  it('keeps the reason off a failure of another operation', async () => {
    const { connection, ceremony } = await setup()
    const result = ceremony.proveUserIdentity()
    reachProving(connection)
    connection.receive({
      type: 'event',
      event: 'platform-refusal',
      timestamp: 1,
      instrumentation: {
        attributes: { operation: 'token-fetch', reason: 'authorization-expired' },
      },
    })
    connection.receive({ type: 'ceremony-failed', event: 'identity-fetch', message: 'Failed' })
    const failure = await result.catch((error: unknown) => error)
    expect((failure as CeremonyError).reason).toBeUndefined()
  })
  it.each(['before proving', 'from the Bridge'] as const)(
    'ignores platform-refusal authorization-expired %s',
    async (when) => {
      const { connection, ceremony } = await setup()
      const result = ceremony.proveUserIdentity()
      if (when === 'from the Bridge') {
        reachProving(connection)
        connection.peerOrigin = BRIDGE
      }
      connection.receive({
        type: 'event',
        event: 'platform-refusal',
        timestamp: 1,
        instrumentation: {
          attributes: { operation: 'token-fetch', reason: 'authorization-expired' },
        },
      })
      connection.receive({
        type: 'ceremony-failed',
        event: 'token-fetch',
        message: 'Failed',
      })
      const failure = await result.catch((error: unknown) => error)
      expect((failure as CeremonyError).reason).toBeUndefined()
    },
  )
  const prefetchReady = event('prefetch-dispatch', 'finished')
  const ready = [prefetchReady, event('prover', 'started', 3)]
  const preparing = event('zk-proof-preparation', 'started', 4)
  it.each([
    { name: 'Prover before Prefetch', at: 'prefetch-dispatch', messages: [ready[1]] },
    {
      name: 'unfinished Prefetch',
      at: 'prefetch-dispatch',
      messages: [event('prefetch-dispatch', 'started')],
    },
    { name: 'repeated Prefetch', at: 'authorization', messages: [prefetchReady, prefetchReady] },
    {
      name: 'unfinished authorization',
      at: 'authorization',
      messages: [prefetchReady, event('authorization', 'started', 2)],
    },
    {
      name: 'finished Prover readiness',
      at: 'authorization',
      messages: [prefetchReady, event('prover', 'finished', 3)],
    },
    { name: 'proof work before Prover', at: 'authorization', messages: [prefetchReady, preparing] },
    {
      name: 'denial before Prover',
      at: 'authorization',
      messages: [prefetchReady, { type: 'user-denied' }],
    },
    {
      name: 'proof before Prover',
      at: 'authorization',
      messages: [
        prefetchReady,
        { type: 'identity-proof', identity, proof: proofFor(fakeConnection()) },
      ],
    },
    {
      name: 'fallback after Prover',
      at: 'prover',
      messages: [...ready, event('prover-fallback', undefined, 4)],
    },
    {
      name: 'another platform operation',
      at: 'prover',
      messages: [...ready, event('token-fetch', 'started', 4)],
    },
    { name: 'repeated core occurrence', at: 'prover', messages: [...ready, preparing, preparing] },
    {
      name: 'core finish before start',
      at: 'prover',
      messages: [...ready, event('zk-proof-generation', 'finished', 4)],
    },
    {
      name: 'denial after proof work',
      at: 'prover',
      messages: [...ready, preparing, { type: 'user-denied' }],
    },
  ])('rejects invalid predecessors: $name [TEST-CCDP-05]', async ({ at, messages }) => {
    const { connection: c, ceremony } = await setup()
    const pending = ceremony.proveUserIdentity()
    for (const message of messages) c.receive(message)
    await expect(pending).rejects.toMatchObject({
      name: 'CeremonyError',
      event: at,
      message: expect.stringContaining('sequence'),
    })
  })
  it('denial resolves only after start; observer failure is inert [TEST-CCDP-07] [LIBID-BROWSER-018]', async () => {
    const { connection: c, ceremony } = await setup()
    ceremony.onEvent(() => {
      throw new Error('observer')
    })
    const pending = ceremony.proveUserIdentity()
    reachProving(c)
    c.receive({ type: 'user-denied' })
    await expect(pending).resolves.toEqual({ status: 'denied' })
  })
  it('rejects setup failures without leaking handlers or connection ownership [LIBID-BROWSER-002]', async () => {
    const { connection: c, ceremony } = await setup()
    const release = c.on(EventMessage, () => {})
    await expect(ceremony.proveUserIdentity()).rejects.toThrow('initialize')
    expect(registered(c)).toEqual(['event'])
    release()
    const result = (
      await setup({ connection: c, transactionData: new Uint8Array() })
    ).ceremony.proveUserIdentity()
    expect(registered(c)).toEqual(['event', 'identity-proof', 'user-denied', 'ceremony-failed'])
    const rejection = expect(result).rejects.toMatchObject({
      name: 'CeremonyError',
      status: 'closed',
    })
    await c.close()
    await rejection
  })
})

it('rejects a duplicate live ID without coercing boxed strings [KIT-008]', async () => {
  const client = await ccdpClient(wireConfig)
  const { connection, ceremony: first } = await setup({ client })
  await expect(setup({ client })).rejects.toThrow('already live')
  // A connection constructed elsewhere may carry a boxed ID; only a string UUID runs.
  const boxed = Object.assign(spiedConnection(), { connectionId: Object(id) as string })
  expect(() => client.new(boxed, 'google', testnet, new Uint8Array(32), new Uint8Array())).toThrow(
    'Invalid ceremony selection',
  )
  const rejected = expect(first.proveUserIdentity()).rejects.toBeInstanceOf(CeremonyError)
  await connection.close()
  await rejected
  await expect(setup({ client, connection })).resolves.toBeDefined()
})

it.each(supportedPlatforms)(
  'snapshots ledger routing once for %s [LIBID-MOD-014/015] [LIBID-OAUTH-003] [LIBID-OAUTH-016]',
  async (platformId) => {
    const { pkce } = platforms[platformId].versions[1]
    const domain = new Uint8Array(32)
    const data = new Uint8Array([1, 2])
    const ledger = {
      notaryAddress: vi.fn(() => 'https://local-notary.test:8443'),
    }
    const connection = spiedConnection()
    const ceremony = (await clientFor(platformId)).new(connection, platformId, ledger, domain, data)
    expect(ledger.notaryAddress).toHaveBeenCalledOnce()
    domain.fill(9)
    data.fill(9)
    ledger.notaryAddress.mockImplementation(() => {
      throw new Error('must not reread')
    })
    const pending = ceremony.proveUserIdentity()
    connection.receive({
      type: 'event',
      event: 'prefetch-dispatch',
      phase: 'finished',
      timestamp: 1,
    })
    const authorization = new URL(connection.navigateAway.mock.calls[0][0])
    connection.receive({ type: 'event', event: 'prover', phase: 'started', timestamp: 3 })
    const message = connection.send.mock.calls[0][0]
    expect(message.notaryAddress).toBe('https://local-notary.test:8443')
    if (!pkce) {
      expect(message.codeVerifier).toBeNull()
      expect(authorization.searchParams.has('code_challenge')).toBe(false)
    } else {
      expect(message.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(authorization.searchParams.get('code_challenge')).toBe(
        deriveCodeChallenge(message.codeVerifier),
      )
    }
    for (const key of ['ledgerId', 'chainId', 'isTestnet']) expect(message).not.toHaveProperty(key)
    // Every platform delivers an accepted result bound to the retained client digest.
    const { identity: claimed, proverKind } = fixtures[platformId]
    const attestation = {
      attestedData: LIBID_RS_ATTESTED_DATA.slice(),
      signature: new Uint8Array(65),
    }
    connection.receive({
      type: 'identity-proof',
      identity: claimed,
      proof:
        claimed.platformId === 'google'
          ? proofFor(connection, claimed)
          : claimed.platformId === 'telegram'
            ? telegramProofFor(connection, claimed)
            : {
                bearerLinkProof: new Uint8Array([1]),
                tokenAttestation: attestation,
                identityAttestation: attestation,
              },
    })
    const result = await pending
    if (result.status !== 'accepted') throw new Error('Expected proof')
    const expectedDigest = deriveAuthorizationDigest({
      operationDomain: new Uint8Array(32),
      transactionData: new Uint8Array([1, 2]),
      platformCeremonyVersion: 1,
      authorizationNonce: result.oauthProof.authorizationNonce,
    })
    expect(result.oauthProof.authorizationDigest).toEqual(expectedDigest)
    expect(authorization.searchParams.get('nonce')).toBe(
      proverKind === 'oidc' ? b64urlEncode(expectedDigest) : null,
    )
  },
)

it('rejects a missing ledger before OAuth [LIBID-MOD-014] [LIBID-OAUTH-003]', async () => {
  const connection = spiedConnection()
  const client = await ccdpClient(wireConfig)
  for (const ledger of [null, undefined, 1, {}])
    expect(() =>
      client.new(connection, 'google', ledger as LedgerId, new Uint8Array(32), new Uint8Array()),
    ).toThrow()
  expect(connection.navigate).not.toHaveBeenCalled()
})

it.each(supportedPlatforms)(
  'rejects invalid notary addresses before OAuth for %s [LIBID-OAUTH-021]',
  async (platformId) => {
    const connection = spiedConnection()
    const client = await clientFor(platformId)
    for (const method of [
      undefined,
      1,
      () => {
        throw new Error('address failure')
      },
      ...[
        null,
        1,
        '',
        'http://notary.test',
        'https://notary.test/',
        'https://notary.test/path',
        'https://user@notary.test',
        'https://notary.test?x=1',
        'https://notary.test#x',
        'https://NOTARY.test',
        'https://notary.test:443',
      ].map((value) => () => value),
    ])
      expect(() =>
        client.new(
          connection,
          platformId,
          { notaryAddress: method } as LedgerId,
          new Uint8Array(32),
          new Uint8Array(),
        ),
      ).toThrow()
    expect(connection.navigate).not.toHaveBeenCalled()
    expect(connection.send).not.toHaveBeenCalled()
  },
)

it.each([
  { ...identity, platformId: 'x' },
  { ...identity, oauthClientId: 'other-client' },
  { ...identity, userId: '1'.repeat(32) },
])('rejects a profile or client identity mismatch [LIBID-OAUTH-022]', async (identity) => {
  const { connection, ceremony } = await setup()
  const result = ceremony.proveUserIdentity()
  reachProving(connection)
  connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) })
  // Result validation keeps its own text; only ordering violations are sequence errors.
  await expect(result).rejects.toMatchObject({
    name: 'CeremonyError',
    event: 'prover',
    message: expect.not.stringContaining('sequence'),
  })
})

it('rejects a Google proof bound to another authorization before resolving or announcing success [LIBID-OAUTH-014]', async () => {
  const { connection, ceremony } = await setup()
  const statuses: string[] = []
  ceremony.onEvent((event) => statuses.push(event.status))
  const result = ceremony.proveUserIdentity()
  reachProving(connection)
  // Every other binding mismatch is the platform's conformance matrix.
  const { proof } = fixtures.google.rejectedBinding['authorization digest']({
    identity,
    proof: proofFor(connection),
  })
  connection.receive({ type: 'identity-proof', identity, proof })
  await expect(result).rejects.toMatchObject({
    name: 'CeremonyError',
    event: 'prover',
    message: 'Google public input mismatch',
  })
  expect(statuses.filter((status) => status !== 'active')).toEqual(['failed'])
})

it('keeps transport failure text instead of reporting it as an invalid sequence', async () => {
  const { connection, ceremony } = await setup()
  connection.send.mockImplementation(() => {
    throw new PopupError('send-unavailable')
  })
  const result = ceremony.proveUserIdentity()
  reachProving(connection)
  await expect(result).rejects.toMatchObject({
    event: 'prover',
    message: popupErrorMessages['send-unavailable'],
    cause: expect.any(PopupError),
  })
})

it('keeps the Prefetch navigation error like the authorization navigation error', async () => {
  const { connection, ceremony } = await setup()
  connection.navigate.mockRejectedValueOnce(new PopupError('keep-failed'))
  await expect(ceremony.proveUserIdentity()).rejects.toMatchObject({
    event: 'prefetch-dispatch',
    message: popupErrorMessages['keep-failed'],
  })
})

describe('a window lost before or during authorization [LIBID-BROWSER-031]', () => {
  // The agreed wording, written out. X's login page isolates the window from a browser signed out
  // of x.com.
  const lostText = {
    x: 'The X window closed or lost its connection. If X asked you to log in, log in to X in this browser first, then try again.',
    google: 'The Google window closed before you finished. Try again.',
    github: 'The GitHub window closed before you finished. Try again.',
    telegram: 'The Telegram window closed before you finished. Try again.',
  } satisfies Record<PlatformId, string>
  // Before Prefetch readiness the window has not reached the platform's login.
  const earlyText = { ...lostText, x: 'The X window closed before you finished. Try again.' }

  const lost = { outcome: 'failed', code: 'popup-unavailable' } as const
  const fromLoss = { name: 'PopupError', code: 'popup-unavailable' }

  /** A run on `platformId`, started. */
  async function started(platformId: PlatformId) {
    const { connection, ceremony } = await setup({
      client: await clientFor(platformId),
      platformId,
    })
    const stages: StageEvent[] = []
    ceremony.onStage((stage) => void stages.push(stage))
    return { connection, stages, result: ceremony.proveUserIdentity() }
  }

  it.each(supportedPlatforms)('names %s, and what to do', async (platformId) => {
    const { connection, stages, result } = await started(platformId)
    prefetched(connection)
    connection.end(lost)
    const message = lostText[platformId]
    await expect(result).rejects.toMatchObject({
      name: 'CeremonyError',
      status: 'failed',
      event: 'authorization',
      message,
      cause: fromLoss,
    })
    expect(stages.at(-1)).toMatchObject({ status: 'failed', stage: 'authorization', message })
  })

  it('names the platform when the authorization navigation finds the window lost', async () => {
    const { connection, result } = await started('x')
    connection.navigateAway.mockRejectedValueOnce(new PopupError('popup-unavailable'))
    prefetched(connection)
    await expect(result).rejects.toMatchObject({
      event: 'authorization',
      message: lostText.x,
      cause: fromLoss,
    })
  })

  it.each(supportedPlatforms)(
    'names %s, without the login advice, for a window lost before Prefetch is ready',
    async (platformId) => {
      const { connection, result } = await started(platformId)
      connection.end(lost)
      await expect(result).rejects.toMatchObject({
        event: 'prefetch-dispatch',
        message: earlyText[platformId],
        cause: fromLoss,
      })
    },
  )

  it('names the platform when the Prefetch navigation finds the window lost', async () => {
    const { connection, ceremony } = await setup({ client: await clientFor('x'), platformId: 'x' })
    connection.navigate.mockRejectedValueOnce(new PopupError('popup-unavailable'))
    await expect(ceremony.proveUserIdentity()).rejects.toMatchObject({
      event: 'prefetch-dispatch',
      message: earlyText.x,
      cause: fromLoss,
    })
  })

  it.each([
    [
      'once Callback forwarded the return',
      'prover',
      (connection: FakeConnection) => {
        prefetched(connection)
        connection.peerOrigin = BRIDGE
        connection.receive(event('authorization', 'finished', 2))
      },
    ],
    ['while proving', 'prover', reachProving],
  ])('keeps the transport text for a window lost %s', async (_name, blamed, reach) => {
    const { connection, result } = await started('x')
    reach(connection)
    connection.end(lost)
    await expect(result).rejects.toMatchObject({
      event: blamed,
      message: popupErrorMessages['popup-unavailable'],
      cause: fromLoss,
    })
  })

  it('keeps the transport text for any other popup failure during authorization', async () => {
    const { connection, result } = await started('x')
    prefetched(connection)
    connection.end({ outcome: 'failed', code: 'popup-unsupported' })
    await expect(result).rejects.toMatchObject({
      event: 'authorization',
      message: popupErrorMessages['popup-unsupported'],
      cause: { name: 'PopupError', code: 'popup-unsupported' },
    })
  })
})

// Compile-only API checks: rejected forms must remain rejected by TypeScript.
function checkCreationTypes(client: CCDPClient) {
  const conn = spiedConnection()
  const ledger = testnet
  const bytes = new Uint8Array(32)
  // @ts-expect-error Former object form is not supported.
  client.new(id, {
    connection: conn,
    ledgerId: ledger,
    platformId: 'google',
    operationDomain: bytes,
    transactionData: bytes,
  })
  // @ts-expect-error Missing transaction data.
  client.new(conn, 'google', ledger, bytes)
  // @ts-expect-error The ceremony ID comes from the connection, not an argument.
  client.new(conn, id, 'google', ledger, bytes, bytes)
  void client
    .new(conn, 'google', ledger, bytes, bytes)
    .proveUserIdentity()
    .then((result) => {
      if (result.status !== 'accepted') return
      const platform: 'google' = result.identity.platformId
      const proof: Uint8Array = result.oauthProof.proof.identityProof
      // @ts-expect-error Retained operation inputs are not returned in OAuthProof.
      result.oauthProof.transactionData // oxlint-disable-line no-unused-expressions -- type-level assertion
      // @ts-expect-error Identity is not embedded in the platform proof.
      result.oauthProof.proof.identity // oxlint-disable-line no-unused-expressions -- type-level assertion
      return { platform, proof }
    })
}

void checkCreationTypes

it('preserves opaque failure text and operation context for the application', async () => {
  const { connection, ceremony } = await setup()
  const result = ceremony.proveUserIdentity()
  connection.receive({
    type: 'ceremony-failed',
    event: 'authorization',
    message: 'Invalid OAuth return or provider authorization error.',
  })
  await expect(result).rejects.toMatchObject({
    name: 'CeremonyError',
    event: 'authorization',
    message: 'Invalid OAuth return or provider authorization error.',
  })
})

it.each(supportedPlatforms)(
  'projects %s stages without delaying or summing overlapping work [LIBID-BROWSER-007]',
  async (platformId) => {
    const notarized = fixtures[platformId].proverKind === 'notarized'
    const c = spiedConnection()
    const ceremony = (await clientFor(platformId)).new(
      c,
      platformId,
      testnet,
      new Uint8Array(32),
      new Uint8Array(),
    )
    const stages: string[] = []
    const events: CeremonyEvent[] = []
    ceremony.onStage((e) => {
      if (e.status === 'active') stages.push(e.stage)
    })
    ceremony.onEvent((e) => events.push(e))
    const result = ceremony.proveUserIdentity()
    const emit = (event: string, phase: 'started' | 'finished', timestamp = 10) =>
      c.receive({ type: 'event', event, phase, timestamp })
    emit('prefetch-dispatch', 'finished')
    c.peerOrigin = BRIDGE
    emit('authorization', 'finished', 20)
    c.peerOrigin = wireConfig.ccdpOrigin
    emit('prover', 'started', 30)
    emit('zk-proof-preparation', 'started', 40)
    if (notarized) emit('token-fetch', 'started', 50)
    emit('zk-proof-generation', 'started', 60)
    emit('zk-proof-preparation', 'finished', 70)
    emit('zk-proof-generation', 'finished', 80)
    expect(events.at(-1)).toMatchObject({
      event: 'zk-proof-generation',
      status: 'active',
      timestamp: 80,
    })
    expect(stages).toEqual([
      'preparation',
      'authorization',
      'proof-preparation',
      ...(notarized ? ['notarization'] : []),
      'zk-proving',
    ])
    const rejection = expect(result).rejects.toMatchObject({ name: 'CeremonyError' })
    await c.close()
    await rejection
    expect(events.at(-1)).toMatchObject({ status: 'closed' })
    expect(
      events.some(
        (e) => 'event' in e && e.event === 'prover' && 'phase' in e && e.phase === 'finished',
      ),
    ).toBe(false)
  },
)

it.each(['success', 'denied', 'failed', 'closed', 'invalid-result', 'setup'] as const)(
  'finishes exactly once for %s, before settling the promise [LIBID-BROWSER-008] [LIBID-OAUTH-029]',
  async (outcome) => {
    const { ceremony, connection } = await setup()
    const finish = {
      success: () =>
        connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) }),
      'invalid-result': () => connection.receive({ type: 'identity-proof', identity, proof: {} }),
      denied: () => connection.receive({ type: 'user-denied' }),
      closed: () => connection.close(),
      failed: () =>
        connection.receive({
          type: 'ceremony-failed',
          event: 'zk-proof-generation',
          message: 'Proof engine failed.',
        }),
    }
    const status = {
      success: 'completed',
      'invalid-result': 'failed',
      setup: 'failed',
      denied: 'denied',
      closed: 'closed',
      failed: 'failed',
    }[outcome]
    if (outcome === 'setup') connection.on(EventMessage, () => {})
    const events: CeremonyEvent[] = []
    let settled = false
    const settledAtFinish: boolean[] = []
    ceremony.onEvent((event) => {
      events.push(event)
      if (event.status !== 'active') {
        settledAtFinish.push(settled)
        // Observer reentry must not turn a success into cancellation or emit twice.
        void connection.close()
      }
    })
    const result = ceremony.proveUserIdentity().then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    if (outcome !== 'setup') {
      reachProving(connection)
      await finish[outcome]()
    }
    await result
    await connection.close()
    connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) })
    await connection.close()
    expect(events.filter((e) => e.status !== 'active')).toEqual([
      expect.objectContaining({ status }),
    ])
    expect(events.at(-1)?.status).not.toBe('active')
    expect(settledAtFinish).toEqual([false])
    if (outcome === 'failed') expect(events.at(-1)).toMatchObject({ event: 'zk-proof-generation' })
  },
)

it.each(['same task', 'next task'] as const)(
  "settles a proof completed before the Prover's departure that follows it in the %s [LIBID-BROWSER-032]",
  async (when) => {
    const { ceremony, connection } = await setup()
    const events: CeremonyEvent[] = []
    ceremony.onEvent((event) => events.push(event))
    const result = ceremony.proveUserIdentity()
    reachProving(connection)
    connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) })
    // The Prover closes itself after sending: its departure ends the connection closed.
    if (when === 'next task') await new Promise((resolve) => setTimeout(resolve, 0))
    connection.end({ outcome: 'closed' })
    await expect(result).resolves.toMatchObject({ identity })
    expect(events.filter((e) => e.status !== 'active')).toEqual([
      expect.objectContaining({ event: 'prover', phase: 'finished', status: 'completed' }),
    ])
  },
)

it('closure terminates the feed and late messages cannot revive it [TEST-CCDP-08] [LIBID-OAUTH-024] [LIBID-OAUTH-025] [LIBID-BROWSER-009] [LIBID-BROWSER-022]', async () => {
  const { ceremony, connection } = await setup()
  const events: CeremonyEvent[] = []
  ceremony.onEvent((event) => events.push(event))
  const result = ceremony.proveUserIdentity()
  const rejection = expect(result).rejects.toBeInstanceOf(CeremonyError)
  await connection.close()
  await rejection
  const count = events.length
  const late = vi.fn()
  const unsubscribe = [ceremony.onEvent(late), ceremony.onStage(late)]
  connection.receive(event('prover', 'started', 2))
  connection.receive({ type: 'user-denied' })
  connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) })
  expect(events).toHaveLength(count)
  expect(events.at(-1)).toMatchObject({ status: 'closed' })
  expect(late).not.toHaveBeenCalled()
  for (const off of unsubscribe) off()
  expect(connection.sent).toEqual([])
})

it('only core readiness events advance the protocol; preserves occurrence times [LIBID-BROWSER-006] [TEST-CCDP-06] [LIBID-OAUTH-028] [LIBID-BROWSER-030]', async () => {
  const { ceremony, connection: c } = await setup()
  const events: CeremonyEvent[] = []
  ceremony.onEvent((e) => events.push(e))
  const result = ceremony.proveUserIdentity()
  c.receive(event('extension-ready'))
  expect(c.navigateAway).not.toHaveBeenCalled()
  c.receive(event('prefetch-dispatch', 'finished', 2))
  c.peerOrigin = BRIDGE
  c.receive(event('authorization', 'finished', 3))
  c.peerOrigin = wireConfig.ccdpOrigin
  c.receive(event('prover-fallback', undefined, 4))
  expect(c.sent).toEqual([])
  c.receive(event('prover', 'started', 7))
  c.receive({ type: 'user-denied' })
  await expect(result).resolves.toEqual({ status: 'denied' })
  expect(events).toContainEqual({ event: 'prover-fallback', timestamp: 4, status: 'active' })
  expect(events).toContainEqual({
    event: 'prover',
    phase: 'started',
    timestamp: 7,
    status: 'active',
  })
  const count = events.length
  c.receive(event('late', undefined, 9))
  expect(events).toHaveLength(count)
})

it.each([
  ['Prefetch', event('prefetch-dispatch', 'finished')],
  ['Prover', event('prover', 'started', 3)],
])('accepts %s readiness only from the CCDP, never the Bridge', async (document, readiness) => {
  const { ceremony, connection } = await setup()
  const result = ceremony.proveUserIdentity()
  if (document === 'Prover') prefetched(connection)
  connection.peerOrigin = 'https://bridge.test'
  connection.receive(readiness)
  await expect(result).rejects.toThrow('Message from outside the CCDP')
  expect(connection.sent).toEqual([])
})

it.each([
  ['a proof', (c: FakeConnection) => ({ type: 'identity-proof', identity, proof: proofFor(c) })],
  ['a denial', () => ({ type: 'user-denied' })],
])('accepts %s only from the CCDP, never the Bridge', async (_name, message) => {
  const { ceremony, connection } = await setup()
  const result = ceremony.proveUserIdentity()
  reachProving(connection)
  connection.peerOrigin = 'https://bridge.test'
  connection.receive(message(connection))
  await expect(result).rejects.toThrow('Message from outside the CCDP')
})

it.each([
  ['before the return', [], 'authorization'],
  ['after Callback forwarded the return', [event('authorization', 'finished', 2)], 'prover'],
])('blames a closure %s on the operation still pending', async (_name, observed, blamed) => {
  const { ceremony, connection } = await setup()
  const result = ceremony.proveUserIdentity()
  prefetched(connection)
  connection.peerOrigin = BRIDGE
  for (const message of observed) connection.receive(message)
  await connection.close()
  await expect(result).rejects.toMatchObject({ status: 'closed', event: blamed })
})

it.each([
  ['another origin', wireConfig.ccdpOrigin, 1],
  ['its own origin, whose worker keeps the port', BRIDGE, 0],
])('expects a new document once Callback leaves for %s', async (_name, ccdpOrigin, times) => {
  const { ceremony, connection } = await setup({
    client: await ccdpClient({ ...wireConfig, ccdpOrigin }),
  })
  const expectDocument = vi.fn()
  connection.expectDocument = expectDocument
  void ceremony.proveUserIdentity().catch(() => {})
  connection.peerOrigin = ccdpOrigin
  prefetched(connection)
  expect(expectDocument).not.toHaveBeenCalled()
  connection.peerOrigin = BRIDGE
  connection.receive(event('authorization', 'finished', 2))
  expect(expectDocument).toHaveBeenCalledTimes(times)
})

it('draws a fresh authorization nonce for every ceremony [LIBID-OAUTH-016] [TEST-COMMON-07]', async () => {
  // Identical inputs: only the nonce can make the requested digests differ.
  const nonces: (string | null)[] = []
  for (const _ of [1, 2]) {
    const { connection, ceremony } = await setup()
    const result = ceremony.proveUserIdentity().catch(() => {})
    prefetched(connection)
    nonces.push(authorizationUrl(connection).searchParams.get('nonce'))
    await connection.close()
    await result
  }
  expect(nonces[0]).not.toBeNull()
  expect(nonces[0]).not.toBe(nonces[1])
})

it('cancellation at authorization entry prevents provider navigation [LIBID-BROWSER-018]', async () => {
  const { ceremony, connection } = await setup()
  ceremony.onEvent((event) => {
    if (event.status === 'active' && event.event === 'authorization' && event.phase === 'started')
      void connection.close()
  })
  const result = ceremony.proveUserIdentity()
  prefetched(connection)
  await expect(result).rejects.toMatchObject({ name: 'CeremonyError' })
  // Only the Prefetch navigation happened; the closed connection refused to navigate away.
  expect(connection.navigations.map((navigation) => navigation.away)).toEqual([false])
})

it('readiness without the optional authorization observation still permits denial [LIBID-OAUTH-028]', async () => {
  const { ceremony, connection: c } = await setup()
  const stages: string[] = []
  ceremony.onStage((e) => stages.push(e.stage))
  const events: CeremonyEvent[] = []
  ceremony.onEvent((e) => events.push(e))
  const result = ceremony.proveUserIdentity()
  reachProving(c)
  c.receive({ type: 'user-denied' })
  await expect(result).resolves.toEqual({ status: 'denied' })
  expect(events.at(-1)).toMatchObject({ status: 'denied' })
  expect(stages).toContain('proof-preparation')
})

it('discovers compatible versions and honors explicit selection [LIBID-MOD-015] [LIBID-MOD-020] [TEST-PLAT-17] [LIBID-ASSET-004] [LIBID-ASSET-005]', async () => {
  // A second catalog entry tests selection only; it is not a new or qualified Google profile.
  Reflect.set(platforms.google.versions, '2', platforms.google.versions[1])
  try {
    // The Distribution lists x at a version this package lacks, and github, which the record omits.
    const client = await ccdpClient(
      {
        ...wireConfig,
        platforms: { google: { clientId: identity.oauthClientId }, x: { clientId: 'client' } },
      },
      { google: [1, 2, 99], x: [99], github: [1], future: [1] },
    )
    expect(client.enabledPlatforms).toEqual(['google'])
    const versions = client.enabledVersions('google')
    expect(versions).toEqual([1, 2])
    expect(Object.isFrozen(versions)).toBe(true)
    expect(client.enabledVersions('x')).toEqual([])
    expect(client.enabledVersions('github')).toEqual([])
    const onlyNewer = await ccdpClient(wireConfig, { google: [2] })
    await expect(setup({ client: onlyNewer, version: 1 })).rejects.toThrow(
      'Unsupported ceremony version',
    )
    for (const selected of [1, undefined] as const) {
      const transactionData = new Uint8Array()
      const { connection: c, ceremony: run } = await setup({
        client,
        transactionData,
        version: selected,
      })
      const version = selected ?? 2
      expect(new URLSearchParams(new URL(run.launchUrl).hash.slice(1)).get('ceremonyVersion')).toBe(
        String(version),
      )
      const pending = run.proveUserIdentity()
      reachProving(c)
      expect(authorizationUrl(c).searchParams.get('client_id')).toBe(identity.oauthClientId)
      expect(c.sent).toEqual([
        expect.objectContaining({
          platformCeremonyVersion: version,
          clientId: identity.oauthClientId,
        }),
      ])
      c.receive({ type: 'identity-proof', identity, proof: proofFor(c) })
      const result = await pending
      expect(result).toMatchObject({ oauthProof: { platformCeremonyVersion: version } })
      if (result.status !== 'accepted') throw new Error('Expected proof')
      expect(authorizationUrl(c).searchParams.get('nonce')).toBe(
        expectedNonce(result.oauthProof.authorizationNonce, transactionData, version),
      )
    }
  } finally {
    Reflect.deleteProperty(platforms.google.versions, '2')
  }
})

it('rejects unavailable explicit versions before reading ledger or reserving the run [LIBID-MOD-015] [LIBID-ASSET-004] [LIBID-OAUTH-024]', async () => {
  const client = await ccdpClient(wireConfig)
  const ledger = { notaryAddress: vi.fn(testnet.notaryAddress) }
  const c = spiedConnection()
  for (const version of [0, 2, 99, -1, 1.5, NaN, null, '1']) {
    expect(() =>
      client.new(
        c,
        'google',
        ledger,
        new Uint8Array(32),
        new Uint8Array(),
        // @ts-expect-error Reject unsupported versions and malformed runtime input.
        version,
      ),
    ).toThrow('Unsupported ceremony version')
  }
  expect(ledger.notaryAddress).not.toHaveBeenCalled()
  expect(registered(c)).toEqual([])
  client.new(c, 'google', ledger, new Uint8Array(32), new Uint8Array(), 1)
  await c.close()
})

it('a lost optional operation start does not prevent accepted proof delivery [LIBID-BROWSER-008]', async () => {
  const { ceremony, connection: c } = await setup()
  const result = ceremony.proveUserIdentity()
  reachProving(c)
  c.receive(event('proof', 'finished', 4))
  c.receive({ type: 'identity-proof', identity, proof: proofFor(c) })
  await expect(result).resolves.toMatchObject({ status: 'accepted' })
})

it('reports closure before the first start without mislabeling it as a repeat [LIBID-BROWSER-013] [LIBID-BROWSER-020]', async () => {
  const { ceremony, connection } = await setup()
  await connection.close()
  await expect(ceremony.proveUserIdentity()).rejects.toMatchObject({
    name: 'CeremonyError',
    event: 'prefetch-dispatch',
    message: 'Popup connection ended',
  })
  await expect(ceremony.proveUserIdentity()).rejects.toThrow('one-shot')
  expect(connection.sent).toEqual([])
  expect(connection.navigations).toEqual([])
})

it('freezes and forwards the public credential from validated configuration [KIT-002] [TEST-BRIDGE-03] [LIBID-ASSET-006] [LIBID-ASSET-010] [LIBID-OAUTH-016]', async () => {
  const github = {
    clientId: 'client',
    clientCredential: 'public&original=1',
  }
  const client = await ccdpClient({ ...wireConfig, platforms: { github } })
  github.clientCredential = 'replacement'
  const { connection, ceremony } = await setup({ client, platformId: 'github' })
  const rejected = expect(ceremony.proveUserIdentity()).rejects.toBeInstanceOf(CeremonyError)
  reachProving(connection)
  expect(connection.sent).toEqual([
    expect.objectContaining({ clientCredential: 'public&original=1' }),
  ])
  await connection.close()
  await rejected
})

it.each(['closed', 'failed'] as const)(
  'preserves popup %s in errors and both terminal subscriptions [LIBID-OAUTH-029] [LIBID-BROWSER-002]',
  async (outcome) => {
    const { connection, ceremony } = await setup()
    const events = vi.fn()
    const stages = vi.fn()
    ceremony.onEvent(events)
    ceremony.onStage(stages)
    const pending = ceremony.proveUserIdentity()
    const rejection = expect(pending).rejects.toMatchObject({
      name: 'CeremonyError',
      status: outcome,
      event: 'prefetch-dispatch',
      ...(outcome === 'failed' ? { cause: { name: 'PopupError', code: 'decode-rejected' } } : {}),
    })
    connection.end(outcome === 'closed' ? { outcome } : { outcome, code: 'decode-rejected' })
    await rejection
    expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ status: outcome }))
    expect(stages).toHaveBeenLastCalledWith(expect.objectContaining({ status: outcome }))
    expect(connection.sent).toEqual([])
  },
)

it('stops a run whose signal aborts by closing its connection [LIBID-BROWSER-013]', async () => {
  const { connection, ceremony } = await setup()
  const abort = new AbortController()
  const events: CeremonyEvent[] = []
  ceremony.onEvent((event) => events.push(event))
  // Anything else is refused before the run starts.
  await expect(ceremony.proveUserIdentity(abort as never)).rejects.toThrow(TypeError)
  const result = ceremony.proveUserIdentity(abort.signal)
  abort.abort('Left the page')
  await expect(result).rejects.toMatchObject({
    status: 'closed',
    message: messages.cancelled,
    cause: 'Left the page',
  })
  expect([events.at(-1)?.status, connection.ended]).toEqual(['closed', true])
  // An aborted signal starts nothing.
  const fresh = await setup()
  await expect(fresh.ceremony.proveUserIdentity(AbortSignal.abort())).rejects.toMatchObject({
    status: 'closed',
  })
  expect([fresh.connection.navigations, fresh.connection.ended]).toEqual([[], true])
})

it('preserves closure before proving starts [LIBID-BROWSER-002]', async () => {
  const { connection, ceremony } = await setup()
  await connection.close()
  await expect(ceremony.proveUserIdentity()).rejects.toMatchObject({ status: 'closed' })
})

it.each([
  { name: 'short operation domain', operationDomain: new Uint8Array(31), error: '32 bytes' },
  { name: 'long operation domain', operationDomain: new Uint8Array(33), error: '32 bytes' },
  { name: 'operation domain array', operationDomain: Array(32).fill(0), error: '32 bytes' },
  { name: 'transaction data array', transactionData: [1, 2], error: 'transaction bytes' },
  { name: 'transaction data string', transactionData: '0102', error: 'transaction bytes' },
])(
  'rejects malformed operation bytes before OAuth: $name [LIBID-OAUTH-003]',
  async ({ operationDomain = new Uint8Array(32), transactionData = new Uint8Array(), error }) => {
    const client = await ccdpClient(wireConfig)
    const connection = spiedConnection()
    expect(() =>
      client.new(
        connection,
        'google',
        testnet,
        operationDomain as Uint8Array,
        transactionData as Uint8Array,
      ),
    ).toThrow(error)
    expect(connection.navigations).toEqual([])
    expect(registered(connection)).toEqual([])
    // The rejected call reserved nothing.
    await expect(setup({ client, connection })).resolves.toBeDefined()
  },
)

it('refuses another OAuth run before Prefetch when only the live port remains', async () => {
  const client = await ccdpClient(wireConfig)
  const connection = spiedConnection()
  const { ceremony: first } = await setup({ client, connection })
  const pending = first.proveUserIdentity()
  reachProving(connection)
  connection.receive({ type: 'user-denied' })
  await expect(pending).resolves.toEqual({ status: 'denied' })
  Object.defineProperty(connection, 'canNavigateAway', { value: false })
  const { ceremony: retry } = await setup({ client, connection })
  const events: CeremonyEvent[] = []
  retry.onEvent((event) => events.push(event))
  const count = connection.navigations.length
  await expect(retry.proveUserIdentity()).rejects.toMatchObject({
    event: 'prefetch-dispatch',
    message: expect.stringContaining('new popup'),
    cause: { code: 'popup-unavailable' },
  })
  expect(events).toEqual([expect.objectContaining({ status: 'failed' })])
  expect(connection.navigations).toHaveLength(count)
  await connection.navigate(`${wireConfig.ccdpOrigin}/after`)
  expect(connection.navigations).toHaveLength(count + 1)
  await connection.close()
})

it('binds one active ceremony per connection and rebinds it once that run finishes', async () => {
  const client = await ccdpClient(wireConfig)
  const connection = spiedConnection()
  const subscribe = vi.spyOn(connection.closed, 'then')
  const { ceremony: first } = await setup({ client, connection })
  // The ID is live for every client: one sharing the connection is refused where it creates the run.
  const other = await ccdpClient(wireConfig)
  expect(() =>
    other.new(connection, 'google', testnet, new Uint8Array(32), new Uint8Array()),
  ).toThrow('already live')
  const pending = first.proveUserIdentity()
  expect(connection.navigations).toHaveLength(1)
  reachProving(connection)
  connection.receive({ type: 'user-denied' })
  await expect(pending).resolves.toEqual({ status: 'denied' })
  // Late messages from the first run must not reach the next run before start.
  const { ceremony: second } = await setup({ client, connection })
  connection.receive({ type: 'user-denied' })
  const next = second.proveUserIdentity()
  reachProving(connection)
  connection.receive({ type: 'identity-proof', identity, proof: proofFor(connection) })
  await expect(next).resolves.toMatchObject({ status: 'accepted' })

  const { ceremony: third } = await setup({ client, connection })
  expect(subscribe).toHaveBeenCalledTimes(1)
  await connection.close()
  await expect(third.proveUserIdentity()).rejects.toMatchObject({ status: 'closed' })
})

it.each([
  'authorization',
  'prover-fallback',
  'token-fetch',
  'token-attestation',
  'identity-fetch',
  'identity-attestation',
  'zk-proof-preparation',
  'zk-proof-generation',
])(
  'rejects %s from the other admitted origin before publishing it [TEST-CCDP-06]',
  async (name) => {
    const { ceremony, connection } = await setup({ client: await clientFor('x'), platformId: 'x' })
    const seen: CeremonyEvent[] = []
    ceremony.onEvent((event) => seen.push(event))
    const result = ceremony.proveUserIdentity()
    prefetched(connection)
    const early = name === 'authorization' || name === 'prover-fallback'
    if (!early) connection.receive(event('prover', 'started'))
    connection.peerOrigin = name === 'authorization' ? wireConfig.ccdpOrigin : BRIDGE
    const phase =
      name === 'authorization' ? 'finished' : name === 'prover-fallback' ? undefined : 'started'
    const before = seen.length
    connection.receive(event(name, phase))
    await expect(result).rejects.toThrow(/outside the (Bridge|CCDP)/)
    expect(seen.slice(before)).toEqual([expect.objectContaining({ status: 'failed' })])
  },
)

it('accepts Callback and Prover observations when both share the admitted origin [TEST-CCDP-06]', async () => {
  const client = await ccdpClient({ ...wireConfig, ccdpOrigin: BRIDGE })
  const { ceremony, connection } = await setup({ client })
  connection.peerOrigin = BRIDGE
  const result = ceremony.proveUserIdentity()
  prefetched(connection)
  connection.receive(event('authorization', 'finished'))
  connection.receive(event('prover-fallback'))
  connection.receive(event('prover', 'started'))
  connection.receive({ type: 'user-denied' })
  await expect(result).resolves.toEqual({ status: 'denied' })
})

describe('the warm frame [LIBID-MOD-022]', () => {
  const ccdp = wireConfig.ccdpOrigin

  it('goes at CCDP Prefetch readiness, before the provider navigation, and at nothing else', async () => {
    const { connection: c, ceremony } = await setup()
    vi.mocked(cool).mockClear()
    const pending = ceremony.proveUserIdentity()
    // A refused readiness, here from the Bridge, fails the run without touching the frame.
    c.peerOrigin = BRIDGE
    c.receive(event('prefetch-dispatch', 'finished', 1))
    await expect(pending).rejects.toThrow('outside the CCDP')
    expect(cool).not.toHaveBeenCalled()
    const next = await setup()
    void next.ceremony.proveUserIdentity().catch(() => {})
    next.connection.receive(event('prefetch-dispatch', 'started', 1))
    expect(cool).not.toHaveBeenCalled()
    const run = await setup()
    void run.ceremony.proveUserIdentity().catch(() => {})
    prefetched(run.connection)
    expect(vi.mocked(cool).mock.calls).toEqual([[ccdp]])
    expect(vi.mocked(cool).mock.invocationCallOrder[0]).toBeLessThan(
      run.connection.navigateAway.mock.invocationCallOrder[0],
    )
    run.connection.receive(event('prover', 'started', 3))
    expect(cool).toHaveBeenCalledOnce()
  })

  it("reports the frame's age on the run's start only while there is one", async () => {
    const started = async () => {
      const { connection, ceremony } = await setup()
      const events: CeremonyEvent[] = []
      ceremony.onEvent((e) => events.push(e))
      void ceremony.proveUserIdentity().catch(() => {})
      await connection.close()
      return events[0]
    }
    vi.mocked(warmAge).mockReturnValueOnce(1234)
    expect(await started()).toEqual({
      event: 'prefetch-dispatch',
      phase: 'started',
      timestamp: expect.any(Number),
      status: 'active',
      instrumentation: { attributes: { 'warm-frame-ms': 1234 } },
    })
    expect(warmAge).toHaveBeenLastCalledWith(ccdp)
    expect(await started()).toEqual({
      event: 'prefetch-dispatch',
      phase: 'started',
      timestamp: expect.any(Number),
      status: 'active',
    })
  })
})
