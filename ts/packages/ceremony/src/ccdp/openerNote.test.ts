import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CeremonyId } from './navigation.js'
import { noteOpener, takeOpener } from './openerNote.js'

const ceremony = (n: number): CeremonyId =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as CeremonyId
const key = (n: number) => `libid-ccdp/opener/${ceremony(n)}`
const minutes = (n: number) => n * 60_000

/** Entries are own enumerable properties, as `Object.keys` reads a browser's `Storage`. */
function memoryStorage(): Storage {
  const methods = {
    getItem(this: Record<string, string>, k: string) {
      return Object.hasOwn(this, k) ? this[k]! : null
    },
    setItem(this: Record<string, string>, k: string, value: string) {
      this[k] = value
    },
    removeItem(this: Record<string, string>, k: string) {
      delete this[k]
    },
  }
  return Object.create(methods)
}

beforeEach(() => {
  vi.useFakeTimers({ now: minutes(1000) })
  vi.stubGlobal('localStorage', memoryStorage())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('gives the noted origin once, to its own ceremony alone [LIBID-BROWSER-036]', () => {
  noteOpener(ceremony(1), 'https://app.test')
  noteOpener(ceremony(2), 'http://localhost:5173')
  expect(takeOpener(ceremony(3))).toBeNull()
  expect(takeOpener(ceremony(1))).toBe('https://app.test')
  expect(takeOpener(ceremony(1))).toBeNull()
  expect(takeOpener(ceremony(2))).toBe('http://localhost:5173')
  expect(Object.keys(localStorage)).toEqual([])
})

it('keeps the first origin noted for a ceremony [LIBID-BROWSER-036]', () => {
  noteOpener(ceremony(1), 'https://app.test')
  noteOpener(ceremony(1), 'https://other.test')
  expect(takeOpener(ceremony(1))).toBe('https://app.test')
})

it.each([null, 'null', 'http://app.test', 'https://app.test/', 'https://app.test/path'])(
  'notes no opener that is not a canonical HTTPS or localhost origin: %s [LIBID-BROWSER-036]',
  (origin) => {
    noteOpener(ceremony(1), origin)
    expect(Object.keys(localStorage)).toEqual([])
  },
)

it('takes a note of ten minutes, and removes an older one without using it [LIBID-BROWSER-036]', () => {
  noteOpener(ceremony(1), 'https://app.test')
  noteOpener(ceremony(2), 'https://app.test')
  vi.advanceTimersByTime(minutes(10))
  expect(takeOpener(ceremony(1))).toBe('https://app.test')
  vi.advanceTimersByTime(1)
  expect(takeOpener(ceremony(2))).toBeNull()
  expect(Object.keys(localStorage)).toEqual([])
})

it.each([
  'not JSON',
  'null',
  '"https://app.test"',
  JSON.stringify({ origin: 'https://app.test' }),
  JSON.stringify({ origin: 'https://app.test', at: '60000000' }),
  JSON.stringify({ origin: 'https://app.test', at: minutes(1000), more: 1 }),
  JSON.stringify({ origin: 'https://app.test', at: minutes(1001) }),
  JSON.stringify({ origin: 'https://app.test/path', at: minutes(1000) }),
  JSON.stringify({ origin: 'javascript:alert(1)//', at: minutes(1000) }),
])('reads a broken note as none and removes it: %s [LIBID-BROWSER-036]', (value) => {
  localStorage.setItem(key(1), value)
  expect(takeOpener(ceremony(1))).toBeNull()
  localStorage.setItem(key(1), value)
  noteOpener(ceremony(2), 'https://app.test')
  expect(Object.keys(localStorage)).toEqual([key(2)])
})

it('sweeps the old notes of other ceremonies as it takes one [LIBID-BROWSER-036]', () => {
  noteOpener(ceremony(1), 'https://app.test')
  vi.advanceTimersByTime(minutes(10) + 1)
  localStorage.setItem(key(2), JSON.stringify({ origin: 'https://app.test', at: Date.now() }))
  expect(takeOpener(ceremony(3))).toBeNull()
  expect(Object.keys(localStorage)).toEqual([key(2)])
})

it('keeps the eight newest notes and touches no other key [LIBID-BROWSER-036]', () => {
  localStorage.setItem('other', 'kept')
  for (let n = 1; n <= 9; n++) {
    noteOpener(ceremony(n), 'https://app.test')
    vi.advanceTimersByTime(1000)
  }
  expect(Object.keys(localStorage)).toEqual(['other', ...[2, 3, 4, 5, 6, 7, 8, 9].map(key)])
})

it.each(['off', 'full'])('runs on when storage is %s [LIBID-BROWSER-036]', (state) => {
  const refuse = () => {
    throw new DOMException('refused', 'QuotaExceededError')
  }
  vi.stubGlobal(
    'localStorage',
    state === 'full'
      ? Object.create({ setItem: refuse, getItem: () => null, removeItem: () => {} })
      : new Proxy({}, { get: refuse, ownKeys: refuse }),
  )
  expect(() => noteOpener(ceremony(1), 'https://app.test')).not.toThrow()
  expect(takeOpener(ceremony(1))).toBeNull()
})
