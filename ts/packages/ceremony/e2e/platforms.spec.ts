import { generateKeyPairSync, sign } from 'node:crypto'
import { launch as profileOf } from '@libid/contracts/ceremony'
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test'
import { handleNode, idNode, platformTable } from '../src/identity.js'
import { decodeAttestedData } from '../src/notary/decode.js'
import {
  deriveAuthorizationDigest,
  deriveCodeChallenge,
  deriveCodeVerifier,
} from '../src/platforms/authorization.js'
import fixture from '../src/platforms/google/1/google-v1.fixture.json' with { type: 'json' }
import type { GoogleProofV1 } from '../src/platforms/google/1/validation.js'
import { buildGooglePublicInputs } from '../src/platforms/google/1/validation.js'
import type { IdentityResult, PlatformId } from '../src/platforms/index.js'
import {
  artifactRequests,
  expect,
  expectIsolatedProver,
  type Fixtures,
  refuseClose,
  test,
} from './fixtures.js'
import { type BrowserPlatform, browserPlatforms, platformIds } from './platforms.js'
import { verifyBrowserProof } from './verify.js'

type Harness = Pick<Fixtures, 'bridge' | 'assetControl' | 'authorize'> & {
  context: BrowserContext
  request: APIRequestContext
}

/** One kind of synthetic evidence a table platform's fixture ceremonies run under. */
interface Evidence {
  /** Title parts: the substituted evidence, the corruption rejected, and each case's requirements. */
  source: string
  corruption: string
  requirements: { accepted: string; corrupted: string }
  /** How a corrupted ceremony ends: its failure text and failing operation. */
  failure: { message: string; events: readonly string[] }
  /** Answer authorization with accepted or corrupted evidence; resolves to the accepted-proof check. */
  arrange(
    platform: PlatformId,
    corrupt: boolean,
    harness: Harness,
  ): Promise<(page: Page) => Promise<void>>
}

