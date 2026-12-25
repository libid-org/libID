import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WARM_PATH } from '../../assets/keys.js'
import { cool, WARM_FRAME_LIFETIME_MS, warm, warmAge } from './warm.js'

const CCDP = 'https://ccdp.test'
const OTHER = 'https://other-ccdp.test'

/** A frame element that records every property the module assigns and the styles it sets. */
function fakeFrame(children: Set<unknown>) {
  const state = {
    assigned: new Set<PropertyKey>(),
    attributes: vi.fn(),
    styles: new Map<string, [string, string | undefined]>(),
    connected: false,
  }
  const target = {
    style: {
      setProperty: (name: string, value: string, priority?: string) =>
        state.styles.set(name, [value, priority]),
    },
    setAttribute: state.attributes,
    get isConnected() {
      return state.connected
    },
    remove() {
      state.connected = false
      children.delete(frame)
    },
  }
  const frame: typeof target & Record<string, unknown> = new Proxy(target, {
    set(object, key, value) {
      state.assigned.add(key)
      Reflect.set(object, key, value)
      return true
    },
  })
  return { frame, state }
}

/** A document and window: a body that holds frames, a ready state, and the window's load listeners. */
function fakePage(readyState: DocumentReadyState = 'complete') {
  const listeners: (() => void)[] = []
  const created: ReturnType<typeof fakeFrame>[] = []
  type Parent = { append(frame: unknown): void } | null
  const parent = {
    append(frame: unknown) {
      const made = created.find((c) => c.frame === frame)!
      made.state.connected = true
      page.children.add(frame)
    },
  }
  const children = new Set<unknown>()
  const page = {
    children,
    created,
    listeners,
    parent,
    document: {
      readyState,
      body: parent as Parent,
      documentElement: null as Parent,
      createElement: vi.fn((tag: string) => {
        expect(tag).toBe('iframe')
        const made = fakeFrame(children)
        created.push(made)
        return made.frame
      }),
    },
    window: {
      addEventListener: vi.fn((type: string, listener: () => void, options: unknown) => {
        expect([type, options]).toEqual(['load', { once: true }])
        listeners.push(listener)
      }),
    },
    load() {
      page.document.readyState = 'complete'
      for (const listener of listeners.splice(0)) listener()
    },
  }
  vi.stubGlobal('document', page.document)
  vi.stubGlobal('window', page.window)
  return page
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(performance, 'now').mockReturnValue(1000)
})

