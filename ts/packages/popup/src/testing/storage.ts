import { afterEach, beforeEach, expect, vi } from 'vitest'

/** An empty `localStorage`. */
function fakeStorage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  }
}

/**
 * Gives each test of the calling block an empty `localStorage`, and fails one that leaves something
 * in it: nothing outlives the page, since a failed window fails only its own connection.
 */
export function useFakeStorage(): Storage {
  const storage = fakeStorage()
  beforeEach(() => {
    storage.clear()
    vi.stubGlobal('localStorage', storage)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    expect(storage.length).toBe(0)
  })
  return storage
}
