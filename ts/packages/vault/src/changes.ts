const CHANGED = 'changed'
const CHANNEL_PREFIX = 'libid-vault:'

/**
 * Best-effort, data-free change notification channel shared across tabs and frames
 * using the same vault database. Messages carry no secrets or state — listeners re-read storage.
 */
export class Changes {
  readonly #channel: BroadcastChannel | undefined
  readonly #listeners = new Set<() => void>()
  #closed = false

  constructor(name: string) {
    if (typeof BroadcastChannel === 'function') {
      try {
        this.#channel = new BroadcastChannel(`${CHANNEL_PREFIX}${name}`)
        this.#channel.onmessage = (event: MessageEvent<unknown>) => {
          if (event.data === CHANGED) this.#dispatch()
        }
      } catch {
        // Best-effort: opaque or sandboxed origins may disallow BroadcastChannel.
        this.#channel = undefined
      }
    }
  }

  subscribe(listener: () => void): () => void {
    const entry = () => listener()
    this.#listeners.add(entry)
    return () => {
      this.#listeners.delete(entry)
    }
  }

  /** Broadcasts to other contexts and invokes local listeners. Call only after commit. */
  notify(): void {
    if (this.#closed) return
    try {
      this.#channel?.postMessage(CHANGED)
    } catch {
      // Best-effort: never fail an already-committed write.
    }
    this.#dispatch()
  }

  close(): void {
    this.#closed = true
    this.#listeners.clear()
    try {
      this.#channel?.close()
    } catch {
      // Ignore already-closed channel.
    }
  }

  #dispatch(): void {
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue
      try {
        listener()
      } catch (error) {
        if (typeof globalThis.reportError === 'function') {
          globalThis.reportError(error)
        }
      }
    }
  }
}
