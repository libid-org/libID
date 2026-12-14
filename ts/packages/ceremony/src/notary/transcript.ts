import { FIELD_NAME, latin1 } from './http.js'
import type { ByteRange } from './protocol.js'

// JSON permits only space, tab, LF and CR between tokens.
const JSON_WHITESPACE = [0x20, 0x09, 0x0a, 0x0d]
const JSON_QUOTE = 0x22

/** A comma or closing brace ends an object member. */
export const JSON_MEMBER_END = [0x2c, 0x7d]

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Reject a transcript that breaks its layout; offsets never leave the original bytes. */
export function invalidTranscript(reason: string): never {
  throw new Error(`Invalid transcript: ${reason}`)
}

/** JSON whitespace only; offsets always remain relative to the original bytes. */
export function skipJsonWhitespace(bytes: Uint8Array, start: number): number {
  while (JSON_WHITESPACE.includes(bytes[start])) start++
  return start
}

/** The received bytes every proof reveals ahead of the body: the status and the head's end. */
const OK_STATUS = 'HTTP/1.1 200 '
const HEAD_END = '\r\n\r\n'

/** JSON structural bytes: `:`, `,`, `{`, `}`, `[`, `]`. */
const JSON_STRUCTURAL = [0x3a, 0x2c, 0x7b, 0x7d, 0x5b, 0x5d]

/** A member's whole range, where its value starts, and the value's bytes. */
export interface Member {
  range: ByteRange
  valueStart: number
  value: Uint8Array
}

/**
 * A notarized response as the Platform Verifier reads it: `HTTP/1.1 200 ` at offset 0, the head
 * ending at its first CRLFCRLF, and each member found by its delimiter, which must occur exactly
 * once in the body after JSON whitespace beside a structural byte is removed (REQ-COMMON-19F).
 * Offsets are always offsets into the received bytes.
 */
export class Response {
  /** The status and the head's end, revealed in every proof. */
  readonly head: ByteRange[]
  /** The body after whitespace removal, one Latin-1 code unit per byte. */
  readonly #body: string
  /** The received offset of each byte of `#body`. */
  readonly #offsets: number[]

  constructor(readonly received: Uint8Array) {
    const text = latin1.decode(received)
    if (!text.startsWith(OK_STATUS)) invalidTranscript('status is not HTTP/1.1 200')
    const headEnd = text.indexOf(HEAD_END)
    if (headEnd < 0) invalidTranscript('response head terminator is missing')
    this.head = [
      { start: 0, end: OK_STATUS.length },
      { start: headEnd, end: headEnd + HEAD_END.length },
    ]
    const bodyStart = headEnd + HEAD_END.length
    const kept: number[] = []
    for (let at = bodyStart; at < received.length; ) {
      let end = at
      while (JSON_WHITESPACE.includes(received[end])) end++
      if (end === at) {
        kept.push(at++)
        continue
      }
      const beside =
        (at > bodyStart && JSON_STRUCTURAL.includes(received[at - 1])) ||
        JSON_STRUCTURAL.includes(received[end])
      if (!beside) for (let space = at; space < end; space++) kept.push(space)
      at = end
    }
    this.#offsets = kept
    this.#body = kept.map((at) => text[at]).join('')
  }

  /** The received offset of the last byte of `delimiter`, its sole occurrence in the body. */
  #delimiter(delimiter: string, name: string): { start: number; last: number } {
    const at = this.#body.indexOf(delimiter)
    if (at < 0) return invalidTranscript(`${name} is missing`)
    if (this.#body.includes(delimiter, at + 1)) return invalidTranscript(`${name} is duplicated`)
    return { start: this.#offsets[at], last: this.#offsets[at + delimiter.length - 1] }
  }

  /** A string member, found by its `"name":"` delimiter, through its closing quote. */
  string(name: string): Member {
    const { start, last } = this.#delimiter(`"${name}":"`, name)
    return this.#quoted(name, start, last + 1)
  }

  /**
   * An id member, found by its `"name":` delimiter: a quoted string through its closing quote, or
   * integer digits through the `,` or `}` that ends the member.
   */
  id(name: string, quoted: boolean): Member {
    const { start, last } = this.#delimiter(`"${name}":`, name)
    const valueStart = skipJsonWhitespace(this.received, last + 1)
    if (quoted) {
      if (this.received[valueStart] !== JSON_QUOTE) invalidTranscript(`${name} is not a string`)
      return this.#quoted(name, start, valueStart + 1)
    }
    let end = valueStart
    while (this.received[end] >= 0x30 && this.received[end] <= 0x39) end++
    const value = this.received.subarray(valueStart, end)
    end = skipJsonWhitespace(this.received, end)
    if (!JSON_MEMBER_END.includes(this.received[end]))
      invalidTranscript(`${name} is not an integer`)
    return { value, valueStart, range: { start, end: end + 1 } }
  }

  #quoted(name: string, start: number, valueStart: number): Member {
    const end = this.received.indexOf(JSON_QUOTE, valueStart)
    if (end < 0) return invalidTranscript(`${name} is unterminated`)
    return {
      range: { start, end: end + 1 },
      valueStart,
      value: this.received.slice(valueStart, end),
    }
  }
}

/** Case-fold a request field name, treating `_` as `-` as servers may for forbidden names. */
export function requestFieldName(name: string, reason: string): string {
  if (!FIELD_NAME.test(name)) invalidTranscript(reason)
  return name.toLowerCase().replaceAll('_', '-')
}

export function decodePrintable(value: Uint8Array, name: string, maximum: number): string {
  if (value.length === 0 || value.length > maximum)
    return invalidTranscript(`${name} length is invalid`)
  for (const byte of value)
    if (byte < 0x20 || byte > 0x7e) invalidTranscript(`${name} is not printable ASCII`)
  return decoder.decode(value)
}