const evidence = {
  // Only OAuth and the TLSN SDK/peer are synthetic. Actual emitted documents,
  // popup continuity, session worker, witness/proof generation and Client run.
  tlsn: {
    source: 'fixture TLSN',
    corruption: 'rejects changed final attestation',
    requirements: {
      accepted:
        '[LIBID-PROVER-003] [LIBID-PROVER-004] [TEST-CCDP-07] [TEST-COMMON-20] [TEST-COMMON-22]',
      corrupted: '[LIBID-PROVER-003] [LIBID-PROVER-004] [TEST-CCDP-07]',
    },
    failure: {
      message: 'attested authority changed',
      events: ['token-attestation', 'identity-attestation'],
    },
    async arrange(platform, corrupt, { bridge, request, assetControl, authorize }) {
      const { clientId, clientCredential } = browserPlatforms[platform]
      const asset = artifactRequests(`${platform}/1`).find((a) => a.url.endsWith('/tlsn_wasm.js'))!
      expect(
        (
          await request.get(`${assetControl(asset.url)}&tlsn=${corrupt ? 'invalid' : 'valid'}`)
        ).ok(),
      ).toBe(true)
      const authorizations = await authorize(platform, { code: 'fixture-code' })
      return async (page) => {
        const result = await page.evaluate(() => {
          const result = window.result
          if (result?.status !== 'accepted' || !('bearerLinkProof' in result.oauthProof.proof))
            throw new Error('Missing bearer proof')
          const proof = result.oauthProof.proof
          const { idNode, handleNode, ...identity } = result.identity
          return {
            identity,
            nodes: [Array.from(idNode), Array.from(handleNode)],
            nonce: Array.from(result.oauthProof.authorizationNonce),
            authorizationDigest: Array.from(result.oauthProof.authorizationDigest),
            proof: Array.from(proof.bearerLinkProof),
            token: Array.from(proof.tokenAttestation.attestedData),
            identityAttestation: Array.from(proof.identityAttestation.attestedData),
          }
        })
        expect(result.identity).toEqual({
          platformId: platform,
          oauthClientId: clientId,
          userId: '9007199254740993',
          userName: 'alice',
        })
        const nodes = [
          idNode(platform, result.identity.userId),
          handleNode(platform, result.identity.userName),
        ]
        expect(result.nodes).toEqual(nodes.map((node) => Array.from(node)))
        const token = decodeAttestedData(Uint8Array.from(result.token))
        const identity = decodeAttestedData(Uint8Array.from(result.identityAttestation))
        expect(token.sent.commitments).toEqual([])
        expect(token.sent.revealed).toHaveLength(1)
        const sent = new TextDecoder().decode(token.sent.revealed[0].bytes)
        const form = new URLSearchParams(sent.split('\r\n\r\n')[1])
        const nonce = Uint8Array.from(result.nonce)
        const digest = deriveAuthorizationDigest({
          operationDomain: new Uint8Array(32),
          platformCeremonyVersion: 1,
          authorizationNonce: nonce,
          transactionData: new Uint8Array([1]),
        })
        expect(Uint8Array.from(result.authorizationDigest)).toEqual(digest)
        const verifier = deriveCodeVerifier(digest, nonce)
        expect(form.get('code_verifier')).toBe(verifier)
        expect(authorizations.at(-1)?.get('code_challenge')).toBe(deriveCodeChallenge(verifier))
        expect(form.get('client_id')).toBe(clientId)
        expect(form.get('code')).toBe('fixture-code')
        expect(form.get('redirect_uri')).toBe(`${bridge}/auth/callback`)
        expect(form.get('client_secret')).toBe(clientCredential ?? null)
        // Verify against commitments actually delivered in the two final attestations,
        // not fixture-known hashes. Synthetic notary signatures are not verified here.
        // The status and head end, then the bearer's two anchors (REQ-COMMON-19G).
        const text = (range: { bytes: Uint8Array }) => new TextDecoder().decode(range.bytes)
        expect(token.received.revealed.map(text).slice(0, 2)).toEqual(['HTTP/1.1 200 ', '\r\n\r\n'])
        expect(token.received.revealed).toHaveLength(4)
        const [, , prefix, suffix] = token.received.revealed
        const bearer = token.received.commitments.filter(
          (c) => c.start === prefix.start + prefix.bytes.length && c.end === suffix.start,
        )
        expect(bearer).toHaveLength(1)
        expect(identity.sent.commitments).toHaveLength(1)
        // The id and handle commitments each start where a revealed anchor ends.
        expect(identity.received.revealed.map(text).slice(0, 2)).toEqual([
          'HTTP/1.1 200 ',
          '\r\n\r\n',
        ])
        const framed = (anchor: RegExp) => {
          const ends = identity.received.revealed
            .filter((range) => anchor.test(text(range)))
            .map((range) => range.start + range.bytes.length)
          const found = identity.received.commitments.filter((c) => ends.includes(c.start))
          expect(found).toHaveLength(1)
          return found[0].hash
        }
        // The profile names the members; the platform table names the tags.
        const { idField, handleField } = profileOf(platform)!.identity!
        const { userIdTag, handleTag } = platformTable(platform)
        const halves = (value: Uint8Array) =>
          [value.subarray(0, 16), value.subarray(16)].map(
            (half) => `0x${Buffer.from(half).toString('hex').padStart(64, '0')}`,
          )
        const tag = (text: string) => [
          `0x${Buffer.from(text).toString('hex').padEnd(62, '0').padStart(64, '0')}`,
          `0x${text.length.toString(16).padStart(64, '0')}`,
        ]
        const publicInputs = [
          bearer[0].hash,
          identity.sent.commitments[0].hash,
          framed(new RegExp(`"${idField}"\\s*:\\s*"?$`)),
          framed(new RegExp(`"${handleField}"\\s*:\\s*"$`)),
          ...nodes,
        ]
          .flatMap(halves)
          .concat(tag(userIdTag), tag(handleTag))
        await verifyBrowserProof('bearer_link', { proof: result.proof, publicInputs })
      }
    },
  },
  // A synthetic issuer signs the fixture claims with the application's live nonce; proving and
  // verification are real. This is not real consent or Google's own signing key.
  jwt: {
    source: 'fixture JWT',
    corruption: 'rejects changed JWT signature',
    requirements: {
      accepted: '[LIBID-PROVER-001] [CSP-020] [TEST-COMMON-20] [TEST-COMMON-22]',
      corrupted: '[LIBID-PROVER-002]',
    },
    // Neither browser endpoint checks the signature; witness execution fails the circuit's RS256 constraint.
    failure: { message: 'Cannot satisfy constraint', events: ['witness'] },
    async arrange(platform, corrupt, { context, authorize }) {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const jwk = { ...publicKey.export({ format: 'jwk' }), kid: fixture.jwk.kid }
      // WebKit's controlled-page fetch bypasses Playwright routing. Substitute only
      // this public JWKS fixture at the page boundary; all proof assets use real loaders.
      // This does not qualify the live JWKS endpoint's CORS/CSP behavior.
      await context.addInitScript((key) => {
        Date.now = () => 1725001000000
        const fetch = window.fetch
        window.fetch = (...args) =>
          String(args[0]) === 'https://www.googleapis.com/oauth2/v3/certs'
            ? Promise.resolve(
                new Response(JSON.stringify({ keys: [key] }), {
                  headers: { 'Content-Type': 'application/json' },
                }),
              )
            : fetch(...args)
      }, jwk)
      const requests = await authorize(platform, (request) => {
        const [header, original] = fixture.idToken.split('.')
        const claims = JSON.parse(Buffer.from(original, 'base64url').toString())
        const payload = Buffer.from(JSON.stringify({ ...claims, nonce: request.get('nonce') }))
        const signed = `${header}.${payload.toString('base64url')}`
        const signature = sign('RSA-SHA256', Buffer.from(signed), privateKey)
        // One flipped signature bit; the header, claims and signing key stay valid.
        if (corrupt) signature[signature.length - 1] ^= 1
        return {
          id_token: `${signed}.${signature.toString('base64url')}`,
          // Provider metadata the return rules do not interpret must pass through.
          version_info: 'synthetic',
          provider_meta: 'future',
          'release.rev': '1',
        }
      })
      return async (page) => {
        const result = await page.evaluate(() => {
          const result = window.result
          const isGoogle = (
            value: typeof result,
          ): value is Extract<IdentityResult<'google'>, { status: 'accepted' }> =>
            value?.status === 'accepted' && value.identity.platformId === 'google'
          if (!isGoogle(result)) throw new Error('Missing Google proof')
          const proof = result.oauthProof.proof
          const { idNode, handleNode, ...identity } = result.identity
          return {
            identity,
            nodes: [Array.from(idNode), Array.from(handleNode)],
            authorizationDigest: Array.from(result.oauthProof.authorizationDigest),
            ...proof,
            identityProof: Array.from(proof.identityProof),
            signingKeyModulus: Array.from(proof.signingKeyModulus),
          }
        })
        expect(result.identity).toEqual({
          platformId: platform,
          oauthClientId: browserPlatforms[platform].clientId,
          userId: '123456789012345678901',
          userName: 'holder@example.com',
        })
        expect(result.nodes).toEqual(
          [
            idNode(platform, result.identity.userId),
            handleNode(platform, result.identity.userName),
          ].map((node) => Array.from(node)),
        )
        const proof: GoogleProofV1 = {
          tokenExpiresAt: result.tokenExpiresAt,
          publicInputs: result.publicInputs,
          identityProof: Uint8Array.from(result.identityProof),
          signingKeyModulus: Uint8Array.from(result.signingKeyModulus),
        }
        const digest = Uint8Array.from(result.authorizationDigest)
        expect(Buffer.from(digest).toString('base64url')).toBe(requests.at(-1)?.get('nonce'))
        expect(proof.publicInputs).toEqual(buildGooglePublicInputs(digest, result.identity, proof))
        await verifyBrowserProof('oidc_google', {
          proof: result.identityProof,
          publicInputs: [...proof.publicInputs],
        })
      }
    },
  },
} satisfies Record<Exclude<BrowserPlatform['evidence'], 'live'>, Evidence>

