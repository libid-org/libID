import assert from 'node:assert/strict'
import { test } from 'node:test'
import { csp, executionWorker } from '../src/assets/headers.ts'
import { cspHash, parseCsp, type ResponseProfile, responseHeaders } from './profiles.ts'
import { documentStyles } from './styles.ts'

test('fixed response policies admit runtime notaries without remote code permission [LIBID-ASSET-003] [CSP-003/011]', () => {
  for (const profile of ['prover', 'proverFallback', 'notaryWorker'] as const) {
    const policy = responseHeaders(profile)['Content-Security-Policy']
    const directives = parseCsp(policy)
    assert.ok(directives.get('connect-src')!.includes('wss:'))
    assert.ok(directives.get('connect-src')!.includes('https:'))
    assert.ok(!policy.includes('notary.lib.id'))
    for (const name of ['script-src', 'worker-src']) {
      assert.ok(!directives.get(name)!.includes('https:'))
      assert.ok(!directives.get(name)!.includes('*'))
    }
  }
  for (const profile of ['prefetch', 'worker', 'proofWorker', 'leafWorker'] as const)
    assert.ok(!responseHeaders(profile)['Content-Security-Policy'].includes('wss:'))
})

test('an opener-cause page is a document that runs only its pinned code and fetches nothing [LIBID-BROWSER-034]', () => {
  assert.deepEqual(responseHeaders('openerCause', { inline: ['void 0'] }), {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'unsafe-none',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'sha256-yyjq/GGlTvm0YhdkNx72uPxcwaIXqWZBYZftmpA6pYU='; style-src ${cspHash(documentStyles)}; font-src 'self'`,
  })
})

test('the renewal page has the policy of a page that fetches nothing', () => {
  const inline = ['void 0', 'void 1']
  assert.deepEqual(
    responseHeaders('renewal', { inline }),
    responseHeaders('openerCause', { inline }),
  )
})

test('all asset-fetching contexts explicitly admit their own origin [CSP-003]', () => {
  const policies = [
    ...(
      [
        'prefetch',
        'prover',
        'proverFallback',
        'worker',
        'notaryWorker',
        'proofWorker',
        'leafWorker',
      ] as const
    ).map((profile) => responseHeaders(profile)),
    executionWorker,
  ]
  for (const headers of policies) {
    const sources = parseCsp(headers['Content-Security-Policy']).get('connect-src')!
    assert.ok(sources.includes("'self'"))
    assert.ok(!sources.some((source) => source.startsWith('http:')) && !sources.includes('ws:'))
    assert.ok(!headers['Content-Security-Policy'].includes('upgrade-insecure-requests'))
  }
  // Prefetch, the root Worker and proving fetch nothing but this origin's assets.
  const connects = (profile: Parameters<typeof responseHeaders>[0]) =>
    parseCsp(responseHeaders(profile)['Content-Security-Policy']).get('connect-src')
  for (const profile of ['prefetch', 'worker'] as const)
    assert.deepEqual(connects(profile), ["'self'"])
  for (const profile of ['proofWorker', 'leafWorker'] as const)
    assert.deepEqual(connects(profile), ["'self'", 'blob:'])
})

test('pins every response profile security policy [CSP-001/002/003/009/015]', () => {
  const headers = (profile: Parameters<typeof responseHeaders>[0]) =>
    new Headers(responseHeaders(profile, { inline: ['void 0'] }))
  const csp = (profile: Parameters<typeof responseHeaders>[0]) =>
    parseCsp(headers(profile).get('content-security-policy') ?? '')
  const scripted = [
    'prover',
    'proverFallback',
    'prefetch',
    'callback',
    'worker',
    'notaryWorker',
    'proofWorker',
    'leafWorker',
  ] as const
  for (const profile of scripted) {
    const directives = csp(profile)
    for (const name of ['default-src', 'object-src', 'base-uri', 'form-action', 'frame-ancestors'])
      assert.deepEqual(directives.get(name), ["'none'"], `${profile} ${name}`)
    const scripts = directives.get('script-src') ?? []
    for (const loose of ["'unsafe-inline'", "'unsafe-eval'", 'https:', '*'])
      assert.ok(!scripts.includes(loose), `${profile} script-src ${loose}`)
    assert.equal(headers(profile).get('x-content-type-options'), 'nosniff', profile)
  }
  // Documents: never framed or referred; the Prover isolates by DIP, its fallback by COOP/COEP.
  for (const profile of ['prover', 'proverFallback', 'prefetch', 'callback'] as const) {
    assert.equal(headers(profile).get('referrer-policy'), 'no-referrer', profile)
    assert.equal(headers(profile).get('cache-control'), 'no-cache, no-transform', profile)
    // CCDP serves the Libron face from its own origin; Bridges admit no fonts on Callback.
    const fonts = profile === 'callback' ? undefined : ["'self'"]
    assert.deepEqual(csp(profile).get('font-src'), fonts, profile)
    // CCDP pins its own documents' stylesheet; Bridges compose Callback's policy.
    const styles = profile === 'callback' ? "'unsafe-inline'" : cspHash(documentStyles)
    assert.deepEqual(csp(profile).get('style-src'), [styles], profile)
  }
  const isolation = (profile: Parameters<typeof responseHeaders>[0]) => {
    const h = headers(profile)
    return [
      h.get('document-isolation-policy'),
      h.get('cross-origin-opener-policy'),
      h.get('cross-origin-embedder-policy'),
    ]
  }
  assert.deepEqual(isolation('prover'), ['isolate-and-require-corp', 'unsafe-none', null])
  assert.deepEqual(isolation('proverFallback'), [null, 'same-origin', 'require-corp'])
  // Prefetch and Callback keep the opener: they must not sever the application's handle.
  assert.deepEqual(isolation('prefetch'), [null, 'unsafe-none', null])
  assert.deepEqual(isolation('callback'), [null, 'unsafe-none', null])
  // WASM only where it compiles; no spawning from leaves or the root Service Worker.
  for (const profile of [
    'prover',
    'proverFallback',
    'notaryWorker',
    'proofWorker',
    'leafWorker',
  ] as const)
    assert.ok(csp(profile).get('script-src')!.includes("'wasm-unsafe-eval'"), profile)
  for (const profile of ['prefetch', 'callback', 'worker'] as const)
    assert.ok(!csp(profile).get('script-src')!.includes("'wasm-unsafe-eval'"), profile)
  for (const profile of ['worker', 'leafWorker'] as const)
    assert.deepEqual(csp(profile).get('worker-src'), ["'none'"], profile)
  // Prefetch registers the root Service Worker.
  assert.deepEqual(csp('prefetch').get('worker-src'), ["'self'"])
  for (const profile of ['notaryWorker', 'proofWorker'] as const) {
    assert.deepEqual(csp(profile).get('worker-src'), ["'self'", 'blob:'], profile)
    assert.equal(headers(profile).get('cross-origin-embedder-policy'), 'require-corp', profile)
  }
  assert.equal(headers('leafWorker').get('cross-origin-embedder-policy'), 'require-corp')
  assert.equal(headers('worker').get('service-worker-allowed'), '/')
})

test('the warm page is a document any page may frame, that runs, loads and sends nothing [LIBID-ASSET-028]', () => {
  const headers = responseHeaders('warm', { inline: ['void 0'] })
  assert.deepEqual(headers, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'unsafe-none',
    'Content-Security-Policy':
      "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  // Only the four closed directives: no frame-ancestors, and no source of any kind.
  assert.deepEqual(
    [...parseCsp(headers['Content-Security-Policy'])],
    ['default-src', 'object-src', 'base-uri', 'form-action'].map((name) => [name, ["'none'"]]),
  )
  const names = new Headers(headers)
  for (const name of [
    'access-control-allow-origin',
    'timing-allow-origin',
    'cross-origin-embedder-policy',
    'document-isolation-policy',
  ])
    assert.equal(names.has(name), false, name)
  // Every other policy keeps its exact bytes and refuses framing.
  assert.equal(
    csp.base,
    "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  )
  const others: ResponseProfile[] = [
    'prefetch',
    'prover',
    'proverFallback',
    'callback',
    'worker',
    'notaryWorker',
    'proofWorker',
    'leafWorker',
    'openerCause',
  ]
  for (const profile of others)
    assert.deepEqual(
      parseCsp(responseHeaders(profile)['Content-Security-Policy']).get('frame-ancestors'),
      ["'none'"],
      profile,
    )
})