afterEach(() => {
  cool(CCDP)
  cool(OTHER)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('warm frame [LIBID-MOD-022]', () => {
  it('keeps one frame per CCDP origin, however often a client asks', () => {
    const page = fakePage()
    warm(CCDP)
    warm(CCDP)
    expect(page.created).toHaveLength(1)
    warm(OTHER)
    expect(page.created).toHaveLength(2)
    expect([...page.children]).toEqual(page.created.map((c) => c.frame))
    expect(page.created.map((c) => c.frame.src)).toEqual([CCDP + WARM_PATH, OTHER + WARM_PATH])
  })

  it('frames the exact page, without a referrer, inert, rendered at one pixel, and with no other attribute', () => {
    const page = fakePage()
    warm(CCDP)
    const [{ frame, state }] = page.created
    expect(frame.src).toBe(`${CCDP}/ccdp/warm.html`)
    expect(frame.referrerPolicy).toBe('no-referrer')
    expect(frame.inert).toBe(true)
    // No hidden, name, sandbox, allow, credentialless or loading: only these three.
    expect([...state.assigned].sort()).toEqual(['inert', 'referrerPolicy', 'src'])
    expect(state.attributes).not.toHaveBeenCalled()
    expect(Object.fromEntries(state.styles)).toEqual({
      position: ['fixed', 'important'],
      top: ['0', 'important'],
      left: ['0', 'important'],
      width: ['1px', 'important'],
      height: ['1px', 'important'],
      border: ['0', 'important'],
      opacity: ['0', 'important'],
      'pointer-events': ['none', 'important'],
    })
  })

  it('adds nothing without a document, in a browser built into another app, or in WebKit', () => {
    expect(() => warm(CCDP)).not.toThrow()
    expect(warmAge(CCDP)).toBeUndefined()
    const page = fakePage()
    vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Android WebView' }] } })
    warm(CCDP)
    for (const userAgent of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
    ]) {
      vi.stubGlobal('navigator', { userAgent })
      warm(CCDP)
    }
    expect(page.created).toHaveLength(0)
    expect(warmAge(CCDP)).toBeUndefined()
    // Chromium and Firefox get it.
    for (const userAgent of [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    ]) {
      vi.stubGlobal('navigator', { userAgent })
      cool(CCDP)
      warm(CCDP)
    }
    expect(page.created).toHaveLength(2)
  })

  it("waits for the page's load event, counting as present meanwhile, and reports its age only once in", () => {
    const page = fakePage('interactive')
    warm(CCDP)
    expect(page.created).toHaveLength(1)
    expect(page.children.size).toBe(0)
    expect(warmAge(CCDP)).toBeUndefined()
    warm(CCDP)
    expect(page.created).toHaveLength(1)
    expect(page.window.addEventListener).toHaveBeenCalledTimes(1)
    page.load()
    expect(page.children.size).toBe(1)
    vi.mocked(performance.now).mockReturnValue(1234.6)
    expect(warmAge(CCDP)).toBe(235)
  })

  it('never adds a frame removed before the load event', () => {
    const page = fakePage('loading')
    warm(CCDP)
    cool(CCDP)
    page.load()
    expect(page.children.size).toBe(0)
  })

  it('replaces a frame page code removed', () => {
    const page = fakePage()
    warm(CCDP)
    page.created[0].frame.remove()
    expect(warmAge(CCDP)).toBeUndefined()
    warm(CCDP)
    expect(page.created).toHaveLength(2)
    expect([...page.children]).toEqual([page.created[1].frame])
    expect(warmAge(CCDP)).toBe(0)
  })

  it('removes the frame five minutes after the last request for it', () => {
    const page = fakePage()
    expect(WARM_FRAME_LIFETIME_MS).toBe(300_000)
    warm(CCDP)
    vi.advanceTimersByTime(200_000)
    warm(CCDP)
    vi.advanceTimersByTime(200_000)
    expect(page.created).toHaveLength(1)
    expect(page.children.size).toBe(1)
    vi.advanceTimersByTime(100_000)
    expect(page.children.size).toBe(0)
    expect(warmAge(CCDP)).toBeUndefined()
    warm(CCDP)
    expect(page.created).toHaveLength(2)
  })

  it('removes the frame once, idempotently, even after page code removed it', () => {
    const page = fakePage()
    cool(CCDP)
    warm(CCDP)
    page.created[0].frame.remove()
    cool(CCDP)
    cool(CCDP)
    expect(page.children.size).toBe(0)
    warm(CCDP)
    cool(CCDP)
    expect(page.children.size).toBe(0)
    // Nothing is left to remove the next frame early.
    warm(CCDP)
    vi.advanceTimersByTime(WARM_FRAME_LIFETIME_MS - 1)
    expect(page.children.size).toBe(1)
  })

  it('reports no age when page code makes the frame throw', () => {
    const page = fakePage()
    warm(CCDP)
    Object.defineProperty(page.created[0].frame, 'isConnected', {
      get() {
        throw new Error('trap')
      },
    })
    expect(warmAge(CCDP)).toBeUndefined()
  })

  it('swallows a page that refuses the frame', () => {
    const page = fakePage()
    page.document.createElement.mockImplementationOnce(() => {
      throw new Error('refused')
    })
    expect(() => warm(CCDP)).not.toThrow()
    expect(warmAge(CCDP)).toBeUndefined()
    // A document without a body or root element.
    page.document.body = null
    expect(() => warm(CCDP)).not.toThrow()
    expect(warmAge(CCDP)).toBeUndefined()
    vi.advanceTimersByTime(WARM_FRAME_LIFETIME_MS)
    expect(page.children.size).toBe(0)
    // Without a body, the root element holds it.
    page.document.documentElement = page.parent
    warm(CCDP)
    expect(page.children.size).toBe(1)
  })
})