test('x asks for a second code when the first ran out unsent, and proves with it [TEST-CCDP-07] @proof', async ({
  bridge,
  page,
  context,
  request,
  assetControl,
  authorize,
  launch,
}) => {
  test.setTimeout(480000)
  const states: string[] = []
  const verify = await evidence.tlsn.arrange('x', false, {
    bridge,
    context,
    request,
    assetControl,
    // The first window's code differs, so the proof shows which one was sent.
    authorize: (platform) =>
      authorize(platform, (params) => {
        states.push(params.get('state')!)
        return { code: states.length === 1 ? 'dead-code' : 'fixture-code' }
      }),
  })
  // The first return is 40 s old by the clock of the Callback that received it.
  await context.addInitScript(() => {
    if (location.pathname !== '/auth/callback' || location.search.includes('v1.renew.')) return
    const real = Date.now
    Date.now = () => real() - 40_000
  })
  const popup = await launch('?platform=x')
  const button = popup.getByRole('button', { name: 'Continue with X' })
  await expect(button).toBeVisible({ timeout: 240000 })
  const opened = context.waitForEvent('page')
  await button.click()
  const second = await opened
  await page.waitForFunction(() => window.result, undefined, { timeout: 420000 })
  expect(await page.evaluate(() => window.result?.status)).toBe('accepted')
  expect(states).toHaveLength(2)
  expect(states[1]).toMatch(/^v1\.renew\./)
  await expect.poll(() => second.isClosed()).toBe(true)
  await verify(page)
})

