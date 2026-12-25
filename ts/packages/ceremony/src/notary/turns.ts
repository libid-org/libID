/**
 * Timing of the notary setup's turns, read from the tlsn-mux frames on the notary socket.
 *
 * A turn runs from the first Data frame the prover writes after the notary's last answer to the
 * notary's next Data frame. Flow control (WindowUpdate) and Ping frames never end a turn: the
 * notary sends WindowUpdates while it receives a large upload.
 */

/** tlsn-mux frame header (tlsn-utils `mux/mux/src/frame/header.rs`): tag, flags, length, stream. */
const HEADER_BYTES = 14
export const DATA = 0
const LENGTH_OFFSET = 2

/** Turns with less than this many Data bytes each way carry no upload or download of note. */
export const SMALL_TURN_BYTES = 1024

/**
 * TLS application_data (RFC 5246 section 6.2.1). A Proxy session's TLS client, TLS 1.2 only in
 * the pinned SDK, writes its request as its first such record, each record opening a Data frame.
 */
const APPLICATION_DATA = 23

/** A mux frame's tag and length, as one direction of the socket delivers them. */
export interface Frame {
  tag: number
  length: number
}

/** Splits one direction's byte stream into mux frames; headers may span socket messages. */
export class FrameReader {
  #header = new Uint8Array(HEADER_BYTES)
  #headerFill = 0
  #payloadLeft = 0
  #payloadStart = false

  /**
   * The frames whose headers complete within `chunk`; `opened` sees each Data payload's first
   * byte, in whichever chunk it comes.
   */
  frames(chunk: Uint8Array, opened?: (first: number) => void): Frame[] {
    const frames: Frame[] = []
    let at = 0
    while (at < chunk.length) {
      if (this.#payloadLeft > 0) {
        if (this.#payloadStart) opened?.(chunk[at]!)
        this.#payloadStart = false
        const skipped = Math.min(this.#payloadLeft, chunk.length - at)
        this.#payloadLeft -= skipped
        at += skipped
        continue
      }
      const copied = Math.min(HEADER_BYTES - this.#headerFill, chunk.length - at)
      this.#header.set(chunk.subarray(at, at + copied), this.#headerFill)
      this.#headerFill += copied
      at += copied
      if (this.#headerFill < HEADER_BYTES) break
      this.#headerFill = 0
      const tag = this.#header[0]!
      const length = new DataView(this.#header.buffer).getUint32(LENGTH_OFFSET)
      // Only Data frames carry a payload; the other tags use the length field for a value.
      if (tag === DATA) {
        this.#payloadLeft = length
        this.#payloadStart = true
      }
      frames.push({ tag, length })
    }
    return frames
  }
}

interface Turn {
  start: number
  written: number
  answer?: number
  returned: number
}

/**
 * Records setup's turns from the socket's writes and arrivals, until `attributes` is read; after
 * that, `request` resolves once the prover writes its request.
 */
export class SetupTurns {
  readonly #sent = new FrameReader()
  readonly #received = new FrameReader()
  readonly #turns: Turn[] = []
  readonly #request = Promise.withResolvers<void>()
  #ended = false

  /** Resolves at the first TLS application-data record written after setup: the request. */
  readonly request = this.#request.promise

  /** Bytes the prover wrote to the socket at `time` (ms). */
  sent(chunk: Uint8Array, time: number): void {
    const frames = this.#sent.frames(chunk, (first) => {
      if (this.#ended && first === APPLICATION_DATA) this.#request.resolve()
    })
    if (this.#ended) return
    for (const { tag, length } of frames) {
      if (tag !== DATA) continue
      let turn = this.#turns.at(-1)
      if (turn === undefined || turn.answer !== undefined) {
        turn = { start: time, written: 0, returned: 0 }
        this.#turns.push(turn)
      }
      turn.written += length
    }
  }

  /** Bytes the notary's message delivered at `time` (ms). */
  received(chunk: Uint8Array, time: number): void {
    if (this.#ended) return
    for (const { tag, length } of this.#received.frames(chunk)) {
      const turn = this.#turns.at(-1)
      if (tag !== DATA || turn === undefined) continue
      turn.answer ??= time
      turn.returned += length
    }
  }

  /**
   * Ends recording and returns the measured fields; a field without a turn to measure is absent.
   * - `commit-rtt-ms`: the first turn, the commit request and its acceptance.
   * - `up-turn-ms`, `up-turn-bytes`: the turn that wrote the most bytes.
   * - `notary-turn-ms`: the slowest turn under 1 KiB each way.
   */
  attributes(): Record<string, number> {
    this.#ended = true
    const answered = this.#turns.filter((turn) => turn.answer !== undefined)
    const ms = (turn: Turn) => turn.answer! - turn.start
    const attributes: Record<string, number> = {}
    const first = this.#turns[0]
    if (first?.answer !== undefined) attributes['commit-rtt-ms'] = ms(first)
    const upload = answered.reduce<Turn | undefined>(
      (largest, turn) => (largest === undefined || turn.written > largest.written ? turn : largest),
      undefined,
    )
    if (upload) {
      attributes['up-turn-ms'] = ms(upload)
      attributes['up-turn-bytes'] = upload.written
    }
    const small = answered.filter(
      (turn) => turn.written < SMALL_TURN_BYTES && turn.returned < SMALL_TURN_BYTES,
    )
    if (small.length) attributes['notary-turn-ms'] = Math.max(...small.map(ms))
    return attributes
  }
}
