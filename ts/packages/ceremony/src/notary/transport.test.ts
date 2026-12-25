import { describe, expect, it, vi } from 'vitest'
import { utf8 } from '../testing/index.js'
import { frame, frameJson } from './fixtures/attestation.js'
import {
  decodeAttestationFrame,
  deriveNotaryWebSocketUrl,
  socketIo,
  waitForOpen,
} from './transport.js'

// Exact `write_msg` output for the smoke vector in libid-org/notary PR #6 at
// d449da1e380a70c04d291d34bf0fe2bcf876d9ba (176-byte compact serde JSON).
const CANONICAL_FRAME = Uint8Array.from(
  Buffer.from(
    '000000b07b2261747465737465645f64617461223a5b312c322c335d2c226e6f746172795f7369676e6174757265223a5b342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c342c345d7d',
    'hex',
  ),
)

const validPayload = (signature: unknown = new Array(65).fill(4)) => ({
  attested_data: [1, 2, 3],
  notary_signature: signature,
})

describe('deriveNotaryWebSocketUrl', () => {
  it.each([
    ['https://notary.testnet.lib.id', 'wss://notary.testnet.lib.id/notarize-proxy'],
    ['http://localhost:4687', 'ws://localhost:4687/notarize-proxy'],
    ['http://127.0.0.1:4687', 'ws://127.0.0.1:4687/notarize-proxy'],
    ['https://notary.example:7048', 'wss://notary.example:7048/notarize-proxy'],
  ])('derives the fixed proxy route from %s', (address, expected) => {
    expect(deriveNotaryWebSocketUrl(address)).toBe(expected)
  })

  it.each([
    'http://notary.example',
    'http://localhost.evil.test',
    'http://192.168.1.1',
    'http://localhost:4687/',
    'http://user@localhost:4687',
    'ws://notary.example',
    'wss://notary.example',
    'ftp://notary.example',
    'https://user@notary.example',
    'https://notary.example/',
    'https://notary.example/notarize-proxy',
    'https://notary.example/other',
    'https://notary.example?',
    'https://notary.example?sessionId=1',
    'https://notary.example#',
    'https://notary.example#fragment',
    'notary.example',
  ])('rejects %s', (address) => {
    expect(() => deriveNotaryWebSocketUrl(address)).toThrow(
      /canonical HTTPS or localhost HTTP origin/,
    )
  })
})

describe('decodeAttestationFrame', () => {
  it('decodes the canonical upstream frame and nothing else', () => {
    expect(decodeAttestationFrame(CANONICAL_FRAME)).toEqual({
      attestedData: Uint8Array.from([1, 2, 3]),
      signature: new Uint8Array(65).fill(4),
    })
  })

  it.each<[string, Uint8Array, RegExp]>([
    ['truncated length', new Uint8Array(3), /truncated length/],
    ['truncated payload', CANONICAL_FRAME.slice(0, -1), /truncated payload/],
    ['trailing byte', Uint8Array.from([...CANONICAL_FRAME, 0]), /trailing bytes/],
    ['second frame', Uint8Array.from([...CANONICAL_FRAME, ...CANONICAL_FRAME]), /trailing bytes/],
    ['oversize declaration', Uint8Array.from([0, 160, 0, 1]), /payload exceeds size limit/],
    ['invalid UTF-8', frame(Uint8Array.from([0xff])), /malformed JSON/],
    ['invalid JSON', frame(utf8('{')), /malformed JSON/],
    ['unknown field', frameJson({ ...validPayload(), other: [] }), /exactly/],
    ['missing field', frameJson({ attested_data: [1] }), /exactly/],
    ['short signature', frameJson(validPayload(new Array(64).fill(4))), /exactly 65/],
    ['long signature', frameJson(validPayload(new Array(66).fill(4))), /exactly 65/],
    ['negative byte', frameJson({ ...validPayload(), attested_data: [-1] }), /byte element/],
    ['large byte', frameJson({ ...validPayload(), attested_data: [256] }), /byte element/],
    ['fractional byte', frameJson({ ...validPayload(), attested_data: [1.5] }), /byte element/],
    ['string byte', frameJson({ ...validPayload(), attested_data: ['1'] }), /byte element/],
    ['empty attested data', frameJson({ ...validPayload(), attested_data: [] }), /byte array/],
    [
      'oversize attested data',
      frameJson({ ...validPayload(), attested_data: new Array(2 * 1024 * 1024 + 1).fill(0) }),
      /invalid byte array/,
    ],
  ])('rejects %s', (_name, bytes, reason) => {
    expect(() => decodeAttestationFrame(bytes)).toThrow(reason)
  })
})

describe('socketIo', () => {
  const closing = (code: number, reason: string, wasClean: boolean) =>
    Object.assign(new Event('close'), { code, reason, wasClean })

  it.each([
    ['a session end', closing(1005, '', true), undefined],
    ['a normal close', closing(1000, '', true), undefined],
    ['a lost connection', closing(1006, '', false), '1006 silent 0.0 s'],
    ['an abort', closing(1011, 'UPSTREAM_CONNECT_FAILED', true), '1011 UPSTREAM_CONNECT_FAILED'],
  ])('ends reading at %s, naming any other close', async (_, event, closed) => {
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const socket = new EventTarget() as WebSocket
    const io = socketIo(socket)
    const read = io.read()
    socket.dispatchEvent(event)
    await expect(read).resolves.toBeNull()
    expect(io.closed).toBe(closed)
    vi.restoreAllMocks()
  })

  it.each([
    [true, 0, '1006 silent 12.5 s'],
    [false, 2049, '1006 silent 12.5 s unsent 3 KB offline'],
  ])(
    'tells how long a lost connection was silent, what it left unsent, and whether the browser was offline (online %s)',
    (onLine, bufferedAmount, closed) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
      vi.stubGlobal('navigator', { onLine })
      const socket = Object.assign(new EventTarget(), { bufferedAmount }) as WebSocket
      const io = socketIo(socket)
      clock.mockReturnValue(3_000)
      socket.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(1) }))
      clock.mockReturnValue(15_500)
      socket.dispatchEvent(closing(1006, '', false))
      expect(io.closed).toBe(closed)
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    },
  )
})

describe('waitForOpen', () => {
  it('names how long a failed open took', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(20_400)
    const socket = Object.assign(new EventTarget(), { readyState: 0 }) as WebSocket
    const open = waitForOpen(socket)
    socket.dispatchEvent(new Event('error'))
    await expect(open).rejects.toThrow('Notary WebSocket failed to open after 19400 ms')
    vi.restoreAllMocks()
  })
})
