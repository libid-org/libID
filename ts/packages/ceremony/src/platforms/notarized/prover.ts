import { BearerLinkCircuit } from '../../barretenberg/circuits/bearer-link/circuit.js'
import { CeremonyError } from '../../errors.js'
import { platformTable } from '../../identity.js'
import type { IdentityRequest } from '../../notary/oauth/identity.js'
import { notarizeOAuth } from '../../notary/oauth/sessions.js'
import type { TokenRequest } from '../../notary/oauth/token.js'
import type { ProverContext } from '../context.js'
import type { PlatformId } from '../index.js'
import type { Identity } from '../validation.js'
import type { NotarizedPlatform } from './provider.js'
import { notarizedRequests } from './requests.js'
import type { NotarizedProofV1 } from './validation.js'

export function notarizedProver<P extends PlatformId>(provider: NotarizedPlatform<P>) {
  const requests = notarizedRequests(provider)
  const prove = (context: ProverContext<P> & { codeVerifier: string }) =>
    proveNotarized(context, provider.platform, requests)
  return { prove, requests }
}

/**
 * Prove a platform identity from its PKCE code flow: start the circuit backend, notarize the
 * platform's token and identity requests, and, last, prove the bearer link and the identity's
 * nodes from their openings while the final attestations arrive. For a short-lived code the
 * profile's later downloads pause until the token request is answered; the backend starts at once
 * and waits for any paused asset it needs.
 */
async function proveNotarized<P extends PlatformId>(
  context: ProverContext<P> & { codeVerifier: string },
  platformId: P,
  requests: { token: TokenRequest; identity: IdentityRequest },
): Promise<{ identity: Identity<P>; proof: NotarizedProofV1 }> {
  const {
    emit,
    request,
    credential,
    credentialAge,
    codeVerifier,
    tokenFirst,
    renewal,
    pauseDownloads,
    releaseDownloads,
  } = context
  const { clientId, redirectUri, clientCredential, notaryAddress } = request
  if (notaryAddress === null) throw new CeremonyError('prover', 'Missing notary address')
  // One code gives the request, its transcript check and the secrets kept out of errors.
  const exchangeOf = (code: string, age: () => number) => {
    const input = { clientId, code, redirectUri, codeVerifier, clientCredential }
    return { input, request: requests.token.build(input), age }
  }
  const exchange = exchangeOf(credential, credentialAge)
  const controller = new AbortController()
  const signal = AbortSignal.any([context.signal, controller.signal])
  // The token session's setup cannot share the link with a short-lived code's downloads.
  if (tokenFirst) pauseDownloads()
  // The backend initializes while the network work runs. Where it runs out of memory beside the
  // notary's WASM, it tries once more after the attestations, when that WASM has ended.
  const notaryEnded = Promise.withResolvers<void>()
  const circuit = new BearerLinkCircuit(emit, notaryEnded.promise)
  // Observe every provisional branch immediately; any failure retires sibling work.
  const observe = <T>(p: Promise<T>) => {
    void p.catch((error) => controller.abort(error))
    return p
  }
  // A backend failure retires the sessions at once, not after both reveals.
  observe(circuit.outcome)
  try {
    const { bearer, token, identity, attestations } = await notarizeOAuth({
      notaryAddress,
      ...requests,
      tokenFirst,
      exchange,
      renewal: renewal && {
        needed: renewal.needed,
        renew: async (options) => {
          const { credential, age } = await renewal.renew(options)
          return exchangeOf(credential, age)
        },
      },
      signal,
      emit,
      observe,
      releaseDownloads,
    })
    // A failed attestation fails the run on its own.
    void attestations.then(
      () => notaryEnded.resolve(),
      () => {},
    )
    const proof = observe(circuit.prove(platformTable(platformId), bearer, token, identity, signal))
    const [bearerLinkProof, evidence] = await Promise.all([proof, attestations])
    return {
      identity: {
        platformId,
        oauthClientId: clientId,
        userId: identity.id.value,
        userName: identity.handle.value,
      },
      proof: { bearerLinkProof, ...evidence },
    }
  } finally {
    controller.abort()
    releaseDownloads()
    circuit.destroy()
  }
}
