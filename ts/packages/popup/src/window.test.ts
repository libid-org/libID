import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeRegistration } from './keeper.js'
import { fakePair, noRegistration } from './testing/fakes.js'
import { CurrentWindow, OpenedWindow, PopupWindow, RENAVIGATE_MS, trial } from './window.js'

const ORIGIN = 'https://popup.example'
const DOCUMENT = `${ORIGIN}/prover/x`
const NEXT = `${ORIGIN}/next`
/** The names `open` and `fromAnchor` give popups. */
const NAME = /^popup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** A fake ServiceWorker that activates on demand. */
function worker(state: 'installing' | 'activated') {
  const listeners = new Set<() => void>()
  return {
    state,
    addEventListener: (_: string, l: () => void) => void listeners.add(l),
    removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
    activate() {
      this.state = 'activated'
      for (const l of listeners) l()
    },
  }
}

/** A container with one script registered at any number of scopes. */
function container() {
  const registrations = new Map<string, { scope: string; active: unknown; installing: unknown }>()
  return {
    add(scope: string, w: ReturnType<typeof worker> | null) {
      const registration = {
        scope: `${ORIGIN}${scope}`,
        worker: w, // null until the engine attaches the installing worker
        get active() {
          return this.worker?.state === 'activated' ? this.worker : null
        },
        get installing() {
          return this.worker?.state === 'installing' ? this.worker : null
        },
        waiting: null,
      }
      registrations.set(registration.scope, registration)
      return registration
    },
    // Like the platform: the longest registered scope that prefixes the URL.
    async getRegistration(url: string = DOCUMENT) {
      let best: { scope: string } | undefined
      for (const r of registrations.values()) {
        if (url.startsWith(r.scope) && (!best || r.scope.length > best.scope.length)) best = r
      }
      return best
    },
    async getRegistrations() {
      return [...registrations.values()]
    },
  }
}

function current(sw: ReturnType<typeof container>, scope?: string): CurrentWindow {
  const view = { top: null as unknown, location: new URL(DOCUMENT) }
  view.top = view
  vi.stubGlobal('window', view)
  vi.stubGlobal('navigator', { serviceWorker: sw })
  return PopupWindow.current('', { scope }) as CurrentWindow
}

describe('registration selection [POPUP-KEEPER-005]', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('by default claims from every registration and keeps into the destination controller', async () => {
    const sw = container()
    const root = sw.add('/', worker('activated'))
    const nested = sw.add('/prover/', worker('activated'))
    const popup = current(sw)
    expect(await popup.registrations()).toEqual([root, nested])
    expect(await popup.registrations(NEXT)).toEqual([root])
    expect(await popup.registrations(DOCUMENT)).toEqual([nested])
  })

  it('with a scope uses exactly that registration for both, even under a nested controller', async () => {
    const sw = container()
    const root = sw.add('/', worker('activated'))
    sw.add('/prover/', worker('activated'))
    const popup = current(sw, '/')
    expect(await popup.registrations()).toEqual([root])
    expect(await popup.registrations(DOCUMENT)).toEqual([root])
  })

  it('with a scope substitutes nothing for a missing registration', async () => {
    vi.useFakeTimers()
    const sw = container()
    sw.add('/prover/', worker('activated'))
    const popup = current(sw, '/')
    expect(await popup.registrations()).toEqual([])
    const ready = activeRegistration(async () => (await popup.registrations(NEXT))[0])
    await vi.advanceTimersByTimeAsync(2_500)
    expect(await ready).toBeUndefined()
  })

  it('waits for a root registered and activated after the hop begins', async () => {
    vi.useFakeTimers()
    const sw = container()
    sw.add('/prover/', worker('activated'))
    const popup = current(sw, '/')
    const ready = activeRegistration(async () => (await popup.registrations(NEXT))[0])
    await vi.advanceTimersByTimeAsync(300)
    // Firefox exposes the registration before attaching its worker.
    const root = sw.add('/', null)
    await vi.advanceTimersByTimeAsync(300)
    const installing = worker('installing')
    root.worker = installing
    await vi.advanceTimersByTimeAsync(300)
    let settled = false
    void ready.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false) // found, still installing
    installing.activate()
    expect(await ready).toBe(root)
  })

  it('rejects a cross-origin scope', () => {
    expect(() => current(container(), 'https://other.example/')).toThrow(TypeError)
  })
})