for (const platform of platformIds) {
  const kind = browserPlatforms[platform].evidence

  test(`${platform} bound denial crosses the actual popup and private Callback [TEST-CCDP-07]`, async ({
    page,
    context,
    authorize,
    launch,
  }) => {
    await refuseClose(context)
    await authorize(platform, { error: 'access_denied' })
    const popup = await launch(`?platform=${platform}`)
    await expect.poll(() => page.evaluate(() => window.result)).toEqual({ status: 'denied' })
    await expectIsolatedProver(popup)
    await expect.poll(() => popup.evaluate(() => window.closeCalls)).toBe(1)
    expect(
      await page.evaluate(() =>
        window.events.some(
          (event) =>
            'event' in event && (event.event === 'token-fetch' || event.event === 'token-swap'),
        ),
      ),
    ).toBe(false)
  })

  if (kind === 'live') {
    // No fixture stands in for real consent and the Bridge's confidential code swap.
    test.skip(`${platform} browser ceremony: live qualification only`, () => {})
    continue
  }
  const { source, corruption, requirements, failure, arrange } = evidence[kind]
  for (const corrupt of [false, true])
    test(`${platform} browser ceremony with ${source}: ${corrupt ? `${corruption} ${requirements.corrupted}` : `accepts independently verified proof ${requirements.accepted} [LIBID-BROWSER-029] [TEST-CCDP-08B] [LIBID-BROWSER-032]`} @proof`, async ({
      bridge,
      page,
      context,
      request,
      assetControl,
      authorize,
      launch,
      browserName,
    }) => {
      test.setTimeout(480000)
      const verify = await arrange(platform, corrupt, {
        bridge,
        context,
        request,
        assetControl,
        authorize,
      })
      if (corrupt) await refuseClose(context)
      const popup = await launch(`?platform=${platform}`)
      // A popup whose process crashed never answers, and nothing tells the application.
      const crashed = new Promise<never>((_, reject) =>
        popup.once('crash', () => reject(new Error("The popup's page process crashed"))),
      )
      try {
        await Promise.race([
          page.waitForFunction(() => window.result, undefined, { timeout: 420000 }),
          crashed,
        ])
      } catch (error) {
        console.log(
          'Fixture progress:',
          await page.evaluate(() => window.events).catch(() => 'application unavailable'),
        )
        throw error
      }
      const events = await page.evaluate(() => window.events)
      const status = await page.evaluate(() => window.result?.status)
      if (status !== (corrupt ? 'failed' : 'accepted')) console.log('Fixture progress:', events)
      expect(status).toBe(corrupt ? 'failed' : 'accepted')
      expect(events.filter((event) => event.status !== 'active')).toHaveLength(1)
      expect(events.at(-1)?.status).toBe(corrupt ? 'failed' : 'completed')
      if (corrupt) {
        await expectIsolatedProver(popup)
        // The failure page asked to close once it was drawn.
        await expect.poll(() => popup.evaluate(() => window.closeCalls)).toBe(1)
      }
      // The Prover closes its window once it has sent the proof.
      else await expect.poll(() => popup.isClosed()).toBe(true)
      if (!corrupt) {
        // Prefetch counts every profile request; Prover reports still-running downloads once.
        const attributes = (name: string, phase?: string) =>
          events.flatMap((event) =>
            event.status === 'active' && event.event === name && event.phase === phase
              ? [event.instrumentation?.attributes]
              : [],
          )
        const [prefetched] = attributes('prefetch-dispatch', 'finished')
        expect(prefetched).toMatchObject({
          'assets-cached': expect.any(Number),
          'assets-fetched': expect.any(Number),
        })
        expect(Number(prefetched?.['assets-cached']) + Number(prefetched?.['assets-fetched'])).toBe(
          artifactRequests(`${platform}/1`).length,
        )
        const downloads = attributes('asset-download')
        expect(downloads).toEqual([
          expect.objectContaining({ pending: expect.any(Number), missing: expect.any(Number) }),
        ])
        // The wait is reported exactly when no retrieval was lost.
        expect(typeof downloads[0]?.['remaining-ms']).toBe(
          downloads[0]?.missing === 0 ? 'number' : 'undefined',
        )
        // The worker that ran the downloads says how long they took.
        if (browserName === 'chromium' && Number(prefetched?.['assets-fetched']) > 0)
          expect(downloads[0]).toMatchObject({
            'download-ms': expect.any(Number),
            'crs-source': expect.any(String),
            'crs-size': expect.any(Number),
            'crs-fetch-bytes': expect.any(Number),
          })
        // The warm frame went at Prefetch readiness and does not come back after a proof.
        await expect(page.locator('iframe')).toHaveCount(0)
        return verify(page)
      }
      expect(events.at(-1)).toMatchObject({ message: expect.stringContaining(failure.message) })
      expect(failure.events).toContain(await page.evaluate(() => window.failureEvent))
      expect(
        events.some(
          (event) => 'phase' in event && event.event === 'prover' && event.phase === 'finished',
        ),
      ).toBe(false)
      expect(await page.evaluate(() => window.completed)).toEqual([])
    })
}
