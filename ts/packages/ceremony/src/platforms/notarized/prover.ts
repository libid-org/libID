import { BearerLinkCircuit } from '../../barretenberg/circuits/bearer-link/circuit.js'
import { CeremonyError } from '../../errors.js'
import { platformTable } from '../../identity.js'
import type { IdentityRequest } from '../../notary/oauth/identity.js'
import { notarizeOAuth, shortLived } from '../../notary/oauth/sessions.js'
import type { TokenRequest } from '../../notary/oauth/token.js'
import type { ProverContext } from '../context.js'
import type { PlatformId } from '../index.js'
import type { Identity } from '../validation.js'
import type { NotarizedProofV1 } from './validation.js'

/**
 * Prove a platform identity from its PKCE code flow: start the circuit backend, notarize the
 * platform's token and identity requests, and, last, prove the bearer link and the identity's
 * nodes from their openings while the final attestations arrive. For a short-lived code the
 * downloads pause and the backend waits until the token request was answered.
 */
export async function proveNotarized<P extends PlatformId>(
  context: ProverContext<P> & { codeVerifier: string },
  platformId: P,
  requests: { token: TokenRequest; identity: IdentityRequest },
): Promise<{ identity: Identity<P>; proof: NotarizedProofV1 }> {
  const {
    emit,
    request,
    credential: code,
    codeVerifier,
    pauseDownloads,
    releaseDownloads,
  } = context
  const { clientId, redirectUri, clientCredential, notaryAddress } = request
  if (notaryAddress === null) throw new CeremonyError('prover', 'Missing notary address')
  const input = { clientId, code, redirectUri, codeVerifier, clientCredential }
  const tokenRequest = requests.token.build(input)
  const controller = new AbortController()
  const signal = AbortSignal.any([context.signal, controller.signal])
  // Observe every provisional branch immediately; any failure retires sibling work.
  const observe = <T>(p: Promise<T>) => {
    void p.catch((error) => controller.abort(error))
    return p
  }
  let circuit: BearerLinkCircuit | undefined
  const startCircuit = () => {
    if (circuit) return circuit
    circuit = new BearerLinkCircuit(emit)
    // A backend failure retires the sessions at once, not after both reveals.
    observe(circuit.outcome)
    return circuit
  }
  // The backend's wasm and SRS downloads would share the link with the token session's setup,
  // which a short-lived code cannot afford: they pause until its request is answered. Otherwise
  // the backend initializes beside it.
  if (shortLived(requests.token)) pauseDownloads()
  else startCircuit()
  try {
    const { bearer, token, identity } = await notarizeOAuth({
      notaryAddress,
      ...requests,
      input,
      tokenRequest,
      signal,
      emit,
      observe,
      sent: () => {
        releaseDownloads()
        startCircuit()
      },
    })
    const final = observe(Promise.all([token.attestation, identity.attestation]))
    const proof = observe(
      startCircuit().prove(platformTable(platformId), bearer, token, identity, signal),
    )
    const [bearerLinkProof, [tokenAttestation, identityAttestation]] = await Promise.all([
      proof,
      final,
    ])
    return {
      identity: {
        platformId,
        oauthClientId: clientId,
        userId: identity.id.value,
        userName: identity.handle.value,
      },
      proof: { bearerLinkProof, tokenAttestation, identityAttestation },
    }
  } finally {
    controller.abort()
    releaseDownloads()
    circuit?.destroy()
  }
}
