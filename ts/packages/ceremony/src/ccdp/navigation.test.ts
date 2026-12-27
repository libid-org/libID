import { expect, it } from 'vitest'
import { CEREMONY_ID } from '../testing/index.js'
import { MAX_NAVIGATION_FRAGMENT_CHARS } from './limits.js'
import {
  oauthState,
  prefetchFragment,
  proverFragment,
  readOAuthState,
  readPrefetch,
  readProver,
  readRenewal,
  readRenewalState,
  renewalFragment,
  renewalState,
} from './navigation.js'

const id = CEREMONY_ID
const BEGAN = 1_798_174_800_000

it('reads Prefetch input with or without its hash, bounded and exact [CSP-006]', () => {
  const fragment = String(prefetchFragment(id, 'google', 1))
  expect(readPrefetch(`#${fragment}`)).toEqual({
    ceremonyId: id,
    platformId: 'google',
    platformCeremonyVersion: 1,
  })
  expect(() => readPrefetch(`${fragment}&padding=${'x'.repeat(65536)}`)).toThrow('too large')
  for (const [ceremonyId, platformId, version] of [
    [id.toUpperCase(), 'google', '1'],
    [id, 'Google', '1'],
    [id, 'google', '01'],
    [id, 'google', '-1'],
    [id, 'google', '65536'],
  ])
    expect(() =>
      readPrefetch(
        String(new URLSearchParams({ ceremonyId, platformId, ceremonyVersion: version })),
      ),
    ).toThrow('Invalid Prefetch input')
})

it('reads a Prover fragment of 65536 characters, `#` included, and refuses one more [CSP-006] [TEST-CCDP-03]', () => {
  const base = String(
    proverFragment(id, 'https://app.test', { query: '?code=', fragment: '' }, BEGAN),
  )
  const of = (length: number) =>
    `#${proverFragment(id, 'https://app.test', { query: `?code=${'x'.repeat(length - 1 - base.length)}`, fragment: '' }, BEGAN)}`
  const at = of(MAX_NAVIGATION_FRAGMENT_CHARS)
  expect(at).toHaveLength(MAX_NAVIGATION_FRAGMENT_CHARS)
  expect(readProver(at).ceremonyId).toBe(id)
  expect(readProver(at.slice(1)).ceremonyId).toBe(id)
  const over = of(MAX_NAVIGATION_FRAGMENT_CHARS + 1)
  expect(() => readProver(over)).toThrow('too large')
  expect(() => readProver(over.slice(1))).toThrow('too large')
})

it('reads the OAuth state it writes and any later CCDP version [LIBID-ASSET-015]', () => {
  expect(readOAuthState(oauthState(id))).toEqual({ ccdpVersion: '1', ceremonyId: id })
  expect(readOAuthState(`v2.${id}`)).toEqual({ ccdpVersion: '2', ceremonyId: id })
  for (const state of [`v0.${id}`, `v01.${id}`, `1.${id}`, 'v1.invalid', `v1.${id.toUpperCase()}`])
    expect(readOAuthState(state)).toBeNull()
})

it.each(['https://app.test', 'http://localhost:4681', 'http://127.0.0.1:4681'])(
  'preserves the exact Application origin %s in the private fragment [TEST-CCDP-03]',
  (applicationOrigin) => {
    const fragment = proverFragment(
      id,
      applicationOrigin,
      {
        query: '?code=a%2Bb',
        fragment: '#state=x',
      },
      BEGAN,
    )
    expect([...fragment.keys()]).toEqual([
      'ceremonyId',
      'applicationOrigin',
      'oauthQuery',
      'oauthFragment',
      'returnedAt',
    ])
    expect(readProver(String(fragment)).applicationOrigin).toBe(applicationOrigin)
    fragment.append('applicationOrigin', applicationOrigin)
    expect(() => readProver(String(fragment))).toThrow()
    fragment.delete('applicationOrigin')
    expect(() => readProver(String(fragment))).toThrow()
  },
)

const returnedAt = (...values: string[]) => {
  const fragment = proverFragment(id, 'https://app.test', { query: '?code=a', fragment: '' }, BEGAN)
  fragment.delete('returnedAt')
  for (const value of values) fragment.append('returnedAt', value)
  return String(fragment)
}

it('reads a Prover fragment that says when Callback began [TEST-CCDP-03]', () => {
  expect(readProver(returnedAt('1798174800000')).returnedAt).toBe(1798174800000)
  expect(readProver(returnedAt())).not.toHaveProperty('returnedAt')
})

it.each([
  [''],
  ['0'],
  ['01'],
  ['-1'],
  ['1.5'],
  ['1e12'],
  ['9007199254740992'],
  ['1798174800000', '1798174800000'],
])('rejects a malformed or repeated time of Callback %s [TEST-CCDP-03]', (...values) => {
  expect(() => readProver(returnedAt(...values))).toThrow()
})

it('tells a renewed authorization from a ceremony by its state', () => {
  expect(renewalState(id)).toBe(`v1.renew.${id}`)
  expect(readRenewalState(renewalState(id))).toBe(id)
  expect(readOAuthState(renewalState(id))).toBeNull()
  for (const state of ['', oauthState(id), 'v1.renew.', 'v1.renew.x', `v2.renew.${id}`])
    expect(readRenewalState(state)).toBeNull()
})

it('reads the renewal fragment it writes, exactly', () => {
  const oauthReturn = { query: '?code=a%2Bb', fragment: '' }
  const fragment = String(renewalFragment(oauthReturn, 1_798_174_800_000))
  expect(readRenewal(`#${fragment}`)).toEqual({ oauthReturn, returnedAt: 1_798_174_800_000 })
  for (const invalid of [
    `${fragment}&other=1`,
    `${fragment}&returnedAt=1`,
    String(renewalFragment(oauthReturn, 0)),
    String(renewalFragment({ query: 'code=a', fragment: '' }, 1)),
  ])
    expect(() => readRenewal(invalid)).toThrow()
})

it.each([
  '',
  '*',
  'null',
  'http://app.test',
  'https://app.test/',
  'https://app.test:443',
  'https://u@app.test',
])(
  'rejects invalid Application origin %s before accepting Prover [TEST-CCDP-04]',
  (applicationOrigin) => {
    expect(() =>
      readProver(String(proverFragment(id, applicationOrigin, { query: '', fragment: '' }, BEGAN))),
    ).toThrow()
  },
)
