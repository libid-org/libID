import { keccak_256 } from '@noble/hashes/sha3.js'
import { describe, expect, it } from 'vitest'
import { b64urlEncode } from '../primitives.js'
import {
  deriveAuthorizationDigest,
  deriveCodeChallenge,
  deriveCodeVerifier,
} from './authorization.js'

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

// The ceremony-common §5 conformance vector (TEST-COMMON-01).
const operationDomain = keccak_256(new TextEncoder().encode('libid.claim-identity'))

const authorizationNonce = new Uint8Array(32).fill(0x55)

const transactionData = new Uint8Array([0x00, 0x01, 0x02, 0x03])

describe('[TEST-COMMON-01] authorization digest', () => {
  it('reproduces the §5 conformance vector exactly', () => {
    expect(hex(operationDomain)).toBe(
      'cb29bed0428519ef88a3d670e8203db76e06f41aca3e684e2c63b516c9b93e1b',
    )
    const digest = deriveAuthorizationDigest({
      operationDomain,
      platformCeremonyVersion: 1,
      authorizationNonce,
      transactionData,
    })
    expect(hex(digest)).toBe('24083f6c849372d1fa0a95615a7b2b6a888edef92e9fa2bebd520b2f536e9350')
  })

  it('[TEST-COMMON-04] distinct nonces over identical transaction data yield distinct digests', () => {
    const base = { operationDomain, platformCeremonyVersion: 1, transactionData }
    const a = deriveAuthorizationDigest({ ...base, authorizationNonce })
    const b = deriveAuthorizationDigest({
      ...base,
      authorizationNonce: new Uint8Array(32).fill(0x56),
    })
    expect(hex(a)).not.toBe(hex(b))
  })

  it('rejects values that do not fit their fixed-width field', () => {
    const base = {
      operationDomain,
      platformCeremonyVersion: 1,
      authorizationNonce,
      transactionData,
    }
    expect(() =>
      deriveAuthorizationDigest({ ...base, operationDomain: operationDomain.slice(1) }),
    ).toThrow(/32 bytes/)
    expect(() =>
      deriveAuthorizationDigest({ ...base, authorizationNonce: new Uint8Array(31) }),
    ).toThrow(/32 bytes/)
    for (const version of [-1, 1.5, 0x10000, Number.NaN]) {
      expect(() =>
        deriveAuthorizationDigest({ ...base, platformCeremonyVersion: version }),
      ).toThrow(/16-bit/)
    }
  })

  it('is a pure function of its inputs', () => {
    const args = {
      operationDomain,
      platformCeremonyVersion: 1,
      authorizationNonce,
      transactionData,
    }
    expect(hex(deriveAuthorizationDigest(args))).toBe(hex(deriveAuthorizationDigest(args)))
  })
})

// The Operation List vector of chain profiles §3.3, as its twelve literal words.
describe('[TEST-COMMON-02B] operation list digest', () => {
  const words = [
    '0000000000000000000000000000000000000000000000000000000000000020',
    '0000000000000000000000000000000000000000000000000000000000000002',
    '0000000000000000000000000000000000000000000000000000000000000040',
    '00000000000000000000000000000000000000000000000000000000000000c0',
    '4d59cd4487de0a5957f8c83addaac7a1238175aa5c29eeea2fbef57a8f5165ac',
    '0000000000000000000000000000000000000000000000000000000000000040',
    '0000000000000000000000000000000000000000000000000000000000000020',
    '0000000000000000000000001111111111111111111111111111111111111111',
    '6b8fd3a153cb2bc403041d7ca7d029d031243d8143d49a248230df9dd07fb723',
    '0000000000000000000000000000000000000000000000000000000000000040',
    '0000000000000000000000000000000000000000000000000000000000000001',
    'ff00000000000000000000000000000000000000000000000000000000000000',
  ]
  const bytesOf = (w: string[]) =>
    Uint8Array.from(w.join('').match(/../g) ?? [], (b) => Number.parseInt(b, 16))
  const keccakUtf8 = (s: string) => hex(keccak_256(new TextEncoder().encode(s)))
  const digestOf = (transactionData: Uint8Array) =>
    hex(
      deriveAuthorizationDigest({
        operationDomain: keccak_256(new TextEncoder().encode('libid.operations')),
        platformCeremonyVersion: 1,
        authorizationNonce,
        transactionData,
      }),
    )

  it('names the domains the spec names', () => {
    expect(keccakUtf8('libid.operations')).toBe(
      '60b329d7366897b03545eb9f63f4a707253258ee2e1cd0ba3a8973aa4959e967',
    )
    expect(words[4]).toBe(keccakUtf8('libid.bind-identity'))
    expect(words[8]).toBe(keccakUtf8('libid.test.a'))
  })

  it('reproduces the vector digest exactly', () => {
    const listData = bytesOf(words)
    expect(listData.length).toBe(384)
    expect(digestOf(listData)).toBe(
      '872d461409ba5b7731cc6aaf6abe7522b5f985d69ca66eb333e02e008e3ae496',
    )
  })

  it('reproduces the one-entry bind list digest exactly', () => {
    const one = '0000000000000000000000000000000000000000000000000000000000000001'
    const firstEntry = '0000000000000000000000000000000000000000000000000000000000000020'
    const bindOnly = bytesOf([words[0], one, firstEntry, ...words.slice(4, 8)])
    expect(bindOnly.length).toBe(224)
    expect(digestOf(bindOnly)).toBe(
      '36de6c95183d8017fd4cd613a64c0862ebf9272ff69c4d5261492d6905305fad',
    )
  })
})

describe('[TEST-COMMON-07] PKCE derivation', () => {
  const digest = deriveAuthorizationDigest({
    operationDomain,
    platformCeremonyVersion: 1,
    authorizationNonce,
    transactionData,
  })

  it('reproduces the §7 conformance vector exactly [LIBID-OAUTH-016]', () => {
    const verifier = deriveCodeVerifier(digest, authorizationNonce)
    expect(verifier).toBe('rx2URZOjavkbyhw8BXSYLcJRjifbdVFcolqJK7HBVGQ')
    expect(deriveCodeChallenge(verifier)).toBe('L6b8OlTpVUwPgkYcOYwl-iZdsMj1AN4bN_-DTAPNsX0')
  })

  it('always yields exactly 43 unpadded base64url characters', () => {
    for (const fill of [0, 1, 0x7f, 0xff]) {
      const verifier = deriveCodeVerifier(digest, new Uint8Array(32).fill(fill))
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(deriveCodeChallenge(verifier)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    }
  })

  it('rejects inputs of the wrong width', () => {
    expect(() => deriveCodeVerifier(digest.slice(1), authorizationNonce)).toThrow(/32 bytes/)
    expect(() => deriveCodeVerifier(digest, new Uint8Array(16))).toThrow(/32 bytes/)
  })

  it('matches the §3.1 Google nonce encoding of the same digest [TEST-PLAT-01]', () => {
    // Google carries the digest itself, base64url-encoded, as the OIDC nonce.
    expect(b64urlEncode(digest)).toBe('JAg_bISTctH6CpVhWnsraoiO3vkun6K-vVILL1Nuk1A')
  })
})

// The native serializer used by the authorization and token request builders.
it('reproduces the §6 canonical form vector [TEST-COMMON-05]', () => {
  expect(
    new URLSearchParams([
      ['label', 'A B'],
      ['redirect_uri', 'https://redirect.example/oauth/redirect'],
      ['state', '_-~'],
    ]).toString(),
  ).toBe('label=A+B&redirect_uri=https%3A%2F%2Fredirect.example%2Foauth%2Fredirect&state=_-%7E')
})