describe('default popup placement [POPUP-WINDOW-005]', () => {
  let open: typeof PopupWindow.open
  let nativeOpen: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.resetModules()
    open = (await import('./window.js')).PopupWindow.open
    nativeOpen = vi.fn(() => ({ closed: false }))
    vi.stubGlobal('window', {
      open: nativeOpen,
      outerWidth: 1280,
      screenX: 80,
      screenY: 40,
      screen: { availWidth: 1600, availLeft: -1600, availTop: 24 },
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('places mixed widths side by side, then staggers without consulting prior handles', () => {
    const first = {
      get closed(): boolean {
        throw new Error('Severed handle')
      },
    }
    nativeOpen.mockReturnValueOnce(first)
    open('width=480,height=720')
    open('innerWidth=600,height=720')
    open('width=480,height=720')
    open('width=480,height=720')
    expect(nativeOpen.mock.calls.map((call) => call[2])).toEqual([
      'popup,width=480,height=720,left=-1600,top=24',
      'popup,innerWidth=600,height=720,left=-1088,top=24',
      'popup,width=480,height=720,left=-1568,top=56',
      'popup,width=480,height=720,left=-1056,top=56',
    ])
  })

  it('uses the final width declaration after normalizing its alias', () => {
    open('width=100,innerWidth=900')
    open('width=480')
    expect(nativeOpen).toHaveBeenLastCalledWith(
      'about:blank',
      expect.stringMatching(NAME),
      'popup,width=480,left=-668,top=24',
    )
  })

  it('keeps explicit positions, including aliases, and blocked opens out of the sequence', () => {
    for (const features of ['left=10', ' TOP = 10', 'ScreenX=-20', 'screenY=40']) {
      open(features)
      expect(nativeOpen).toHaveBeenLastCalledWith(
        'about:blank',
        expect.stringMatching(NAME),
        `popup,${features}`,
      )
    }
    nativeOpen.mockReturnValueOnce(null)
    expect(open('width=480').opened).toBe(false)
    expect(open('width=480').opened).toBe(true)
    expect(nativeOpen.mock.calls.slice(-2).map((call) => call[2])).toEqual([
      'popup,width=480,left=-1600,top=24',
      'popup,width=480,left=-1600,top=24',
    ])
  })

  it('uses opener width when omitted and bounds repeated large-window launches', () => {
    open()
    expect(nativeOpen).toHaveBeenLastCalledWith(
      'about:blank',
      expect.stringMatching(NAME),
      'popup,left=-1600,top=24',
    )
    for (let i = 0; i < 20; i++) {
      open('width=9000')
      const features = nativeOpen.mock.lastCall![2] as string
      expect(features).toMatch(/,left=-1600,top=\d+$/)
      expect(Number(/top=(\d+)/.exec(features)![1])).toBeLessThan(280)
    }
  })
})

describe('PopupWindow', () => {
  const stubWindow = (open: () => unknown) =>
    vi.stubGlobal('window', {
      open,
      outerWidth: 1280,
      screen: { availWidth: 1920, availLeft: 0, availTop: 0 },
    })

  it('PopupWindow.open names each popup freshly, always separate and keeping the opener [POPUP-WINDOW-001]', () => {
    const open = vi.fn((..._: string[]) => null)
    stubWindow(open)
    try {
      PopupWindow.open()
      PopupWindow.open('width=480,height=720')
      expect(open.mock.calls).toEqual([
        ['about:blank', expect.stringMatching(NAME), 'popup,left=0,top=0'],
        ['about:blank', expect.stringMatching(NAME), 'popup,width=480,height=720,left=0,top=0'],
      ])
      expect(open.mock.calls[0][1]).not.toBe(open.mock.calls[1][1])
      expect(() => PopupWindow.open('noopener')).toThrow(TypeError)
      expect(() => PopupWindow.open('width=1,NoReferrer')).toThrow(TypeError)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  describe('fromAnchor [POPUP-WINDOW-002]', () => {
    class Anchor {
      target = ''
      href = ''
      constructor(readonly rel = '') {}
    }
    const click = (currentTarget: unknown) => ({
      currentTarget,
      eventPhase: Event.AT_TARGET as number,
      preventDefault: vi.fn(),
    })
    beforeEach(() => vi.stubGlobal('HTMLAnchorElement', Anchor))
    afterEach(() => vi.unstubAllGlobals())

    it('opens the scripted window first and then suppresses the anchor', () => {
      const open = vi.fn((..._: string[]) => ({ closed: false }))
      stubWindow(open)
      const anchor = new Anchor()
      const event = click(anchor)
      const popup = PopupWindow.fromAnchor(
        event as unknown as MouseEvent,
        'width=480',
      ) as OpenedWindow
      expect(popup.opened).toBe(true)
      expect(event.preventDefault).toHaveBeenCalledOnce()
      expect(anchor.target).toBe(open.mock.calls[0][1])
      expect(popup.anchor).toBeNull()
    })

    it('leaves a blocked activation to the anchor, pointed only while it still dispatches', () => {
      stubWindow(() => null)
      const anchor = new Anchor()
      const event = click(anchor)
      const popup = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect(popup.opened).toBe(false)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(anchor.target).toMatch(NAME)
      popup.pointAnchor(`${NEXT}#a=1`)
      expect(anchor.href).toBe(`${NEXT}#a=1`)
      // After dispatch the anchor has navigated already; a late destination changes nothing.
      event.eventPhase = Event.NONE
      popup.pointAnchor(DOCUMENT)
      expect(anchor.href).toBe(`${NEXT}#a=1`)
    })

    it('refuses, navigating nowhere, an activation that would not keep the opener', () => {
      const open = vi.fn(() => null)
      stubWindow(open)
      for (const [target, features] of [
        [{}, ''],
        [null, ''],
        [new Anchor('noopener'), ''],
        [new Anchor('external noreferrer'), ''],
        [new Anchor('NoOpEnEr'), ''],
        [new Anchor('external\tNoReFeRrEr'), ''],
        [new Anchor(), 'width=480,noopener'],
      ] as const) {
        const event = click(target)
        expect(() => PopupWindow.fromAnchor(event as unknown as MouseEvent, features)).toThrow(
          TypeError,
        )
        expect(event.preventDefault).toHaveBeenCalledOnce()
      }
      expect(open).not.toHaveBeenCalled()
    })
  })

  describe('support [POPUP-WINDOW-006]', () => {
    const storage = new Map<string, string>()
    beforeEach(() => {
      storage.clear()
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      })
    })
    afterEach(() => {
      vi.unstubAllGlobals()
      trial.here = false
      // Nothing outlives the page: a failed window fails only its own connection.
      expect(storage.size).toBe(0)
    })
    const browser = (
      handle: object | null,
      navigator: object,
      app: object = { webkit: { messageHandlers: {} } },
    ) => {
      const open = vi.fn(() => handle)
      vi.stubGlobal('window', {
        open,
        outerWidth: 1280,
        screen: { availWidth: 1920, availLeft: 0, availTop: 0 },
        ...app,
      })
      // A page's global object is its window.
      vi.stubGlobal('webkit', (app as { webkit?: unknown }).webkit)
      vi.stubGlobal('navigator', navigator)
      return open
    }

    it('marks a refusal only under activation, and tries a window again next time', () => {
      for (const [handle, navigator, refused] of [
        [{ closed: false }, {}, false],
        [null, { userActivation: { isActive: true } }, true],
        [null, { userActivation: { isActive: false } }, false],
        // Without the activation API, a missing window may be a block for lack of one.
        [null, {}, false],
      ] as const) {
        const open = browser(handle, navigator)
        expect((PopupWindow.open() as OpenedWindow).refused).toBe(refused)
        expect(open).toHaveBeenCalledOnce()
        // A refusal fails only its own connection: the next creation tries again.
        expect(PopupWindow.supported).toBe(true)
        PopupWindow.open()
        expect(open).toHaveBeenCalledTimes(2)
      }
    })

    it('creates no window in a browser built into another app, until this document tries anyway [POPUP-WINDOW-007]', () => {
      const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15'
      const iPad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
      const chrome = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile'
      for (const [navigator, embedded] of [
        // Rainbow and Rabby disguise their user agent as Chrome's; the brand stays.
        [{ userAgent: chrome, userAgentData: { brands: [{ brand: 'Android WebView' }] } }, true],
        [{ userAgent: 'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36' }, true],
        [{ userAgent: chrome, userAgentData: { brands: [{ brand: 'Google Chrome' }] } }, false],
        // A wallet's WebKit view on iOS has no service workers; Safari and Chrome there have them.
        // (The helper's window carries an app's message handlers, as a wallet's view does.)
        [{ userAgent: iPhone }, true],
        [{ userAgent: iPad, maxTouchPoints: 5 }, true],
        [{ userAgent: iPhone, serviceWorker: {} }, false],
        [{ userAgent: iPad, maxTouchPoints: 0 }, false],
      ] as const) {
        trial.here = false
        const open = browser({ closed: false }, navigator)
        expect([PopupWindow.embedded, PopupWindow.supported]).toEqual([embedded, !embedded])
        expect(PopupWindow.open().opened).toBe(!embedded)
        expect(open).toHaveBeenCalledTimes(embedded ? 0 : 1)
        if (!embedded) continue
        // Nothing is recorded: the browser is told anew on each page.
        expect(storage.size).toBe(0)
        PopupWindow.forget()
        expect([PopupWindow.embedded, PopupWindow.supported]).toEqual([true, true])
        expect(PopupWindow.open().opened).toBe(true)
        // The trial covers that one window.
        expect([PopupWindow.supported, PopupWindow.open().opened]).toEqual([false, false])
        // Spent too by a creation that throws.
        PopupWindow.forget()
        expect(() => PopupWindow.open('noopener')).toThrow(TypeError)
        expect([PopupWindow.supported, PopupWindow.open().opened]).toEqual([false, false])
      }
      // Safari in Lockdown Mode has no service workers either, nor an app's message handlers.
      browser({ closed: false }, { userAgent: iPhone }, {})
      trial.here = false
      expect(PopupWindow.embedded).toBe(false)
      // Service workers need a secure context, in Safari too.
      browser({ closed: false }, { userAgent: iPhone })
      vi.stubGlobal('isSecureContext', false)
      expect(PopupWindow.embedded).toBe(false)
      // A worker has no window, nor an app's handlers.
      vi.stubGlobal('isSecureContext', true)
      vi.stubGlobal('window', undefined)
      vi.stubGlobal('webkit', undefined)
      expect(PopupWindow.embedded).toBe(false)
      // MetaMask's React Native view on iOS exposes service workers; the bridge it gives the page
      // tells it, as it tells one on any platform.
      browser({ closed: false }, { userAgent: iPhone, serviceWorker: {} })
      expect(PopupWindow.embedded).toBe(false)
      vi.stubGlobal('ReactNativeWebView', { postMessage() {} })
      expect(PopupWindow.embedded).toBe(true)
      browser({ closed: false }, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, {})
      expect(PopupWindow.embedded).toBe(true)
    })

    it('leaves a refused anchor activation to its anchor', () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      browser(null, { userActivation: { isActive: true } })
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn() }
      const popup = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect([popup.refused, popup.anchor?.element]).toEqual([true, anchor])
      expect(event.preventDefault).not.toHaveBeenCalled()
    })

    it('counts a window that opens on another origin as none, leaving an activation to its anchor', () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      // Some Safari on iOS: the handle reads open, but its document is not this page's.
      const unlinked = () => ({
        closed: false,
        get location(): never {
          throw new DOMException('Blocked a frame', 'SecurityError')
        },
      })
      const scripted = unlinked()
      browser(scripted, { userActivation: { isActive: false } })
      const popup = PopupWindow.open() as OpenedWindow
      expect([popup.opened, popup.refused, popup.unreachable, popup.anchor]).toEqual([
        false,
        true,
        true,
        null,
      ])
      // Nothing is kept: the next creation tries a window again.
      expect(PopupWindow.supported).toBe(true)

      const anchored = unlinked()
      browser(anchored, { userActivation: { isActive: true } })
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn() }
      const fallback = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect([fallback.opened, fallback.unreachable, fallback.anchor?.element]).toEqual([
        false,
        true,
        anchor,
      ])
      expect(event.preventDefault).not.toHaveBeenCalled()

      // A handle whose location throws anything else is not judged here.
      browser({ closed: false }, {})
      expect(PopupWindow.open().opened).toBe(true)
    })

    it("reads a modified anchor activation from its own event, which a shadow tree's listener gets", () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      browser({ closed: false }, { userActivation: { isActive: true } })
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn(), button: 0, ctrlKey: true }
      const popup = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect([popup.opened, popup.aside]).toEqual([true, true])
    })

    it("reads a modified activation from the event open is given, which a shadow tree's listener gets", () => {
      browser({ closed: false }, { userActivation: { isActive: true } })
      const plain = PopupWindow.open('', new Event('click')) as OpenedWindow
      const modified = PopupWindow.open('', { metaKey: true } as unknown as Event) as OpenedWindow
      expect([plain.aside, modified.aside]).toEqual([false, true])
    })

    it('takes a window that is this page as none, with no anchor to follow, and tries again next time', () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      const open = browser(null, { userActivation: { isActive: false } })
      open.mockImplementation(() => globalThis.window as never)
      const popup = PopupWindow.open() as OpenedWindow
      expect([popup.opened, popup.refused, PopupWindow.supported]).toEqual([false, true, true])
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn() }
      const anchored = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect([
        anchored.anchor,
        event.preventDefault.mock.calls.length,
        open.mock.calls.length,
      ]).toEqual([null, 1, 2])
    })

    it('cancels the anchor of a window that is this page under an activation', () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      const open = browser(null, { userActivation: { isActive: true } })
      open.mockImplementation(() => globalThis.window as never)
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn() }
      const popup = PopupWindow.fromAnchor(event as unknown as MouseEvent) as OpenedWindow
      expect([popup.refused, popup.anchor, event.preventDefault.mock.calls.length]).toEqual([
        true,
        null,
        1,
      ])
    })

    /** An Android WebView, which its engine tells (POPUP-WINDOW-007). */
    const webView = { userAgent: 'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36' }

    it('refuses features that sever the opener even where it creates nothing', () => {
      browser({ closed: false }, webView)
      expect(() => PopupWindow.open('noopener')).toThrow(TypeError)
    })

    it('creates nothing in a browser built into another app, until forgotten, and keeps no navigation', () => {
      vi.stubGlobal('HTMLAnchorElement', class {})
      const open = browser({ closed: false }, webView)
      const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
      const event = { currentTarget: anchor, preventDefault: vi.fn() }
      for (const popup of [
        PopupWindow.open(),
        PopupWindow.fromAnchor(event as unknown as MouseEvent),
      ] as OpenedWindow[])
        expect([popup.opened, popup.refused, popup.anchor]).toEqual([false, true, null])
      expect([open.mock.calls.length, event.preventDefault.mock.calls.length]).toEqual([0, 1])
      PopupWindow.forget()
      expect(PopupWindow.supported).toBe(true)
      expect(PopupWindow.open().opened).toBe(true)
      expect(open).toHaveBeenCalledOnce()
    })
  })

  it('reads a window unseen while blank and unfocused or hidden [POPUP-WINDOW-006]', () => {
    const view = fakePair().appView
    const window = (href: string, focused: boolean, visibilityState: DocumentVisibilityState) =>
      new OpenedWindow(
        {
          closed: false,
          location: { href },
          document: { hasFocus: () => focused, visibilityState },
        } as unknown as WindowProxy,
        view,
      )
    expect(window('about:blank', true, 'visible').unseen).toBe(false)
    expect(window('about:blank', false, 'visible').unseen).toBe(true)
    expect(window('about:blank', true, 'hidden').unseen).toBe(true)
    expect(window('about:blank', false, 'hidden').unseen).toBe(true)
    expect(window(`${ORIGIN}/prefetch`, false, 'hidden').unseen).toBe(false)
  })

  it('marks a window a modified activation asked for as aside [POPUP-WINDOW-006]', () => {
    const view = fakePair().appView
    for (const [event, aside] of [
      [undefined, false],
      [{ button: 0 }, false],
      [{ button: 0, ctrlKey: true }, true],
      [{ button: 0, metaKey: true }, true],
      [{ button: 1 }, true],
      [{ key: 'Enter', shiftKey: true }, true],
    ] as const) {
      vi.stubGlobal('event', event)
      expect(new OpenedWindow(null, view).aside).toBe(aside)
    }
    vi.unstubAllGlobals()
  })

  it('PopupWindow.current rejects an embedded document', () => {
    const frame = { top: {} }
    vi.stubGlobal('window', frame)
    expect(() => PopupWindow.current()).toThrow('top-level popup')
    vi.unstubAllGlobals()
  })

  it('treats inaccessible popup handles and openers as absent', () => {
    const inaccessible = Object.defineProperty({}, 'closed', {
      get: () => {
        throw new DOMException('discarded')
      },
    }) as WindowProxy
    expect(new OpenedWindow(inaccessible, fakePair().appView).direct).toBe(false)
    expect(new CurrentWindow({ opener: inaccessible } as Window, noRegistration).opener).toBeNull()
  })

  it('adopts the captured fragment from a bootstrap that cleared the URL [POPUP-CONNECTION-013]', () => {
    const view = { top: null as unknown, location: { hash: '#c=1' } }
    view.top = view
    vi.stubGlobal('window', view)
    vi.stubGlobal('navigator', {})
    try {
      const captured = PopupWindow.current('#c=1&t=2') as CurrentWindow
      view.location.hash = ''
      expect(captured.fragment).toBe('c=1&t=2')
      expect((PopupWindow.current() as CurrentWindow).fragment).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('navigates again at doubling intervals while the document stays [POPUP-KEEPER-003]', async () => {
    vi.useFakeTimers()
    try {
      const replaced: string[] = []
      const view = { location: { replace: (url: string) => void replaced.push(url) } }
      new CurrentWindow(view as unknown as Window, noRegistration).replace('/next')
      expect(replaced).toEqual(['/next'])
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS - 1)
      expect(replaced).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(replaced).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(2 * RENAVIGATE_MS)
      expect(replaced).toEqual(['/next', '/next', '/next'])
    } finally {
      vi.useRealTimers()
    }
  })
})
