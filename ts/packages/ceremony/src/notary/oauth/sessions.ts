import { CeremonyError, toCeremonyError } from '../../errors.js'
import { now, type OperationEvent, operation } from '../../events.js'
import type { CodeRenewal } from '../../platforms/context.js'
import { isRecord } from '../../primitives.js'
import { PlatformRefusal, responseJson } from '../http.js'
import type { ExactHttpRequest, Reveals } from '../protocol.js'
import { NotaryRuntime, type NotarySession } from '../session.js'
import type { IdentityRequest } from './identity.js'
import type { ExpiredCode, TokenRequest, TokenRequestInput } from './token.js'

/** OAuth's `error` vocabulary, within an event attribute's bound. */
const ERROR_CODE = /^[\x20-\x7e]{1,128}$/

/**
 * Whether `refusal` is the platform's own answer to an expired code, given after the code's
 * lifetime: both the measured answer and the lifetime must hold, never the timing alone.
 */
function expired(refusal: PlatformRefusal, ageMs: number, code: ExpiredCode) {
  return (
    refusal.status === code.status &&
    refusal.code === code.error &&
    (code.description === undefined || refusal.description === code.description) &&
    ageMs >= code.lifetimeSeconds * 1000
  )
}

/**
 * A platform's refusal, also as an event: unlike the failure text it is structured, so its
 * status and code reach telemetry. `prover-ms` is how long this Prover document had run. A refusal
 * of a code that is past its lifetime also carries `reason: 'authorization-expired'`, and its
 * failure text says what to do.
 */
function reportRefusal<T>(
  emit: (event: OperationEvent) => void,
  operation: string,
  read: () => T,
  code?: { expired: ExpiredCode | undefined; age(): number },
) {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof PlatformRefusal)) throw error
    const proverMs = Math.round(performance.now())
    const ageMs = code?.age() ?? 0
    const expiredCode = code?.expired && expired(error, ageMs, code.expired) && code.expired
    emit({
      event: 'platform-refusal',
      timestamp: now(),
      instrumentation: {
        attributes: {
          operation,
          status: error.status,
          ...(error.code !== undefined && ERROR_CODE.test(error.code) && { error: error.code }),
          'prover-ms': proverMs,
          ...(expiredCode && { reason: 'authorization-expired' }),
        },
      },
    })
    if (!expiredCode) throw error
    throw new Error(
      `${expiredCode.name} did not accept the sign-in: it expired after ${Math.floor(ageMs / 1000)} s, while this connection set up the proof. Check your connection and try again. ${error.message}`,
      { cause: error },
    )
  }
}

/** One code's token request and the input it was built from. */
export interface TokenExchange {
  input: TokenRequestInput
  request: ExactHttpRequest
  /** The code's age now, in milliseconds. */
  age(): number
}

/** The operations a lost notary session interrupts before its request is sent. */
const NOTARY_FETCHES: ReadonlySet<string> = new Set(['token-fetch', 'identity-fetch'])

/** Attribute a failure to the operation it interrupted. */
const failsAs = <T>(p: Promise<T>, event: string) =>
  p.catch((error): never => {
    throw toCeremonyError(error, event)
  })

/**
 * Notarize the token request, then the identity request that spends its bearer. Both
 * sessions are prepared before the bearer exists: at once, or, for a short-lived code, the
 * identity session once the token session is set up. Each reveal starts as soon as
 * its selection is known. This returns both sessions' openings and one promise for their
 * final attestations. `observe` hands every provisional branch to the caller,
 * which retires sibling work when one fails.
 */
