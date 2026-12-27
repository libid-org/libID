import { hasExactKeys, isOrigin } from '../primitives.js'
import type { CeremonyId } from './navigation.js'

/** One entry per ceremony, so popups that write at once lose none of their notes. */
const KEY_PREFIX = 'libid-ccdp/opener/'
const MAX_AGE_MS = 10 * 60_000
const MAX_NOTES = 8

/** Who opened a ceremony, kept at the CCDP origin for a return that finds no opener. */
interface OpenerNote {
  readonly origin: string
  /** Unix time in milliseconds. */
  readonly at: number
}

/** A stored value is input: a malformed, expired or future note reads as none. */
function readNote(key: string): OpenerNote | null {
  try {
    const note: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!hasExactKeys(note, ['origin', 'at']) || typeof note.at !== 'number') return null
    const age = Date.now() - note.at
    return isOrigin(note.origin) && age >= 0 && age <= MAX_AGE_MS
      ? { origin: note.origin, at: note.at }
      : null
  } catch {
    return null
  }
}

/** The notes that are still good; all others go. */
function sweep(): { key: string; at: number }[] {
  const live: { key: string; at: number }[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(KEY_PREFIX)) continue
    const note = readNote(key)
    if (note) live.push({ key, at: note.at })
    else localStorage.removeItem(key)
  }
  return live
}

/**
 * Note the authenticated origin that opened a ceremony. The first origin stays: a second one with
 * the same ID changes nothing. Storage that is off or full changes nothing for the ceremony.
 */
export function noteOpener(ceremonyId: CeremonyId, origin: unknown): void {
  if (!isOrigin(origin)) return
  try {
    const live = sweep()
    const key = KEY_PREFIX + ceremonyId
    if (live.some((note) => note.key === key)) return
    live.sort((a, b) => b.at - a.at)
    for (const old of live.slice(MAX_NOTES - 1)) localStorage.removeItem(old.key)
    localStorage.setItem(key, JSON.stringify({ origin, at: Date.now() } satisfies OpenerNote))
  } catch {
    /* A ceremony runs without the note. */
  }
}

/** Take the note of a ceremony, once: it is gone whether or not it is still good. */
export function takeOpener(ceremonyId: CeremonyId): string | null {
  const key = KEY_PREFIX + ceremonyId
  const note = readNote(key)
  try {
    localStorage.removeItem(key)
    sweep()
  } catch {
    return null
  }
  return note?.origin ?? null
}
