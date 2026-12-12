import { describe, expect, it } from 'vitest'
import {
  DATA,
  muxFrame as frame,
  PING,
  type RecordedFrame,
  SHAPED_150_KBIT_130_MS,
  UNSHAPED,
  WINDOW_UPDATE,
} from './fixtures/setup-turns.js'
import { FrameReader, SetupTurns } from './turns.js'

function replay(frames: readonly RecordedFrame[]): Record<string, number> {
  const turns = new SetupTurns()
  for (const [time, direction, tag, length] of frames) turns[direction](frame(tag, length), time)
  return turns.attributes()
}

describe('FrameReader', () => {
  it('reads a header split across chunks and skips a payload split across chunks', () => {
    const reader = new FrameReader()
    const bytes = new Uint8Array([...frame(DATA, 5), ...frame(WINDOW_UPDATE, 262_144)])
    expect(reader.frames(bytes.subarray(0, 9))).toEqual([])
    expect(reader.frames(bytes.subarray(9, 16))).toEqual([{ tag: DATA, length: 5 }])
    expect(reader.frames(bytes.subarray(16, 25))).toEqual([])
    expect(reader.frames(bytes.subarray(25))).toEqual([{ tag: WINDOW_UPDATE, length: 262_144 }])
  })

  it('reads several frames from one chunk', () => {
    const bytes = new Uint8Array([
      ...frame(PING, 3_326_049_288),
      ...frame(DATA, 3),
      ...frame(DATA, 1),
    ])
    expect(new FrameReader().frames(bytes)).toEqual([
      { tag: PING, length: 3_326_049_288 },
      { tag: DATA, length: 3 },
      { tag: DATA, length: 1 },
    ])
  })
})

describe('SetupTurns', () => {
  it('measures the recorded unshaped setup', () => {
    expect(replay(UNSHAPED)).toEqual({
      'commit-rtt-ms': expect.closeTo(45.4, 0),
      'up-turn-ms': expect.closeTo(323.3, 0),
      'up-turn-bytes': 1_194_376,
      'notary-turn-ms': expect.closeTo(71.0, 0),
    })
  })

  it('measures the recorded setup at 150 kbit/s up and 130 ms RTT', () => {
    expect(replay(SHAPED_150_KBIT_130_MS)).toEqual({
      'commit-rtt-ms': expect.closeTo(145.1, 0),
      'up-turn-ms': expect.closeTo(68_730.1, 0),
      'up-turn-bytes': 1_194_376,
      'notary-turn-ms': expect.closeTo(171.4, 0),
    })
  })

  it('lets neither WindowUpdate nor Ping end a turn', () => {
    const turns = new SetupTurns()
    turns.sent(frame(DATA, 300_000), 0)
    turns.received(frame(WINDOW_UPDATE, 131_072), 40)
    turns.received(frame(PING, 1), 50)
    turns.sent(frame(DATA, 300_000), 60)
    turns.received(frame(DATA, 20), 900)
    expect(turns.attributes()).toEqual({
      'commit-rtt-ms': 900,
      'up-turn-ms': 900,
      'up-turn-bytes': 600_000,
    })
  })

  it("ends a turn at the notary's first Data frame, however many follow", () => {
    const turns = new SetupTurns()
    turns.sent(frame(DATA, 3_221), 0)
    turns.received(frame(DATA, 16_384), 80)
    turns.received(frame(DATA, 16_384), 400)
    expect(turns.attributes()).toEqual({
      'commit-rtt-ms': 80,
      'up-turn-ms': 80,
      'up-turn-bytes': 3_221,
    })
  })

  it('leaves out a turn the notary never answered and stops at attributes', () => {
    const turns = new SetupTurns()
    turns.sent(frame(DATA, 45), 10)
    turns.received(frame(DATA, 8), 55)
    turns.sent(frame(DATA, 137), 60)
    const attributes = turns.attributes()
    turns.received(frame(DATA, 36), 5_000)
    expect(attributes).toEqual({
      'commit-rtt-ms': 45,
      'up-turn-ms': 45,
      'up-turn-bytes': 45,
      'notary-turn-ms': 45,
    })
    expect(turns.attributes()).toEqual(attributes)
  })

  it('measures nothing without an answered turn', () => {
    const turns = new SetupTurns()
    turns.sent(frame(PING, 1), 0)
    turns.sent(frame(DATA, 45), 1)
    expect(turns.attributes()).toEqual({})
  })
})