export async function notarizeOAuth(options: {
  notaryAddress: string
  token: TokenRequest
  tokenFirst: boolean
  identity: IdentityRequest
  exchange: TokenExchange
  /** Gives the exchange of a new code in place of one that ran out unsent. */
  renewal: {
    needed(): boolean
    renew(options: Parameters<CodeRenewal['renew']>[0]): Promise<TokenExchange>
  } | null
  signal: AbortSignal
  emit: (event: OperationEvent) => void
  observe: <T>(p: Promise<T>) => Promise<T>
  /** Called once the token request was answered, or both sessions wait for a new code. */
  releaseDownloads: () => void
}) {
  const { renewal, emit, observe } = options
  // A provisional branch whose failure names its operation.
  const branch = <T>(p: Promise<T>, event: string) => observe(failsAs(p, event))
  // Keep openings available immediately; observe final attestation failure before its join.
  async function reveal(
    session: NotarySession,
    ranges: Reveals,
    event: 'token-attestation' | 'identity-attestation',
  ) {
    const result = await failsAs(session.reveal(ranges), event)
    return { ...result, attestation: branch(result.attestation, event) }
  }
  const notaryAbort = new AbortController()
  const notarySignal = AbortSignal.any([options.signal, notaryAbort.signal])
  const notary = new NotaryRuntime(options.notaryAddress, notarySignal, emit)
  const tokenPrepared = branch(
    notary.prepare(
      options.token.url,
      { setup: 'token-setup', fetch: 'token-fetch', attestation: 'token-attestation' },
      // A short-lived code's identity session sets up on a socket opened meanwhile, its upload
      // held until the token request is written.
      { connectNext: options.tokenFirst },
    ),
    'token-fetch',
  )
  const prepareIdentity = () =>
    notary.prepare(options.identity.url, {
      setup: 'identity-setup',
      fetch: 'identity-fetch',
      attestation: 'identity-attestation',
    })
  const identityPrepared = branch(
    options.tokenFirst ? tokenPrepared.then(prepareIdentity) : prepareIdentity(),
    'identity-fetch',
  )
  /** The exchange to send: the first code is dropped unsent when a new one takes its place. */
  async function currentExchange({ setupStarted }: NotarySession): Promise<TokenExchange> {
    if (!renewal?.needed()) return options.exchange
    // The identity session's setup would compete with the new code's request.
    const ready = identityPrepared.then(options.releaseDownloads)
    void ready.catch(() => {})
    try {
      return await operation(emit, 'authorization-renewal', () =>
        renewal.renew({ setupStarted, ready, signal: notary.signal }),
      )
    } catch (error) {
      const lost = notary.signal.reason
      if (lost instanceof CeremonyError && NOTARY_FETCHES.has(lost.event))
        throw new CeremonyError(
          lost.event,
          `The connection closed before you confirmed. Please start again. ${lost.message}`,
          { cause: lost },
        )
      throw error
    }
  }
  const token = await operation(emit, 'token-fetch', async () => {
    const session = await tokenPrepared
    // The only send of a token request: past it no other code is taken.
    const exchange = await currentExchange(session)
    const { input, request, age } = exchange
    emit({
      event: 'token-request',
      timestamp: now(),
      instrumentation: {
        attributes: {
          'code-age-ms': Math.round(age()),
          renewed: exchange !== options.exchange,
        },
      },
    })
    const transcript = await session.send(request)
    options.releaseDownloads()
    const secrets = [input.code, input.codeVerifier, input.clientCredential ?? '']
    const body = reportRefusal(emit, 'token-fetch', () => responseJson(transcript, secrets), {
      expired: options.token.expiredCode,
      age,
    })
    const selected = options.token.select(transcript, input)
    if (!isRecord(body) || body.access_token !== selected.bearer)
      throw new Error('Invalid token response')
    return { session, selected }
  })
  const bearer = token.selected.bearer
  const tokenOpened = observe(reveal(token.session, token.selected.ranges, 'token-attestation'))
  const identity = await operation(emit, 'identity-fetch', async () => {
    const session = await identityPrepared
    const transcript = await session.send(options.identity.build(bearer))
    const body = reportRefusal(emit, 'identity-fetch', () => responseJson(transcript, [bearer]))
    const selected = options.identity.select(transcript, bearer)
    if (!isRecord(body) || !options.identity.isResponse(body, selected))
      throw new Error('Invalid identity response')
    return { session, selected }
  })
  const identityOpened = observe(
    reveal(identity.session, identity.selected.ranges, 'identity-attestation'),
  )
  const [tokenRevealed, identityRevealed] = await Promise.all([tokenOpened, identityOpened])
  const attestations = observe(
    Promise.all([tokenRevealed.attestation, identityRevealed.attestation]).then(
      ([tokenAttestation, identityAttestation]) => {
        // Release the TLSN heap and thread pool even if the proof is still running.
        notaryAbort.abort()
        return { tokenAttestation, identityAttestation }
      },
    ),
  )
  const { userId, userName, bearerRange, idRange, handleRange } = identity.selected
  return {
    bearer,
    attestations,
    token: {
      openings: tokenRevealed.openings,
      range: token.selected.bearerRange,
    },
    identity: {
      openings: identityRevealed.openings,
      range: bearerRange,
      id: { value: userId, range: idRange },
      handle: { value: userName, range: handleRange },
    },
  }
}
