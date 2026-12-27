import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PopupConnection } from './connection.js'
import type { PopupDiagnostic } from './diagnostics.js'
import { PopupError } from './diagnostics.js'
import { KEEPER_REPLY_TIMEOUT_MS, isClaimToken, unwrapClaimFragment } from './keeper.js'
import {
  type Carrier,
  type CarrierConstructor,
  CONNECTION_VERSION,
  DEPARTED,
  type Message,
} from './message.js'
import * as popupExports from './index.js'
import { PortCarrier } from './port.js'
import {
  APP_ORIGIN,
  type FakePair,
  type FakeProxy,
  fakePair,
  fakeScope,
  fakeSignaling,
  ID,
  noRegistration,
  OTHER_ID,
  POPUP_ORIGIN,
  registrationWith,
  tick,
} from './testing/fakes.js'
import { CurrentWindow, closeWindow, OpenedWindow, PopupWindow, RENAVIGATE_MS } from './window.js'

class Ready implements Message {
  static readonly type = 'ready'
  readonly type = Ready.type
  constructor(readonly version: number) {}
  static decode(value: unknown): Ready {
    const v = value as { version?: unknown }
    if (typeof v.version !== 'number') throw new Error('bad ready')
    return new Ready(v.version)
  }
}
class Start implements Message {
  static readonly type = 'start'
  readonly type = Start.type
  static decode(value: unknown): Start {
    if ((value as { type: string }).type !== 'start') throw new Error('bad start')
    return new Start()
  }
}
type Messages = Ready | Start

const codes = (events: PopupDiagnostic[]) => events.map((e) => e.code)

/** Extracts the raw `#...` fragment (or `''`) from a navigated URL string. */
const fragmentOf = (url: string): string => {
  const hash = url.indexOf('#')
  return hash === -1 ? '' : url.slice(hash)
}

/** Asserts that `url` targets `expectedBase`, carries a valid 64-hex claim token, and preserves `expectedFragment` byte-for-byte. */
function expectKeptUrl(url: string, expectedBase: string, expectedFragment = ''): string {
  const hash = url.indexOf('#')
  expect(hash).toBeGreaterThan(-1)
  expect(url.slice(0, hash)).toBe(expectedBase)
  const { fragment, claimToken } = unwrapClaimFragment(url.slice(hash))
  expect(isClaimToken(claimToken)).toBe(true)
  expect(fragment).toBe(expectedFragment)
  return claimToken!
}

/** The fragment a popup endpoint still holds for its isolation fallback. */
const held = (endpoint: unknown) => (endpoint as { isolationFallback: URL }).isolationFallback.hash

interface Side {
  events: PopupDiagnostic[]
}

/** An application endpoint over a fake pair with a scripted or blocked handle. */
function connectApp(
  pair: FakePair,
  opts: { blocked?: boolean; fallback?: Carrier; keepsOpener?: boolean } = {},
) {
  const side: Side = { events: [] }
  const popup = new OpenedWindow(
    opts.blocked ? null : (pair.popupProxy as unknown as WindowProxy),
    pair.appView,
  )
  const connection = PopupConnection.connect<Messages>(popup, {
    connectionId: ID,
    allowedPopupOrigins: [POPUP_ORIGIN],
    onDiagnostic: (e) => void side.events.push(e),
    ...(opts.fallback && { fallback: () => Promise.resolve(opts.fallback as Carrier) }),
    ...(opts.keepsOpener && { keepsOpener: true }),
  })
  return { connection, popup, ...side }
}

/** A popup endpoint over the same pair. */
function acceptPopup(
  pair: FakePair,
  opts: {
    worker?: Parameters<typeof registrationWith>[0]
    fallback?: Carrier | CarrierConstructor
    opener?: boolean
    fragment?: string
  } = {},
) {
  const side: Side = { events: [] }
  const view = opts.opener === false ? { ...pair.popupWindow, opener: null } : pair.popupWindow
  const popup = new CurrentWindow(
    view as Window,
    opts.worker === undefined ? noRegistration : registrationWith(opts.worker),
    opts.fragment ?? pair.popupWindow.location.hash,
  )
  const { fallback } = opts
  const endpoint = PopupConnection.accept<Messages>(popup, {
    connectionId: ID,
    allowedApplicationOrigins: [APP_ORIGIN],
    onDiagnostic: (e) => void side.events.push(e),
    ...(fallback && {
      fallback: typeof fallback === 'function' ? fallback : () => Promise.resolve(fallback),
    }),
  })
  // Resolves with the endpoint once its carrier is selected; rejects as `ready` does.
  const connection = endpoint.ready.then(() => endpoint)
  connection.catch(() => {}) // tests that only inspect `endpoint` must not leak a rejection
  return { connection, endpoint, ...side }
}

/** Both ends of a test carrier over one MessageChannel. */
function carrierPair(): [PortCarrier, PortCarrier] {
  const channel = new MessageChannel()
  return [new PortCarrier(channel.port1, POPUP_ORIGIN), new PortCarrier(channel.port2, APP_ORIGIN)]
}

describe('validation [POPUP-CONNECTION-007]', () => {
  it('rejects bad ids and origins before any browser work', async () => {
    const pair = fakePair()
    const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    expect(() =>
      PopupConnection.connect(popup, {
        connectionId: ID.toUpperCase(),
        allowedPopupOrigins: [POPUP_ORIGIN],
      }),
    ).toThrow(TypeError)
    expect(() =>
      PopupConnection.connect(popup, {
        connectionId: ID,
        allowedPopupOrigins: [`${POPUP_ORIGIN}/`],
      }),
    ).toThrow(TypeError)
    expect(() =>
      PopupConnection.connect(popup, { connectionId: ID, allowedPopupOrigins: [] }),
    ).toThrow(TypeError)
    expect(pair.appView.listeners.size).toBe(0)
    const current = new CurrentWindow(pair.popupWindow, noRegistration)
    expect(() =>
      PopupConnection.accept(current, {
        connectionId: 'nope',
        allowedApplicationOrigins: [APP_ORIGIN],
      }),
    ).toThrow(TypeError)
    expect(() =>
      PopupConnection.accept(current, { connectionId: ID, allowedApplicationOrigins: [] }),
    ).toThrow(TypeError)
    expect(pair.popupView.listeners.size).toBe(0)
  })

  it('names the popup side as the same functions, whose window is no PopupWindow instance', () => {
    expect(popupExports.accept).toBe(PopupConnection.accept)
    expect(popupExports.currentWindow).toBe(PopupWindow.current)
    const current = new CurrentWindow(fakePair().popupWindow, noRegistration)
    expect(current).not.toBeInstanceOf(PopupWindow)
  })

  it('requires the matching PopupWindow kind and one connect per object', () => {
    const pair = fakePair()
    const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    const current = new CurrentWindow(pair.popupWindow, noRegistration)
    expect(() =>
      PopupConnection.connect(current, { connectionId: ID, allowedPopupOrigins: [POPUP_ORIGIN] }),
    ).toThrow(TypeError)
    PopupConnection.connect(popup, { connectionId: ID, allowedPopupOrigins: [POPUP_ORIGIN] })
    expect(() =>
      PopupConnection.connect(popup, { connectionId: ID, allowedPopupOrigins: [POPUP_ORIGIN] }),
    ).toThrow('already connected')
  })
})

describe('MessagePort selection and delivery', () => {
  it('connects, exchanges typed messages, and keeps decode identity [POPUP-API-001/002]', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const readies: Ready[] = []
    app.connection.on(Ready, (r) => void readies.push(r))
    const popup = await acceptPopup(pair).connection
    const starts: Start[] = []
    popup.on(Start, (s) => void starts.push(s))
    await tick()
    expect(codes(app.events)).toEqual(['window-opened', 'carrier-message-port'])

    popup.send(new Ready(1))
    app.connection.send(new Start())
    await tick()
    expect(readies).toHaveLength(1)
    expect(readies[0]).toBeInstanceOf(Ready)
    expect(readies[0].version).toBe(1)
    expect(starts).toHaveLength(1)
  })

  it('rejects reserved and duplicate registrations and sends [POPUP-API-001/002]', () => {
    const pair = fakePair()
    const { connection } = connectApp(pair)
    const off = connection.on(Ready, () => {})
    expect(() => connection.on(Ready, () => {})).toThrow('already registered')
    off()
    expect(() => connection.on(Ready, () => {})).not.toThrow()
    expect(() =>
      connection.on({ type: 'navigate', decode: () => new Ready(1) } as never, () => {}),
    ).toThrow('reserved')
    expect(() => connection.send({ type: 'close-popup' } as never)).toThrow('reserved')
    // Types the peer's routing would reject never register or leave.
    for (const type of ['', 'x'.repeat(65)]) {
      expect(() => connection.on({ type, decode: () => new Ready(1) } as never, () => {})).toThrow(
        TypeError,
      )
      expect(() => connection.send({ type } as never)).toThrow(TypeError)
    }
  })

  it('throws on send without a carrier and queues nothing [POPUP-CONNECTION-004]', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    expect(() => app.connection.send(new Start())).toThrow('send-unavailable')
    expect(codes(app.events)).toContain('send-unavailable')
    const side = acceptPopup(pair)
    const starts = vi.fn()
    side.endpoint.on(Start, starts)
    await side.connection
    await tick()
    expect(starts).not.toHaveBeenCalled()
  })

  it('closes the logical connection when its active carrier rejects a send', async () => {
    const pair = fakePair()
    connectApp(pair)
    const side = acceptPopup(pair)
    const popup = await side.connection
    await tick()

    expect(() => popup.send({ type: 'start', uncloneable: () => {} } as never)).toThrow()
    expect(codes(side.events)).toContain('connection-failed')
    expect(() => popup.send(new Start())).toThrow('connection-closed')
  })

  it('closes on unknown, malformed, or decoder-rejected input [POPUP-API-003]', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const bad of [
      { type: 'unknown' },
      { type: 'ready', version: 'x' },
      'text',
      { type: '' },
    ]) {
      const pair = fakePair()
      const app = connectApp(pair)
      const handler = vi.fn()
      app.connection.on(Ready, handler)
      const popup = await acceptPopup(pair).connection
      await tick()
      // Bypass the typed API: push a raw value over the popup's carrier.
      ;(popup as unknown as { carrier: Carrier }).carrier.send(bad as Message)
      await tick()
      expect(handler).not.toHaveBeenCalled()
      expect(codes(app.events).slice(-2)).toEqual(['decode-rejected', 'connection-failed'])
      expect(() => app.connection.send(new Start())).toThrow('connection-closed')
    }
    error.mockRestore()
  })

  it('keeps concurrent connections isolated by id [POPUP-API-004]', async () => {
    const a = fakePair()
    const b = fakePair()
    // Both applications share one page (view) but bind different popups.
    const appA = connectApp(a)
    const appB = new OpenedWindow(b.popupProxy as unknown as WindowProxy, a.appView)
    const eventsB: PopupDiagnostic[] = []
    const connB = PopupConnection.connect<Messages>(appB, {
      connectionId: OTHER_ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      onDiagnostic: (e) => void eventsB.push(e),
    })
    const readyA = vi.fn()
    const readyB = vi.fn()
    appA.connection.on(Ready, readyA)
    connB.on(Ready, readyB)
    // Popup A's handshake reaches both listeners on the shared page.
    const popupA = await acceptPopup(a).connection
    await tick()
    // Each endpoint exposes the ID it was given.
    expect([appA.connection.connectionId, popupA.connectionId, connB.connectionId]).toEqual([
      ID,
      ID,
      OTHER_ID,
    ])
    expect(codes(appA.events)).toContain('carrier-message-port')
    expect(codes(eventsB)).not.toContain('handshake-rejected')
    expect(codes(eventsB)).not.toContain('connection-failed')
    popupA.send(new Ready(7))
    await tick()
    expect(readyA).toHaveBeenCalledTimes(1)
    expect(readyB).not.toHaveBeenCalled()
  })
})

describe('browsers whose new windows fail [POPUP-WINDOW-006]', () => {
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
    // A failed window fails only its own connection: nothing is kept for the next creation.
    expect(storage.size).toBe(0)
  })

  const connect = (
    popup: OpenedWindow,
    extra: { keepsOpener?: boolean; fallback?: () => Promise<Carrier> } = {},
  ) => {
    const events: PopupDiagnostic[] = []
    const connection = PopupConnection.connect<Messages>(popup, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      onDiagnostic: (e) => void events.push(e),
      ...extra,
    })
    return { connection, events }
  }
  const opened = (pair: FakePair) =>
    new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)

  it('fails at once when no window came for an activation, and binds nothing later', async () => {
    const pair = fakePair()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { connection, events } = connect(new OpenedWindow(null, pair.appView, true))
      await expect(connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
      await expect(connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unsupported',
      })
      // Nothing is kept: the next creation tries a window again.
      expect(PopupWindow.embedded).toBe(false)
      acceptPopup(pair)
      await tick()
      expect(codes(events)).toEqual(['window-blocked', 'popup-unsupported', 'connection-failed'])
    } finally {
      error.mockRestore()
    }
  })

  it('reports a window that opened unreachable before it counts as none', async () => {
    const pair = fakePair()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const unreachable = new OpenedWindow(null, pair.appView, true)
      unreachable.unreachable = true
      const { connection, events } = connect(unreachable)
      await expect(connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unsupported',
      })
      expect(codes(events)).toEqual([
        'window-unreachable',
        'window-blocked',
        'popup-unsupported',
        'connection-failed',
      ])
      // Left to its anchor, it fails nothing at once.
      const anchored = new OpenedWindow(null, pair.appView, true)
      anchored.unreachable = true
      anchored.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
      const pending = connect(anchored)
      await tick()
      expect(codes(pending.events)).toEqual(['window-unreachable', 'window-blocked'])
      await pending.connection.close()
    } finally {
      error.mockRestore()
    }
  })

  it('fails nothing at once for a window blocked without an activation, or left to its anchor', async () => {
    const pair = fakePair()
    const blocked = connectApp(pair, { blocked: true })
    const anchored = new OpenedWindow(null, pair.appView, true)
    anchored.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
    const pending = connect(anchored)
    await tick()
    expect([codes(blocked.events), codes(pending.events)]).toEqual([
      ['window-blocked'],
      ['window-blocked'],
    ])
    await Promise.all([blocked.connection.close(), pending.connection.close()])
  })

  it('fails a window lost at once as unsupported, before a destination that keeps its opener loaded', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair, { keepsOpener: true })
    Object.defineProperty(app.popup, 'blank', { value: true })
    const isolating = connectApp(fakePair())
    try {
      // Without that promise, the loss may be the destination's own isolation (COOP).
      isolating.popup.closeHandle()
      await vi.advanceTimersByTimeAsync(250)
      await expect(isolating.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(250)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      await app.connection.close()
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('fails a window lost before its first navigation as unsupported', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair, { keepsOpener: true })
    pair.popupProxy.closed = true
    try {
      await expect(app.connection.navigate('https://popup.example/p')).rejects.toMatchObject({
        code: 'popup-unsupported',
      })
      // It ends the connection as the window check would, once.
      await expect(app.connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unsupported',
      })
      expect(codes(app.events).filter((code) => code === 'popup-unsupported')).toHaveLength(1)
      // Why the handle is unusable comes first, as from the window check.
      const found = codes(app.events)
      expect(found.indexOf('handle-closed')).toBe(found.indexOf('popup-unsupported') - 1)
      // Delivered by the navigation's rejection, so nothing is left undeliverable.
      expect(error).not.toHaveBeenCalled()
    } finally {
      await app.connection.close()
      error.mockRestore()
    }
  })

  /** A connection that kept its opener, on a window still blank as it is first navigated. */
  async function firstNavigation(
    run: (pair: FakePair, app: ReturnType<typeof connectApp>) => Promise<void>,
  ) {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair, { keepsOpener: true })
    Object.defineProperty(app.popup, 'blank', { value: true })
    try {
      await app.connection.navigate('https://popup.example/p')
      await run(pair, app)
    } finally {
      await app.connection.close()
      vi.useRealTimers()
      vi.restoreAllMocks()
      error.mockRestore()
    }
  }

  it('judges a window lost at once by when the loss began, once the grace runs out', () =>
    firstNavigation(async (pair, app) => {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS)
      // WebKit on iOS may read it closed for a moment: nothing ends yet.
      expect(codes(app.events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(250)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    }))

  it('fails a loaded window closed mid-handshake once the grace runs out, not when the handshake lapses', async () => {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover')
    // The application's response never reaches the popup, so its acknowledgement never comes.
    const respond = vi.spyOn(pair.popupProxy, 'postMessage').mockImplementation(() => {})
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    try {
      await vi.advanceTimersByTimeAsync(250)
      // The popup's handshake was heard and answered; no carrier came of it.
      expect(respond).toHaveBeenCalledOnce()
      expect(codes(app.events)).not.toContain('carrier-message-port')
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS - 250)
      expect(codes(app.events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(500)
      const found = codes(app.events)
      expect(found).toContain('popup-unavailable')
      expect(found.indexOf('handle-closed')).toBe(found.indexOf('popup-unavailable') - 1)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
    } finally {
      await app.connection.close()
      await side.endpoint.close()
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('fails only the navigation while a pending handshake holds a lost window, and ends the connection after', async () => {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover')
    // The application's response never reaches the popup, so its acknowledgement never comes.
    const respond = vi.spyOn(pair.popupProxy, 'postMessage').mockImplementation(() => {})
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    try {
      await vi.advanceTimersByTimeAsync(250)
      expect(respond).toHaveBeenCalledOnce()
      pair.popupProxy.closed = true
      // Inside the hold the navigation alone fails, and the connection waits for the handshake.
      await expect(app.connection.navigate('https://popup.example/p')).rejects.toMatchObject({
        code: 'popup-unavailable',
      })
      expect(codes(app.events)).not.toContain('connection-failed')
      // The clock passes the hold with no window check run: only the next navigation judges it.
      vi.setSystemTime(Date.now() + RENAVIGATE_MS)
      await expect(app.connection.navigate('https://popup.example/p')).rejects.toMatchObject({
        code: 'popup-unavailable',
      })
      const found = codes(app.events)
      expect(found).toContain('connection-failed')
      expect(found.indexOf('handle-closed')).toBe(found.lastIndexOf('popup-unavailable') - 1)
      await expect(app.connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unavailable',
      })
    } finally {
      await app.connection.close()
      await side.endpoint.close()
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it("gives a handshake answered late in the first navigation's grace time for its acknowledgement", () =>
    firstNavigation(async (pair, app) => {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS - 500)
      expect(codes(app.events)).not.toContain('connection-failed')
      pair.relocate(POPUP_ORIGIN, '/prover')
      // The acknowledgement is still on its way: the response is held, not lost.
      const respond = vi.spyOn(pair.popupProxy, 'postMessage').mockImplementation(() => {})
      const side = acceptPopup(pair)
      try {
        await vi.advanceTimersByTimeAsync(250)
        expect(respond).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(1000)
        expect(codes(app.events)).not.toContain('connection-failed')
      } finally {
        await side.endpoint.close()
      }
    }))

  it('fails a window lost at once whose document asked for a handshake as unavailable', () =>
    firstNavigation(async (pair, app) => {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(500)
      pair.relocate(POPUP_ORIGIN, '/prover')
      // The popup's document ran and asked; its acknowledgement never arrives.
      const respond = vi.spyOn(pair.popupProxy, 'postMessage').mockImplementation(() => {})
      const side = acceptPopup(pair)
      try {
        await vi.advanceTimersByTimeAsync(250)
        expect(respond).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(RENAVIGATE_MS)
        const found = codes(app.events)
        expect(found).toContain('connection-failed')
        expect(found).not.toContain('popup-unsupported')
        await expect(app.connection.closed).resolves.toEqual({
          outcome: 'failed',
          code: 'popup-unavailable',
        })
      } finally {
        await side.endpoint.close()
      }
    }))

  it('fails a window that reads closed for a moment, then is lost later, as unavailable', () =>
    firstNavigation(async (pair, app) => {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(1000)
      pair.popupProxy.closed = false
      await vi.advanceTimersByTimeAsync(1500)
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS + 250)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
    }))

  it('fails a window lost at once that hid this page, took its focus, or opened behind it as unavailable', async () => {
    for (const reach of ['hidden', 'blurred', 'aside'] as const)
      await firstNavigation(async (pair, app) => {
        if (reach === 'hidden') pair.appView.visibility('hidden')
        else if (reach === 'blurred') pair.appView.blur()
        // A modified activation's background tab, as on an iPad with a keyboard.
        else app.popup.aside = true
        // WebKit on iOS reads the handle closed while a slow first destination loads.
        pair.popupProxy.closed = true
        await vi.advanceTimersByTimeAsync(RENAVIGATE_MS + 250)
        await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
      })
  })

  it('times a loss from a recovery a navigation saw before the next window check', () =>
    firstNavigation(async (pair, app) => {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(2050)
      // Usable again between window checks, and navigated before the next one.
      pair.popupProxy.closed = false
      await app.connection.navigate('https://popup.example/p')
      expect(codes(app.events)).toContain('handle-recovered')
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS + 250)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
    }))

  it('fails a window that never reached the person as unsupported: this page in view and focused, it blank and unseen', () =>
    firstNavigation(async (_pair, app) => {
      Object.defineProperty(app.popup, 'unseen', { value: true })
      await vi.advanceTimersByTimeAsync(1999)
      expect(codes(app.events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(1)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    }))

  it('judges no unseen window once this page was hidden or lost focus', async () => {
    for (const reach of ['hidden', 'blurred'] as const)
      await firstNavigation(async (pair, app) => {
        Object.defineProperty(app.popup, 'unseen', { value: true })
        if (reach === 'blurred') pair.appView.blur()
        else pair.appView.visibility('hidden')
        await vi.advanceTimersByTimeAsync(5000)
        expect(codes(app.events)).not.toContain('popup-unsupported')
      })
  })

  it('judges no unseen window a modified activation asked for, as a background tab', () =>
    firstNavigation(async (_pair, app) => {
      Object.defineProperty(app.popup, 'unseen', { value: true })
      Object.defineProperty(app.popup, 'aside', { value: true })
      await vi.advanceTimersByTimeAsync(5000)
      expect(codes(app.events)).not.toContain('connection-failed')
    }))

  it('judges no blank window shown to the person, however slow its destination', () =>
    firstNavigation(async (_pair, app) => {
      // A headless browser never moves this page's focus, but shows the window focused and visible.
      Object.defineProperty(app.popup, 'unseen', { value: false })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(codes(app.events)).not.toContain('connection-failed')
    }))

  it('judges no unseen window without keepsOpener', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const app = connectApp(pair)
    Object.defineProperty(app.popup, 'blank', { value: true })
    Object.defineProperty(app.popup, 'unseen', { value: true })
    try {
      await vi.advanceTimersByTimeAsync(5000)
      expect(codes(app.events)).not.toContain('connection-failed')
    } finally {
      await app.connection.close()
      vi.useRealTimers()
    }
  })

  /** A connection whose window was left to its anchor's navigation. */
  function anchored(pair: FakePair, extra: Parameters<typeof connect>[1] = {}) {
    const popup = new OpenedWindow(null, pair.appView, true)
    popup.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
    return connect(popup, extra)
  }

  it('fails an anchor whose navigation left this page in view as unsupported, dropped or loading over it', async () => {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { connection, events } = anchored(fakePair())
    try {
      await vi.advanceTimersByTimeAsync(1999)
      expect(codes(events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(1)
      await expect(connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
      error.mockRestore()
    }
  })

  it('judges no anchor a modified activation sent to a background tab, however slow', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const popup = new OpenedWindow(null, pair.appView, true)
    popup.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
    popup.aside = true
    const { connection, events } = connect(popup)
    try {
      await vi.advanceTimersByTimeAsync(5000)
      expect(codes(events)).not.toContain('connection-failed')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it('judges no anchor left without an activation, which the browser blocks too', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const popup = new OpenedWindow(null, pair.appView, false)
    popup.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
    const { connection, events } = connect(popup, { keepsOpener: true })
    try {
      await vi.advanceTimersByTimeAsync(2000)
      pair.appView.visibility('hidden')
      pair.appView.visibility('visible')
      expect(codes(events)).not.toContain('connection-failed')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it('times a loss afresh once a carrier outlived the one before', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const carrier: Carrier = {
      peerOrigin: POPUP_ORIGIN,
      send: () => {},
      on: () => () => {},
      close: () => {},
    }
    let connect_: (value: Carrier) => void = () => {}
    const fallback = new Promise<Carrier>((resolve) => {
      connect_ = resolve
    })
    const { connection, events } = connect(opened(pair), { fallback: () => fallback })
    try {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(250)
      connect_(carrier)
      await connection.ready
      pair.popupProxy.closed = false
      await connection.navigateAway('https://provider.example/auth')
      await vi.advanceTimersByTimeAsync(500)
      expect(codes(events)).not.toContain('handle-recovered')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it('times no loss a navigation finds while a carrier carries', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const carrier: Carrier = {
      peerOrigin: POPUP_ORIGIN,
      send: () => {},
      on: () => () => {},
      close: () => {},
    }
    const { connection, events } = connect(opened(pair), { fallback: async () => carrier })
    try {
      await connection.ready
      pair.popupProxy.closed = true
      await expect(connection.navigateAway('https://provider.example/auth')).rejects.toMatchObject({
        code: 'popup-unavailable',
      })
      pair.popupProxy.closed = false
      await vi.advanceTimersByTimeAsync(5000)
      await connection.navigateAway('https://provider.example/auth')
      await vi.advanceTimersByTimeAsync(500)
      expect(codes(events)).not.toContain('handle-recovered')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it("counts an anchor's 2 s from its activation, not from a later connect", async () => {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const popup = new OpenedWindow(null, fakePair().appView, true)
    popup.anchor = { element: {} as HTMLAnchorElement, event: new Event('click') }
    try {
      await vi.advanceTimersByTimeAsync(1500)
      const { connection } = connect(popup)
      await vi.advanceTimersByTimeAsync(500)
      await expect(connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
      error.mockRestore()
    }
  })

  it('judges nothing at 2 s from an anchor whose window hid the page, though the person came back', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const { connection, events } = anchored(pair)
    try {
      pair.appView.visibility('hidden')
      await vi.advanceTimersByTimeAsync(1000)
      // Without keepsOpener, the return alone says nothing either.
      pair.appView.visibility('visible')
      await vi.advanceTimersByTimeAsync(2000)
      expect(codes(events)).not.toContain('connection-failed')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it("waits on an anchor's fallback: one that connects is kept, one that fails is judged then", async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const carrier: Carrier = {
      peerOrigin: POPUP_ORIGIN,
      send: () => {},
      on: () => () => {},
      close: () => {},
    }
    let fail: (reason: unknown) => void = () => {}
    const failing = new Promise<Carrier>((_, reject) => {
      fail = reject
    })
    const connected = anchored(fakePair(), { fallback: () => Promise.resolve(carrier) })
    const pending = anchored(fakePair(), { fallback: () => failing })
    try {
      await vi.advanceTimersByTimeAsync(2000)
      await connected.connection.ready
      fail(new Error('none'))
      await expect(pending.connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      await connected.connection.close()
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('ends closed where a listener closed the connection as it heard the loss', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const connection: PopupConnection<Messages> = PopupConnection.connect<Messages>(opened(pair), {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      keepsOpener: true,
      onDiagnostic: (e) => {
        if (e.code === 'handle-closed') void connection.close()
      },
    })
    try {
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(250)
      await expect(connection.closed).resolves.toEqual({ outcome: 'closed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a navigation with connection-closed where a listener closed the connection as it heard the loss', async () => {
    const pair = fakePair()
    const connection: PopupConnection<Messages> = PopupConnection.connect<Messages>(opened(pair), {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      keepsOpener: true,
      onDiagnostic: (e) => {
        if (e.code === 'handle-closed') void connection.close()
      },
    })
    pair.popupProxy.closed = true
    await expect(connection.navigate('https://popup.example/p')).rejects.toMatchObject({
      code: 'connection-closed',
    })
    await expect(connection.closed).resolves.toEqual({ outcome: 'closed' })
  })

  it('judges nothing from an anchor whose tab hid this page before a later connect', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    pair.appView.visibility('hidden')
    const { connection, events } = anchored(pair)
    try {
      pair.appView.visibility('visible')
      await vi.advanceTimersByTimeAsync(2000)
      expect(codes(events)).not.toContain('connection-failed')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it('keeps an anchor whose window took the person to it, and connected', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const { connection, events } = anchored(pair, { keepsOpener: true })
    try {
      pair.appView.visibility('hidden')
      await vi.advanceTimersByTimeAsync(2000)
      // Binding runs over real message channels.
      vi.useRealTimers()
      await acceptPopup(pair).connection
      await connection.ready
      pair.appView.visibility('visible')
      await tick()
      expect(codes(events)).not.toContain('connection-failed')
    } finally {
      await connection.close()
      vi.useRealTimers()
    }
  })

  it('fails an anchor the person came back from with no window bound as unsupported, where it keeps its opener', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [kept, isolating] = [fakePair(), fakePair()]
    const app = anchored(kept, { keepsOpener: true })
    const other = anchored(isolating)
    try {
      for (const pair of [kept, isolating]) pair.appView.visibility('hidden')
      await vi.advanceTimersByTimeAsync(5000)
      isolating.appView.visibility('visible')
      await vi.advanceTimersByTimeAsync(0)
      expect(codes(other.events)).not.toContain('connection-failed')
      kept.appView.visibility('visible')
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      await other.connection.close()
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('judges a loss a navigation found as the window check does, once a fallback fails late', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const { connection } = connect(opened(pair), {
      keepsOpener: true,
      fallback: () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error('none')), 5_000)),
    })
    pair.popupProxy.closed = true
    try {
      // The fallback could still recover: only the navigation fails.
      await expect(connection.navigate('https://popup.example/p')).rejects.toMatchObject({
        code: 'popup-unavailable',
      })
      await vi.advanceTimersByTimeAsync(5_250)
      await expect(connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unsupported',
      })
    } finally {
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('fails a window lost at once while a fallback could recover as unsupported, once that fails late', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const { connection } = connect(opened(pair), {
      keepsOpener: true,
      fallback: () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error('none')), 5_000)),
    })
    pair.popupProxy.closed = true
    try {
      await vi.advanceTimersByTimeAsync(5_250)
      await expect(connection.ready).rejects.toMatchObject({ code: 'popup-unsupported' })
    } finally {
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('counts a loss from when the window was created, not connected', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const popup = opened(pair)
    // The application awaited something between the tap and connecting, as configuration.
    await vi.advanceTimersByTimeAsync(5_000)
    const { connection } = connect(popup, { keepsOpener: true })
    pair.popupProxy.closed = true
    try {
      await vi.advanceTimersByTimeAsync(250)
      await expect(connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
    } finally {
      await connection.close()
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('fails a window lost later, before anything loaded in it, as unavailable', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair, { keepsOpener: true })
    Object.defineProperty(app.popup, 'blank', { value: true })
    try {
      await vi.advanceTimersByTimeAsync(2_000)
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(250)
      await expect(app.connection.ready).rejects.toMatchObject({ code: 'popup-unavailable' })
    } finally {
      await app.connection.close()
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it.each([
    ['fails as unsupported', true, false, 'popup-unsupported'],
    ['fails nothing without the promise of a kept opener', false, false, undefined],
    ['fails nothing once the destination committed', true, true, undefined],
  ] as const)(
    '%s when a person comes back before anything loaded in the window',
    async (_, keepsOpener, commits, code) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const pair = fakePair()
      const app = connectApp(pair, { keepsOpener })
      let blank = true
      Object.defineProperty(app.popup, 'blank', { get: () => blank })
      await app.connection.navigate('https://popup.example/p')
      // The window opened in another app, as Rabby's on Android opens in Chrome.
      pair.appView.visibility('hidden')
      if (commits) blank = false
      pair.appView.visibility('visible')
      await tick()
      expect(codes(app.events).includes('popup-unsupported')).toBe(code !== undefined)
      await app.connection.close()
      error.mockRestore()
    },
  )

  it('fails as unsupported when a person comes back after a first navigation away', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair, { keepsOpener: true })
    Object.defineProperty(app.popup, 'blank', { value: true })
    await app.connection.navigateAway('https://popup.example/p')
    pair.appView.visibility('hidden')
    pair.appView.visibility('visible')
    await expect(app.connection.closed).resolves.toEqual({
      outcome: 'failed',
      code: 'popup-unsupported',
    })
    error.mockRestore()
  })

  it('leaves a return to a fallback that could recover, then judges it once that fails', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const popup = opened(pair)
    Object.defineProperty(popup, 'blank', { value: true })
    const { connection, events } = connect(popup, {
      keepsOpener: true,
      fallback: () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error('none')), 5_000)),
    })
    try {
      await connection.navigate('https://popup.example/p')
      pair.appView.visibility('hidden')
      pair.appView.visibility('visible')
      await vi.advanceTimersByTimeAsync(0)
      expect(codes(events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unsupported',
      })
    } finally {
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  it('keeps nothing, and fails nothing, when a window loads over the application page', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    Object.defineProperty(app.popup, 'blank', { value: true })
    pair.appView.pagehide()
    await tick()
    expect(codes(app.events)).not.toContain('connection-failed')
    await app.connection.close()
  })
})

describe('native-anchor path [POPUP-WINDOW-002] [POPUP-CONTROL-001]', () => {
  it('performs no browser operation while binding is pending, then binds', async () => {
    const pair = fakePair()
    const app = connectApp(pair, { blocked: true })
    expect(app.popup.opened).toBe(false)
    await expect(app.connection.navigate('https://popup.example/p')).resolves.toBeUndefined()
    expect(pair.popupProxy.replaced).toEqual([])
    await acceptPopup(pair).connection
    await tick()
    expect(app.popup.opened).toBe(true)
    expect(codes(app.events)).toEqual(['window-blocked', 'window-bound', 'carrier-message-port'])
  })

  it('points a blocked anchor activation at the navigation destination', async () => {
    const app = connectApp(fakePair(), { blocked: true })
    const element = { href: '' } as HTMLAnchorElement
    const event = { eventPhase: Event.AT_TARGET } as Event
    app.popup.anchor = { element, event }
    await app.connection.navigate('https://popup.example/p', new URLSearchParams({ a: '1' }))
    expect(element.href).toBe('https://popup.example/p#a=1')
    await app.connection.navigateAway('https://provider.example/auth')
    expect(element.href).toBe('https://provider.example/auth')
  })

  it('cancels a blocked anchor activation its closure ends during dispatch', async () => {
    const app = connectApp(fakePair(), { blocked: true })
    const event = { eventPhase: Event.AT_TARGET, preventDefault: vi.fn() }
    app.popup.anchor = { element: { href: '' } as HTMLAnchorElement, event: event as never }
    await app.connection.close()
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })
})

describe('controls [POPUP-CONTROL-001/002/003/004]', () => {
  it('navigates directly without a carrier and over the carrier with one', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    await app.connection.navigate('https://popup.example/p')
    expect(pair.popupProxy.replaced).toEqual(['https://popup.example/p'])
    expect(codes(app.events).at(-1)).toBe('control-direct')

    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    expect(codes(app.events).at(-1)).toBe('control-connected')
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    // The popup kept its port with the worker and replaced itself with a per-hop claim token.
    expect(scope.pending).toHaveLength(1)
    expect(pair.popupProxy.replaced).toHaveLength(2)
    expect(pair.popupProxy.replaced[0]).toBe('https://popup.example/p')
    expectKeptUrl(pair.popupProxy.replaced[1], 'https://popup.example/isolated')
  })

  it('fails a direct navigation the browser refuses with a stable code [POPUP-CONTROL-005]', async () => {
    // WebKit's SecurityError for a window its opener may not navigate: "The operation is insecure."
    const refuse = (pair: FakePair) => {
      pair.popupProxy.location.replace = () => {
        throw new DOMException('The operation is insecure.', 'SecurityError')
      }
    }
    for (const [keepsOpener, code] of [
      [true, 'popup-unsupported'],
      [false, 'popup-unavailable'],
    ] as const) {
      const pair = fakePair()
      refuse(pair)
      const app = connectApp(pair, { keepsOpener })
      // Still on its about:blank: nothing loaded, so with keepsOpener the loss is at once.
      Object.defineProperty(app.popup, 'blank', { value: true })
      await expect(app.connection.navigate('https://popup.example/p')).rejects.toMatchObject({
        name: 'PopupError',
        code,
      })
      await expect(app.connection.closed).resolves.toEqual({ outcome: 'failed', code })
      expect(codes(app.events)).toEqual([
        'window-opened',
        'handle-unnavigable',
        code,
        'connection-failed',
      ])
    }
    // Navigating away is refused alike.
    const pair = fakePair()
    const app = connectApp(pair)
    await acceptPopup(pair).connection
    refuse(pair)
    await expect(app.connection.navigateAway('https://provider.example/')).rejects.toMatchObject({
      code: 'popup-unavailable',
    })
    expect(codes(app.events).slice(-3)).toEqual([
      'handle-unnavigable',
      'popup-unavailable',
      'connection-failed',
    ])
  })

  it('rejects malformed navigation before any browser operation', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    for (const bad of [
      'http://popup.example/p',
      'https://u:p@popup.example/p',
      '/p',
      'https://popup.example',
    ]) {
      await expect(app.connection.navigate(bad)).rejects.toThrow(TypeError)
    }
    expect(pair.popupProxy.replaced).toEqual([])
    expect(codes(app.events).filter((c) => c === 'control-rejected')).toHaveLength(4)
  })

  it('continues the same connection in the next document after a connected navigation', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const readies: number[] = []
    app.connection.on(Ready, (r) => void readies.push(r.version))
    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    // The destination document claims with the replaced URL's per-hop claim token.
    const next = await acceptPopup(pair, {
      worker: scope.worker,
      opener: false,
      fragment: fragmentOf(pair.popupProxy.replaced.at(-1)!),
    })
    const nextEvents = next.events
    const connection = await next.connection
    expect(codes(nextEvents)).toEqual(['carrier-restored'])
    connection.send(new Ready(2))
    await tick()
    expect(readies).toEqual([2])
  })

  it('carries values sent right after navigate to the destination [POPUP-CONNECTION-003]', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    app.connection.send(new Start())
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    const next = acceptPopup(pair, {
      worker: scope.worker,
      opener: false,
      fragment: fragmentOf(pair.popupProxy.replaced.at(-1)!),
    })
    const starts = vi.fn()
    next.endpoint.on(Start, starts)
    await next.connection
    await tick()
    expect(starts).toHaveBeenCalledTimes(1)
  })

  it("rejects a connected navigation to the popup's own document, ending the application", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair)
    const side = acceptPopup(pair, { worker: fakeScope().worker })
    await side.connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/p', new URLSearchParams('x=1'))
    expect(await side.endpoint.closed).toEqual({ outcome: 'failed', code: 'control-rejected' })
    expect(await app.connection.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced).toEqual([])
    error.mockRestore()
  })

  it.each([
    ['pagehide', (_: unknown, pair: ReturnType<typeof fakePair>) => pair.popupView.pagehide()],
    ['close()', (endpoint: { close(): Promise<void> }) => void endpoint.close()],
  ])(
    'reports departure when the popup closes before the worker takes the port: %s',
    async (_, closing) => {
      const pair = fakePair()
      const app = connectApp(pair)
      const scope = fakeScope()
      let lookup!: () => void
      const destination = new Promise<readonly ServiceWorkerRegistration[]>((resolve) => {
        lookup = () => resolve([{ active: scope.worker } as unknown as ServiceWorkerRegistration])
      })
      let looked = false
      const registrations = (url?: string) => {
        if (url === undefined) return Promise.resolve([])
        looked = true
        return destination
      }
      const endpoint = PopupConnection.accept<Messages>(
        new CurrentWindow(pair.popupWindow, registrations),
        { connectionId: ID, allowedApplicationOrigins: [APP_ORIGIN] },
      )
      await endpoint.ready
      await app.connection.ready
      const leaving = endpoint.navigate('https://popup.example/next')
      await vi.waitFor(() => expect(looked).toBe(true))
      closing(endpoint, pair)
      expect(await app.connection.closed).toEqual({ outcome: 'closed' })
      lookup()
      await expect(leaving).rejects.toThrow('connection-closed')
      expect(pair.popupProxy.replaced).toEqual([])
      expect(scope.pending).toHaveLength(0)
    },
  )

  it('reports departure over a restored port the destination will not admit', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    await popup.closed
    const next = PopupConnection.accept(
      new CurrentWindow(
        { ...pair.popupWindow, opener: null } as Window,
        registrationWith(scope.worker),
        fragmentOf(pair.popupProxy.replaced.at(-1)!),
      ),
      { connectionId: ID, allowedApplicationOrigins: ['https://other.example'] },
    )
    await expect(next.ready).rejects.toThrow('handshake-rejected')
    expect(await app.connection.closed).toEqual({ outcome: 'closed' })
    error.mockRestore()
  })

  it('fails a claim any worker answers wrongly, reporting departure over a port another returned', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    await popup.closed
    const malformed = {
      postMessage(_message: unknown, transfer: Transferable[]) {
        ;(transfer.at(-1) as MessagePort).postMessage({ port: 'yes' })
      },
    }
    const next = PopupConnection.accept(
      new CurrentWindow(
        { ...pair.popupWindow, opener: null } as Window,
        registrationWith(scope.worker, malformed),
        fragmentOf(pair.popupProxy.replaced.at(-1)!),
      ),
      { connectionId: ID, allowedApplicationOrigins: [APP_ORIGIN] },
    )
    await expect(next.ready).rejects.toThrow('claim-failed')
    expect(await app.connection.closed).toEqual({ outcome: 'closed' })
  })

  it('claims from every registration on the origin [POPUP-KEEPER-005]', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const stale = fakeScope()
    const root = fakeScope()
    const popup = await acceptPopup(pair, { worker: root.worker }).connection
    await app.connection.ready
    await app.connection.navigate('https://popup.example/isolated')
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    expect(root.pending).toHaveLength(1)
    // The destination is controlled by a stale nested registration holding
    // nothing; the port is still found in the root worker.
    const events: PopupDiagnostic[] = []
    const endpoint = PopupConnection.accept<Messages>(
      new CurrentWindow(
        { ...pair.popupWindow, opener: null } as Window,
        registrationWith(stale.worker, root.worker),
        fragmentOf(pair.popupProxy.replaced.at(-1)!),
      ),
      {
        connectionId: ID,
        allowedApplicationOrigins: [APP_ORIGIN],
        onDiagnostic: (e) => void events.push(e),
      },
    )
    await endpoint.ready
    expect(codes(events)).toEqual(['carrier-restored'])
  })

  it('fails closed without continuity instead of navigating, ending the application too', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair)
    const popupSide = acceptPopup(pair)
    const popup = await popupSide.connection
    await tick()
    await expect(popup.navigate('https://popup.example/isolated')).rejects.toThrow(
      'continuity-unsupported',
    )
    expect(pair.popupProxy.replaced).toEqual([])
    expect(codes(popupSide.events)).toContain('connection-failed')
    expect(await app.connection.closed).toEqual({ outcome: 'closed' })
    error.mockRestore()
  })

  it('closes directly with a live handle, over the carrier after severing, and is idempotent', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const popupSide = acceptPopup(pair)
    await popupSide.connection
    await tick()
    await app.connection.close()
    expect(pair.popupProxy.closed).toBe(true)
    await expect(app.connection.close()).resolves.toBeUndefined()
    expect(codes(app.events).filter((c) => c === 'connection-closed')).toHaveLength(1)

    // Severed: the handle reports closed but the port is alive.
    const pair2 = fakePair()
    const app2 = connectApp(pair2)
    const popup2Side = acceptPopup(pair2)
    await popup2Side.connection
    await tick()
    const closeSpy = vi.spyOn(pair2.popupWindow, 'close')
    pair2.popupProxy.closed = true
    await app2.connection.close()
    await tick()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(codes(popup2Side.events)).toContain('connection-closed')
    expect(() => app2.connection.send(new Start())).toThrow('connection-closed')
  })

  it('keeps a port that carried a close open until the popup departs', async () => {
    const pair = fakePair()
    const [appCarrier, popupCarrier] = carrierPair()
    const app = connectApp(pair, { fallback: appCarrier })
    await app.connection.ready
    // Severed, so the close travels over the port.
    pair.popupProxy.closed = true
    const received: string[] = []
    popupCarrier.on((value) => void received.push((value as Message).type))
    let closed = false
    const port = (popupCarrier as unknown as { port: MessagePort }).port
    port.addEventListener('close', () => {
      closed = true
    })
    await app.connection.close()
    await tick()
    expect(received).toEqual(['close-popup'])
    // The worker may be keeping this end; Firefox would drop the close if its peer closed now.
    expect(closed).toBe(false)
    popupCarrier.send(DEPARTED)
    await tick()
    expect(closed).toBe(true)
  })

  it('rejects wrong-direction, duplicate, and post-terminal controls', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Wrong direction: a control arriving at the application fails it.
    const pair = fakePair()
    const app = connectApp(pair)
    const popup = await acceptPopup(pair).connection
    await tick()
    ;(popup as unknown as { carrier: Carrier }).carrier.send({ type: 'close-popup' })
    await tick()
    expect(codes(app.events).slice(-2)).toEqual(['control-rejected', 'connection-failed'])

    // Duplicate: the second control performs no browser operation.
    const pair2 = fakePair()
    const app2 = connectApp(pair2)
    const scope = fakeScope()
    const popup2 = await acceptPopup(pair2, { worker: scope.worker }).connection
    await app2.connection.ready
    const raw = (app2.connection as unknown as { carrier: Carrier }).carrier
    raw.send({ type: 'navigate', url: 'https://popup.example/a' } as Message)
    raw.send({ type: 'navigate', url: 'https://popup.example/b' } as Message)
    raw.send({ type: 'close-popup' })
    expect(await popup2.closed).toEqual({ outcome: 'closed' })
    expect(pair2.popupProxy.replaced).toHaveLength(1)
    expectKeptUrl(pair2.popupProxy.replaced[0], 'https://popup.example/a')
    expect(pair2.popupProxy.closed).toBe(false)
    error.mockRestore()
  })
})

describe('ordering across a transition [POPUP-CONNECTION-010]', () => {
  it('delivers a reply sent before navigate to the popup before it leaves cross-origin', async () => {
    const pair = fakePair()
    const events: PopupDiagnostic[] = []
    const popupWindow = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    const app = PopupConnection.connect<Messages>(popupWindow, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN, 'https://popup-b.example'],
      onDiagnostic: (e) => void events.push(e),
    })
    // Application-driven transition: reply, then navigate.
    app.on(Ready, () => {
      app.send(new Start())
      void app.navigate('https://popup-b.example/p')
    })
    const side = acceptPopup(pair)
    const order: string[] = []
    side.endpoint.on(Start, () => void order.push('start'))
    const popup = await side.connection
    await tick()
    popup.send(new Ready(1))
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    expect(order).toEqual(['start'])
    expect(pair.popupProxy.replaced).toEqual(['https://popup-b.example/p'])
    expect(codes(events).at(-1)).toBe('control-connected')
  })
})

describe('cross-origin replacement [POPUP-CONNECTION-008/009]', () => {
  const OTHER_POPUP = 'https://popup-b.example'

  /** An application admitting two popup origins over a pair on the given one. */
  function connectMulti(pair: FakePair, fallback?: CarrierConstructor) {
    const events: PopupDiagnostic[] = []
    const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    const connection = PopupConnection.connect<Messages>(popup, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN, OTHER_POPUP],
      ...(fallback && { fallback }),
      onDiagnostic: (e) => void events.push(e),
    })
    return { connection, popup, events }
  }

  it('releases the popup endpoint instead of keeping the port, then the next origin re-handshakes', async () => {
    const pair = fakePair()
    const app = connectMulti(pair)
    const scope = fakeScope()
    const first = acceptPopup(pair, { worker: scope.worker })
    const popup = await first.connection
    await tick()

    await app.connection.navigate(`${OTHER_POPUP}/p`)
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    expect(scope.pending).toHaveLength(0) // no keep
    expect(pair.popupProxy.replaced).toEqual([`${OTHER_POPUP}/p`])
    expect(codes(first.events).at(-1)).toBe('connection-closed')
    expect(() => popup.send(new Ready(1))).toThrow('connection-closed')

    // The destination document on the other origin authenticates afresh over
    // the same opener; the application accepts it under the same connection.
    pair.relocate(OTHER_POPUP)
    const readies: number[] = []
    app.connection.on(Ready, (r) => void readies.push(r.version))
    const nextSide = acceptPopup(pair)
    const nextConnection = await nextSide.connection
    await tick()
    expect(codes(nextSide.events)).toEqual(['carrier-message-port'])
    expect(codes(app.events).filter((c) => c === 'carrier-message-port')).toHaveLength(2)
    nextConnection.send(new Ready(5))
    await tick()
    expect(readies).toEqual([5])
  })

  /** The popup has left POPUP_ORIGIN for the other one, which has not loaded yet. */
  async function departed() {
    const pair = fakePair()
    const app = connectMulti(pair)
    const popup = await acceptPopup(pair).connection
    await tick()
    await popup.navigate(`${OTHER_POPUP}/p`)
    return { pair, ...app }
  }

  it('notices a window closed before the announced document connects [POPUP-CONNECTION-006]', async () => {
    const { pair, connection } = await departed()
    connection.expectDocument!()
    expect(connection.peerOrigin).toBeNull()
    pair.popupProxy.closed = true
    expect(await connection.closed).toEqual({ outcome: 'failed', code: 'popup-unavailable' })
  })

  it('connects the announced document', async () => {
    const { pair, connection } = await departed()
    connection.expectDocument!()
    pair.relocate(OTHER_POPUP)
    await acceptPopup(pair).connection
    await tick()
    expect(connection.peerOrigin).toBe(OTHER_POPUP)
  })

  it('notices a window that closed before its departure was announced [POPUP-CONNECTION-006]', async () => {
    const { pair, connection } = await departed()
    pair.popupProxy.closed = true
    connection.expectDocument!()
    expect(await connection.closed).toEqual({ outcome: 'failed', code: 'popup-unavailable' })
  })

  it('waits on a pending fallback carrier for the announced document of a lost window [POPUP-CONNECTION-006]', async () => {
    // Before connecting, so that the window poll runs on them.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    try {
      const pair = fakePair()
      let lose!: (error: Error) => void
      const fallback = new Promise<Carrier>((_, reject) => {
        lose = reject
      })
      const { connection } = connectMulti(pair, () => fallback)
      const popup = await acceptPopup(pair).connection
      await tick()
      await popup.navigate(`${OTHER_POPUP}/p`)
      pair.popupProxy.closed = true
      connection.expectDocument!()
      const ended = vi.fn()
      void connection.closed.then(ended)
      await vi.advanceTimersByTimeAsync(60_000)
      await tick()
      expect(ended).not.toHaveBeenCalled()
      // Once that carrier is lost too, the same poll gives up.
      lose(new Error('signaling failed'))
      expect(await connection.closed).toEqual({ outcome: 'failed', code: 'popup-unavailable' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a handshake from an origin outside the set and stays live', async () => {
    const pair = fakePair()
    const app = connectMulti(pair)
    pair.appView.dispatch({
      data: { type: 'message-port', connectionVersion: CONNECTION_VERSION, connectionId: ID },
      origin: 'https://evil.example',
      source: pair.popupProxy,
    })
    await tick()
    expect(codes(app.events)).toEqual(['window-opened'])
    await acceptPopup(pair).connection
    await tick()
    expect(codes(app.events)).toContain('carrier-message-port')
  })
})

describe('navigateAway [POPUP-CONTROL-005]', () => {
  it('navigates the handle directly, retires the carrier, and stays open for the next document', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const first = acceptPopup(pair, { worker: scope.worker })
    const popup = await first.connection
    await tick()

    await app.connection.navigateAway('https://provider.example/consent')
    expect(pair.popupProxy.replaced).toEqual(['https://provider.example/consent'])
    expect(codes(app.events).at(-1)).toBe('control-direct')
    expect(scope.pending).toHaveLength(0) // nothing kept
    expect(() => app.connection.send(new Start())).toThrow('send-unavailable')
    await tick()
    // The popup document is gone with the provider page; its endpoint saw no control.
    expect(codes(first.events)).not.toContain('connection-closed')
    void popup

    // The provider returns to a participating document: a fresh handshake.
    pair.relocate(POPUP_ORIGIN)
    const readies: number[] = []
    app.connection.on(Ready, (r) => void readies.push(r.version))
    const next = await acceptPopup(pair).connection
    await tick()
    expect(codes(app.events).filter((c) => c === 'carrier-message-port')).toHaveLength(2)
    next.send(new Ready(9))
    await tick()
    expect(readies).toEqual([9])
  })

  it('rejects without direct control and is a no-op while anchor binding is pending', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    await acceptPopup(pair).connection
    await tick()
    expect(app.connection.canNavigateAway).toBe(true)
    pair.popupProxy.closed = true
    expect(app.connection.canNavigateAway).toBe(false)
    await expect(app.connection.navigateAway('https://provider.example/')).rejects.toMatchObject({
      code: 'popup-unavailable',
    })
    expect(pair.popupProxy.replaced).toEqual([])

    const blocked = connectApp(fakePair(), { blocked: true })
    expect(blocked.connection.canNavigateAway).toBeUndefined()
    await expect(
      blocked.connection.navigateAway('https://provider.example/'),
    ).resolves.toBeUndefined()
    await expect(blocked.connection.navigateAway('http://provider.example/')).rejects.toThrow(
      TypeError,
    )
  })

  it('on the popup side replaces the document without keeping the port', async () => {
    const pair = fakePair()
    connectApp(pair)
    const scope = fakeScope()
    const side = acceptPopup(pair, { worker: scope.worker })
    const popup = await side.connection
    await tick()
    await popup.navigateAway('https://provider.example/consent')
    expect(pair.popupProxy.replaced).toEqual(['https://provider.example/consent'])
    expect(scope.pending).toHaveLength(0)
    expect(codes(side.events).at(-1)).toBe('connection-closed')
    await expect(popup.navigate('https://popup.example/p')).rejects.toThrow('connection-closed')
  })
})

describe('wildcard allowlists [POPUP-CONNECTION-009]', () => {
  it("accepts any HTTPS opener origin under '*' and binds it exactly", async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const events: PopupDiagnostic[] = []
    const popup = new CurrentWindow(pair.popupWindow, noRegistration)
    const connection = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: '*',
      onDiagnostic: (e) => void events.push(e),
    })
    await connection.ready
    await tick()
    expect(codes(events)).toEqual(['carrier-message-port'])
    const starts = vi.fn()
    connection.on(Start, starts)
    app.connection.send(new Start())
    await tick()
    expect(starts).toHaveBeenCalledTimes(1)
  })

  it("rejects an opaque or non-HTTPS observed origin even under '*'", async () => {
    for (const origin of ['null', 'http://app.example']) {
      const pair = fakePair()
      const popup = new CurrentWindow(pair.popupWindow, noRegistration)
      const pending = PopupConnection.accept<Messages>(popup, {
        connectionId: ID,
        allowedApplicationOrigins: '*',
      })
      await tick()
      pair.popupView.dispatch({
        data: { type: 'message-port', connectionVersion: CONNECTION_VERSION, connectionId: ID },
        origin,
        source: pair.appProxy,
        ports: [new MessageChannel().port1],
      })
      await expect(pending.ready).rejects.toMatchObject({ code: 'handshake-rejected' })
    }
  })
})

it.each(['*', ['*'], ['*.example']] as const)(
  'authenticates wildcard admission on both endpoints and binds concrete peers: %s',
  async (origins) => {
    const pair = fakePair()
    const app = PopupConnection.connect(
      new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView),
      { connectionId: ID, allowedPopupOrigins: origins },
    )
    const popup = PopupConnection.accept(new CurrentWindow(pair.popupWindow, noRegistration), {
      connectionId: ID,
      allowedApplicationOrigins: origins,
    })
    await Promise.all([app.ready, popup.ready])
    expect(app.peerOrigin).toBe(POPUP_ORIGIN)
    expect(popup.peerOrigin).toBe(APP_ORIGIN)
    const received = vi.fn()
    popup.on(Start, received)
    app.send(new Start())
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce())
    await app.close()
  },
)

describe('isolation fallback [POPUP-CONNECTION-011/012]', () => {
  const FALLBACK = '/prover/fallback'

  /** A popup endpoint on `path` with the fallback option, over a pair. */
  function acceptIsolating(
    pair: FakePair,
    opts: {
      worker?: Parameters<typeof registrationWith>[0]
      fallback?: string
      opener?: boolean
    } = {},
  ) {
    const events: PopupDiagnostic[] = []
    const view = opts.opener === false ? { ...pair.popupWindow, opener: null } : pair.popupWindow
    const popup = new CurrentWindow(
      view as Window,
      opts.worker === undefined ? noRegistration : registrationWith(opts.worker),
      pair.popupWindow.location.hash, // captured as the host bootstrap would
    )
    const endpoint = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      isolationFallbackUrl: opts.fallback ?? FALLBACK,
      onDiagnostic: (e) => void events.push(e),
    })
    return { endpoint, events, popup }
  }

  it('installs without navigating when the document is already isolated', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    pair.setIsolated(true)
    const app = connectApp(pair)
    const side = acceptIsolating(pair)
    await side.endpoint.ready
    await tick() // the application installs its carrier on the echo, one task later
    expect(codes(side.events)).toEqual(['carrier-message-port'])
    expect(pair.popupProxy.replaced).toEqual([])
    const starts = vi.fn()
    side.endpoint.on(Start, starts)
    app.connection.send(new Start())
    await tick()
    expect(starts).toHaveBeenCalledTimes(1)
  })

  it('keeps the port before navigating, with ready pending and nothing delivered', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    const app = connectApp(pair)
    const scope = fakeScope()
    const side = acceptIsolating(pair, { worker: scope.worker })
    const starts = vi.fn()
    side.endpoint.on(Start, starts)
    await app.connection.ready
    // The application already sent into the handshake port; it must travel.
    app.connection.send(new Start())
    expect(await side.endpoint.closed).toEqual({ outcome: 'closed' })
    expect(starts).not.toHaveBeenCalled()
    expect(scope.pending).toHaveLength(1)
    expect(pair.popupProxy.replaced).toHaveLength(1)
    expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}${FALLBACK}`, 'c=1')
    expect(codes(side.events)).toEqual([
      'carrier-message-port',
      'isolation-fallback',
      'keep-acknowledged',
      'connection-closed',
    ])
    let settled = false
    void side.endpoint.ready.then(
      () => (settled = true),
      () => (settled = true),
    )
    await tick()
    expect(settled).toBe(false)

    // The isolated fallback document restores the port and receives the value once.
    pair.relocate(POPUP_ORIGIN, FALLBACK, fragmentOf(pair.popupProxy.replaced[0]))
    pair.setIsolated(true)
    const next = acceptIsolating(pair, { worker: scope.worker })
    expect(next.popup.fragment).toBe('') // consumed by accept()
    const restored = vi.fn()
    next.endpoint.on(Start, restored)
    await next.endpoint.ready
    await tick()
    expect(codes(next.events)).toEqual(['carrier-restored'])
    expect(restored).toHaveBeenCalledTimes(1)
    expect(pair.popupProxy.replaced).toHaveLength(1)
    // Still one application carrier throughout.
    expect(codes(app.events).filter((c) => c === 'carrier-message-port')).toHaveLength(1)
  })

  it('blocks cross-tab PortKeeper hijack from /prover/fallback and /prefetch while preserving genuine fallback and same-connection retries [POPUP-KEEPER-001/002]', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#ceremonyId=1&return=ok')
    const app = connectApp(pair)
    const scope = fakeScope()
    const side = acceptIsolating(pair, { worker: scope.worker })
    await app.connection.ready
    app.connection.send(new Start())
    expect(await side.endpoint.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced).toHaveLength(1)
    const hop1Token = expectKeptUrl(
      pair.popupProxy.replaced[0],
      `${POPUP_ORIGIN}${FALLBACK}`,
      'ceremonyId=1&return=ok',
    )

    // Attack Path 1: unrelated same-origin /prover/fallback tab knowing public connectionId
    // and APP_ORIGIN, with neither token nor a guessed 64-hex token.
    for (const rogueHash of [
      '#ceremonyId=1&return=denied',
      `#!libid-popup-claim=${'f'.repeat(64)}&ceremonyId=1&return=denied`,
    ]) {
      const roguePair = fakePair()
      roguePair.relocate(POPUP_ORIGIN, FALLBACK, rogueHash)
      roguePair.setIsolated(true)
      const rogue = acceptIsolating(roguePair, { worker: scope.worker, opener: false })
      await expect(rogue.endpoint.ready).rejects.toMatchObject({ code: 'fallback-unavailable' })
    }

    // Attack Path 2: unrelated same-origin /prefetch tab with wildcard allowlist knowing only
    // public connectionId (with neither token nor a guessed token).
    for (const rogueHash of [
      '#ceremonyId=1&platformId=github&ceremonyVersion=1',
      `#!libid-popup-claim=${'e'.repeat(64)}&ceremonyId=1&platformId=github&ceremonyVersion=1`,
    ]) {
      const roguePair = fakePair()
      roguePair.relocate(POPUP_ORIGIN, '/prefetch', rogueHash)
      const rogueWindow = new CurrentWindow(
        { ...roguePair.popupWindow, opener: null } as Window,
        registrationWith(scope.worker),
        rogueHash,
      )
      expect(rogueWindow.fragment).toBe('ceremonyId=1&platformId=github&ceremonyVersion=1')
      const rogueEndpoint = PopupConnection.accept<Messages>(rogueWindow, {
        connectionId: ID,
        allowedApplicationOrigins: '*',
      })
      await expect(rogueEndpoint.ready).rejects.toMatchObject({ code: 'fallback-unavailable' })
    }

    // Genuine /prover/fallback still claims the intact kept port using its per-hop capability.
    pair.relocate(POPUP_ORIGIN, FALLBACK, fragmentOf(pair.popupProxy.replaced[0]))
    pair.setIsolated(true)
    const fallbackWindow = new CurrentWindow(
      { ...pair.popupWindow, opener: null } as Window,
      registrationWith(scope.worker),
      pair.popupWindow.location.hash,
    )
    expect(fallbackWindow.fragment).toBe('ceremonyId=1&return=ok')
    const fallbackEndpoint = PopupConnection.accept<Messages>(fallbackWindow, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      isolationFallbackUrl: FALLBACK,
    })
    const received = vi.fn()
    fallbackEndpoint.on(Start, received)
    await fallbackEndpoint.ready
    await tick()
    expect(received).toHaveBeenCalledTimes(1)

    // Same-connection retry (REQ-POPUP-LIFE-02): Application navigates back to /prefetch over
    // the active carrier; /prover/fallback keeps with a fresh second token and /prefetch claims it.
    await app.connection.navigate(
      `${POPUP_ORIGIN}/prefetch`,
      new URLSearchParams({ ceremonyId: ID, platformId: 'github', ceremonyVersion: '1' }),
    )
    expect(await fallbackEndpoint.closed).toEqual({ outcome: 'closed' })
    const hop2Token = expectKeptUrl(
      pair.popupProxy.replaced.at(-1)!,
      `${POPUP_ORIGIN}/prefetch`,
      `ceremonyId=${ID}&platformId=github&ceremonyVersion=1`,
    )
    expect(hop2Token).not.toBe(hop1Token)

    pair.relocate(POPUP_ORIGIN, '/prefetch', fragmentOf(pair.popupProxy.replaced.at(-1)!))
    const retryWindow = new CurrentWindow(
      { ...pair.popupWindow, opener: null } as Window,
      registrationWith(scope.worker),
      pair.popupWindow.location.hash,
    )
    expect(retryWindow.fragment).toBe(`ceremonyId=${ID}&platformId=github&ceremonyVersion=1`)
    const retryEndpoint = PopupConnection.accept<Messages>(retryWindow, {
      connectionId: ID,
      allowedApplicationOrigins: '*',
    })
    await retryEndpoint.ready
    expect(retryEndpoint.peerOrigin).toBe(APP_ORIGIN)
    await retryEndpoint.close()
    await app.connection.close()
  })

  it('rotates per-hop claim tokens across chained same-origin hops without nesting envelopes', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/first')
    const app = connectApp(pair)
    const scope = fakeScope()
    const first = await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.ready
    await first.navigate(`${POPUP_ORIGIN}/prover`, new URLSearchParams({ c: '1' }))
    const token1 = expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}/prover`, 'c=1')

    // Non-isolated /prover claims with token1, then hops to /prover/fallback with a fresh token2.
    pair.relocate(POPUP_ORIGIN, '/prover', fragmentOf(pair.popupProxy.replaced[0]))
    const unisolated = acceptIsolating(pair, { worker: scope.worker, opener: false })
    expect(await unisolated.endpoint.closed).toEqual({ outcome: 'closed' })
    const token2 = expectKeptUrl(pair.popupProxy.replaced[1], `${POPUP_ORIGIN}${FALLBACK}`, 'c=1')
    expect(token2).not.toBe(token1)

    pair.relocate(POPUP_ORIGIN, FALLBACK, fragmentOf(pair.popupProxy.replaced[1]))
    pair.setIsolated(true)
    const isolated = acceptIsolating(pair, { worker: scope.worker, opener: false })
    await isolated.endpoint.ready
    expect(codes(isolated.events)).toEqual(['carrier-restored'])
    await isolated.endpoint.close()
    await app.connection.close()
  })

  it('preserves a literal leading # in the captured fragment across isolation fallback [POPUP-CONNECTION-013]', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '##chapter')
    const app = connectApp(pair)
    const scope = fakeScope()
    const unisolated = acceptIsolating(pair, { worker: scope.worker })
    expect(await unisolated.endpoint.closed).toEqual({ outcome: 'closed' })
    expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}${FALLBACK}`, '#chapter')
    const adopted = new CurrentWindow(
      pair.popupWindow,
      registrationWith(scope.worker),
      fragmentOf(pair.popupProxy.replaced[0]),
    )
    expect(adopted.fragment).toBe('#chapter')
    await app.connection.close()
  })

  it('does not navigate and still notifies the application when closed during keep-acknowledged', async () => {
    for (const defer of [false, true]) {
      const pair = fakePair()
      pair.relocate(POPUP_ORIGIN, '/prover')
      const app = connectApp(pair)
      const scope = fakeScope()
      const endpoint = PopupConnection.accept<Messages>(
        new CurrentWindow(pair.popupWindow, registrationWith(scope.worker)),
        {
          connectionId: ID,
          allowedApplicationOrigins: [APP_ORIGIN],
          isolationFallbackUrl: FALLBACK,
          onDiagnostic: (event) => {
            if (event.code !== 'keep-acknowledged') return
            if (defer) queueMicrotask(() => void endpoint.close())
            else void endpoint.close()
          },
        },
      )
      expect(await endpoint.closed).toEqual({ outcome: 'closed' })
      await tick()
      expect(pair.popupProxy.replaced).toEqual([])
      expect(await app.connection.closed).toEqual({ outcome: 'closed' })
    }
  })

  it('waits for the pending handshake when COOP precedes acknowledgement delivery [POPUP-CONNECTION-006]', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover')
    const scope = fakeScope()
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const postToPopup = pair.popupProxy.postMessage.bind(pair.popupProxy)
    let acknowledge!: () => void
    vi.spyOn(pair.popupProxy, 'postMessage').mockImplementationOnce((message, origin, transfer) => {
      // Relay the popup's port: it can complete its worker handoff before the app processes the ACK.
      const app = transfer![0] as MessagePort
      const relay = new MessageChannel()
      const held: unknown[] = []
      let open = false
      relay.port1.onmessage = (e) => void (open ? app.postMessage(e.data) : held.push(e.data))
      app.onmessage = (e) => relay.port1.postMessage(e.data)
      acknowledge = () => {
        open = true
        for (const value of held.splice(0)) app.postMessage(value)
      }
      postToPopup(message, origin, [relay.port2])
    })
    const app = connectApp(pair)
    const side = acceptIsolating(pair, { worker: scope.worker })
    const ended = vi.fn()
    void app.connection.closed.then(ended)
    try {
      await side.endpoint.closed
      expect(pair.popupProxy.replaced).toHaveLength(1)
      expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}${FALLBACK}`)
      pair.popupProxy.closed = true
      expect(app.connection.peerOrigin).toBeNull()
      const poll = intervals.mock.calls[0][0] as () => void
      poll()
      await Promise.resolve()
      expect(ended).not.toHaveBeenCalled()
      acknowledge()
      await app.connection.ready
      expect(app.connection.peerOrigin).toBe(POPUP_ORIGIN)
    } finally {
      await app.connection.close()
      await side.endpoint.close()
      intervals.mockRestore()
    }
  })

  it('fails the application at once when the popup refuses its origin [POPUP-PORT-001]', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const endpoint = PopupConnection.accept(new CurrentWindow(pair.popupWindow, noRegistration), {
      connectionId: ID,
      allowedApplicationOrigins: ['https://other.example'],
    })
    await expect(endpoint.ready).rejects.toThrow('handshake-rejected')
    expect(await app.connection.closed).toEqual({ outcome: 'failed', code: 'handshake-rejected' })
  })

  it('fails without looping when the fallback itself is not isolated, ending the application too', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, FALLBACK, '#c=1')
    const app = connectApp(pair)
    const side = acceptIsolating(pair, { worker: fakeScope().worker })
    await expect(side.endpoint.ready).rejects.toThrow('isolation-unavailable')
    expect(pair.popupProxy.replaced).toEqual([])
    expect(await side.endpoint.closed).toEqual({ outcome: 'failed', code: 'isolation-unavailable' })
    expect(await app.connection.closed).toEqual({ outcome: 'closed' })
  })

  it('rejects an invalid, non-HTTPS, or cross-origin fallback synchronously', () => {
    const pair = fakePair()
    for (const bad of ['http://popup.example/x', 'https://other.example/x', 'https://:bad']) {
      const popup = new CurrentWindow(pair.popupWindow, noRegistration)
      expect(() =>
        PopupConnection.accept(popup, {
          connectionId: ID,
          allowedApplicationOrigins: [APP_ORIGIN],
          isolationFallbackUrl: bad,
        }),
      ).toThrow(TypeError)
    }
    expect(pair.popupView.listeners.size).toBe(0)
  })

  it('carries the captured fragment to the fallback and rejects one spelled inline', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1&x=y%20z')
    connectApp(pair)
    // The bootstrap cleared the URL after capturing; the snapshot still travels.
    const captured = pair.popupWindow.location.hash
    pair.relocate(POPUP_ORIGIN, '/prover', '')
    const popup = new CurrentWindow(
      pair.popupWindow,
      registrationWith(fakeScope().worker),
      captured,
    )
    const events: PopupDiagnostic[] = []
    const endpoint = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      isolationFallbackUrl: '/f',
      onDiagnostic: (e) => void events.push(e),
    })
    expect(await endpoint.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced).toHaveLength(1)
    expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}/f`, 'c=1&x=y%20z')
    expect(codes(events)).toContain('keep-acknowledged')
    for (const bad of ['/f#own', '/f#']) {
      expect(() =>
        PopupConnection.accept(new CurrentWindow(pair.popupWindow, noRegistration), {
          connectionId: ID,
          allowedApplicationOrigins: [APP_ORIGIN],
          isolationFallbackUrl: bad,
        }),
      ).toThrow(TypeError)
    }
  })

  it('holds the captured fragment only while the document may still leave with it [POPUP-CONNECTION-013]', async () => {
    // An isolated document never leaves for the fallback, so nothing keeps the fragment.
    const isolated = fakePair()
    isolated.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    isolated.setIsolated(true)
    connectApp(isolated)
    const here = acceptIsolating(isolated)
    expect([here.popup.fragment, held(here.endpoint)]).toEqual(['', ''])
    await here.endpoint.ready

    // A non-isolated one holds it for the hop and drops it once it has left.
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    connectApp(pair)
    const leaving = acceptIsolating(pair, { worker: fakeScope().worker })
    expect([leaving.popup.fragment, held(leaving.endpoint)]).toEqual(['', '#c=1'])
    expect(await leaving.endpoint.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced).toHaveLength(1)
    expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}${FALLBACK}`, 'c=1')
    expect(held(leaving.endpoint)).toBe('')

    // Failing instead of leaving drops it too.
    const stuck = fakePair()
    stuck.relocate(POPUP_ORIGIN, FALLBACK, '#c=1')
    connectApp(stuck)
    const failed = acceptIsolating(stuck, { worker: fakeScope().worker })
    expect(await failed.endpoint.closed).toEqual({
      outcome: 'failed',
      code: 'isolation-unavailable',
    })
    expect(held(failed.endpoint)).toBe('')

    // Without the option the endpoint needs none at all.
    const plain = new CurrentWindow(fakePair().popupWindow, noRegistration, '#c=1')
    PopupConnection.accept(plain, { connectionId: ID, allowedApplicationOrigins: [APP_ORIGIN] })
    expect(plain.fragment).toBe('')
  })

  it('aborts on close during the hop and reports a refused keep as failure', async () => {
    /** A worker holding nothing that answers keeps as told, or never. */
    const worker = (keepReply: { ok: boolean } | null) => ({
      postMessage(message: unknown, transfer: Transferable[]) {
        const reply = transfer[transfer.length - 1] as MessagePort
        const { type } = message as { type: string }
        if (type === 'libid-popup-claim') reply.postMessage({ port: false })
        else if (keepReply) reply.postMessage(keepReply)
      },
    })
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    connectApp(pair)
    const refused = acceptIsolating(pair, { worker: worker({ ok: false }) })
    await expect(refused.endpoint.ready).rejects.toThrow('keep-failed')
    expect(pair.popupProxy.replaced).toEqual([])
    expect(await refused.endpoint.closed).toEqual({ outcome: 'failed', code: 'keep-failed' })

    const pair2 = fakePair()
    pair2.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    connectApp(pair2)
    const silent = worker(null)
    const sent = vi.spyOn(silent, 'postMessage')
    const closing = acceptIsolating(pair2, { worker: silent })
    await vi.waitFor(() =>
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'libid-popup-keep' }),
        expect.any(Array),
      ),
    )
    expect(codes(closing.events)).toContain('isolation-fallback')
    await closing.endpoint.close()
    expect(await closing.endpoint.closed).toEqual({ outcome: 'closed' })
    await tick()
    expect(pair2.popupProxy.replaced).toEqual([])
  })

  it('leaves behavior unchanged when the option is absent', async () => {
    const pair = fakePair()
    pair.relocate(POPUP_ORIGIN, '/prover', '#c=1')
    connectApp(pair)
    const side = acceptPopup(pair)
    await side.connection
    expect(codes(side.events)).toEqual(['carrier-message-port'])
    expect(pair.popupProxy.replaced).toEqual([])
  })
})

describe('loopback HTTP [POPUP-CONNECTION-009/011]', () => {
  it.each(['localhost', '127.0.0.1'])(
    'authenticates and preserves isolation continuity on %s',
    async (host) => {
      const applicationOrigin = `http://${host}:4683`
      const popupOrigin = `http://${host}:4684`
      const pair = fakePair(popupOrigin, applicationOrigin)
      pair.relocate(popupOrigin, '/prover', '#private=captured')
      const scope = fakeScope(popupOrigin)
      const app = PopupConnection.connect<Messages>(
        new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView),
        { connectionId: ID, allowedPopupOrigins: [popupOrigin] },
      )
      const accept = (allowedApplicationOrigins: readonly string[] | '*') =>
        PopupConnection.accept<Messages>(
          new CurrentWindow(
            pair.popupWindow,
            registrationWith(scope.worker),
            pair.popupWindow.location.hash,
          ),
          { connectionId: ID, allowedApplicationOrigins, isolationFallbackUrl: '/prover/fallback' },
        )
      const first = accept([applicationOrigin])
      const premature = vi.fn()
      first.on(Start, premature)
      await app.ready
      await expect(first.closed).resolves.toEqual({ outcome: 'closed' })
      app.send(new Start())
      expect(pair.popupProxy.replaced).toHaveLength(1)
      expectKeptUrl(
        pair.popupProxy.replaced[0],
        `${popupOrigin}/prover/fallback`,
        'private=captured',
      )
      expect(premature).not.toHaveBeenCalled()

      pair.relocate(popupOrigin, '/prover/fallback', fragmentOf(pair.popupProxy.replaced[0]))
      pair.setIsolated(true)
      const next = accept([applicationOrigin])
      const received = vi.fn()
      next.on(Start, received)
      await next.ready
      await tick()
      expect(received).toHaveBeenCalledTimes(1)

      // A normal HTTP departure retires the port; a fresh wildcard handshake
      // then admits the same canonical local application origin.
      await app.navigateAway(`${popupOrigin}/external`)
      pair.relocate(popupOrigin, '/prover/fallback')
      const fresh = accept('*')
      fresh.on(Start, received)
      await fresh.ready
      await tick()
      app.send(new Start())
      await tick()
      expect(received).toHaveBeenCalledTimes(2)
      await app.navigate(`${popupOrigin}/next`, new URLSearchParams('p=1'))
      await expect(fresh.closed).resolves.toEqual({ outcome: 'closed' })
      expectKeptUrl(pair.popupProxy.replaced.at(-1)!, `${popupOrigin}/next`, 'p=1')
      await app.close()
    },
  )
})

describe('structured fragments [POPUP-CONNECTION-013]', () => {
  it('serializes fragment fields into the Navigate control and direct navigation', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const params = new URLSearchParams({ c: ID, next: 'a b&c' })
    // Direct control before any carrier: the handle receives the composed URL.
    await app.connection.navigate('https://popup.example/p', params)
    expect(pair.popupProxy.replaced).toEqual([`https://popup.example/p#${params.toString()}`])
    // Over the carrier the control carries the same serialization.
    const side = acceptPopup(pair)
    await side.connection
    await tick()
    const snapshot = params.toString()
    await app.connection.navigate('https://popup-b.example/p', params)
    params.set('next', 'mutated after the call')
    expect(await side.endpoint.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced.at(-1)).toBe(`https://popup-b.example/p#${snapshot}`)
    // An empty fragment adds nothing.
    const bare = connectApp(fakePair())
    await bare.connection.navigate('https://popup.example/p', new URLSearchParams())
    expect(bare.popup.handle && (bare.popup.handle as unknown as FakeProxy).replaced).toEqual([
      'https://popup.example/p',
    ])
  })

  it('rejects an inline fragment in every public URL argument, including an empty one', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    const popup = await side.connection
    await tick()
    for (const bad of ['https://popup.example/x#c=1', 'https://popup.example/x#']) {
      await expect(app.connection.navigate(bad)).rejects.toThrow(TypeError)
      await expect(app.connection.navigateAway(bad)).rejects.toThrow(TypeError)
      await expect(popup.navigate(bad)).rejects.toThrow(TypeError)
      await expect(popup.navigateAway(bad)).rejects.toThrow(TypeError)
    }
    expect(pair.popupProxy.replaced).toEqual([])
    expect(() => popup.send(new Ready(1))).not.toThrow()
  })

  it('keeps a popup-initiated destination and fragment private to the popup', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const side = acceptPopup(pair, { worker: scope.worker })
    const popup = await side.connection
    await tick()
    const before = codes(app.events).length
    await popup.navigate(`${POPUP_ORIGIN}/next`, new URLSearchParams({ secret: 'value' }))
    expect(pair.popupProxy.replaced).toHaveLength(1)
    expectKeptUrl(pair.popupProxy.replaced[0], `${POPUP_ORIGIN}/next`, 'secret=value')
    // The application saw no control, no diagnostic, and no message.
    expect(codes(app.events)).toHaveLength(before)
    expect(scope.pending).toHaveLength(1) // continuity only; the keeper carries no URL
  })
})

describe('isolation fallback over a non-transferable carrier [POPUP-CONNECTION-014]', () => {
  const PROVER = 'https://popup-b.example'

  /** Application with a signaling-backed fallback, popup with its opener severed. */
  function severedPair(hub: ReturnType<typeof fakeSignaling>) {
    const pair = fakePair()
    pair.appProxy.closed = true // the popup's opener is gone
    const events: PopupDiagnostic[] = []
    const popupWindow = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    const app = PopupConnection.connect<Messages>(popupWindow, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN, PROVER],
      fallback: hub.application,
      onDiagnostic: (e) => void events.push(e),
    })
    return { pair, app, events }
  }

  function acceptWith(
    pair: FakePair,
    hub: ReturnType<typeof fakeSignaling>,
    isolationFallbackUrl?: string,
  ) {
    const events: PopupDiagnostic[] = []
    const popup = new CurrentWindow(
      pair.popupWindow,
      noRegistration,
      pair.popupWindow.location.hash,
    )
    const endpoint = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      fallback: hub.popup,
      ...(isolationFallbackUrl && { isolationFallbackUrl }),
      onDiagnostic: (e) => void events.push(e),
    })
    return { endpoint, events }
  }

  it('keeps the carrier an announced hop prepares its replacement over, its handle open', async () => {
    const hub = fakeSignaling()
    const { pair, app } = severedPair(hub)
    const first = acceptWith(pair, hub)
    await first.endpoint.ready
    await app.ready
    const leaving = first.endpoint.navigate(`${PROVER}/prover`, new URLSearchParams('c=1'))
    app.expectDocument!()
    await leaving
    expect(pair.popupProxy.replaced).toEqual([`${PROVER}/prover#c=1`])
    pair.relocate(PROVER, '/prover', '#c=1')
    const second = acceptWith(pair, hub)
    const starts = vi.fn()
    second.endpoint.on(Start, starts)
    await second.endpoint.ready
    await tick()
    app.send(new Start())
    await tick()
    expect(starts).toHaveBeenCalledOnce()
  })

  it.each([POPUP_ORIGIN, PROVER])(
    'hops to %s before establishing a replacement, losing gap sends',
    async (targetOrigin) => {
      const hub = fakeSignaling()
      const { pair, app, events } = severedPair(hub)
      const first = acceptWith(pair, hub)
      await first.endpoint.ready
      await app.ready
      expect(codes(events)).toContain('carrier-fallback')

      // Navigation prepares round two but cannot authenticate it before the
      // destination exists. An ordered reply still reaches the old document.
      const replies = vi.fn()
      first.endpoint.on(Start, replies)
      app.send(new Start())
      await app.navigate(`${targetOrigin}/prover`, new URLSearchParams('c=1'))
      expect(await first.endpoint.closed).toEqual({ outcome: 'closed' })
      expect(replies).toHaveBeenCalledTimes(1)
      expect(pair.popupProxy.replaced).toEqual([`${targetOrigin}/prover#c=1`])
      expect(codes(events).filter((c) => c === 'carrier-fallback')).toHaveLength(1)
      const rounds = hub.carriers.length

      // The non-isolated destination hops without spending a connection: no
      // constructor call, no new round, nothing delivered.
      pair.relocate(targetOrigin, '/prover', '#c=1')
      const second = acceptWith(pair, hub, '/prover/fallback')
      const leaked = vi.fn()
      second.endpoint.on(Start, leaked)
      expect(await second.endpoint.closed).toEqual({ outcome: 'closed' })
      expect(pair.popupProxy.replaced.at(-1)).toBe(`${targetOrigin}/prover/fallback#c=1`)
      // Leaving drops the endpoint's copy of the fragment.
      expect(held(second.endpoint)).toBe('')
      expect(codes(second.events)).toEqual(['isolation-fallback', 'connection-closed'])
      expect(hub.carriers).toHaveLength(rounds)
      expect(leaked).not.toHaveBeenCalled()
      expect(codes(events).filter((c) => c === 'carrier-fallback')).toHaveLength(1)
      expect(() => app.send(new Start())).not.toThrow() // silent loss on the retired side
      let settled = false
      void second.endpoint.ready.then(
        () => (settled = true),
        () => (settled = true),
      )
      await tick()
      expect(settled).toBe(false)

      // The isolated fallback consumes the prepared round and both directions work.
      pair.relocate(targetOrigin, '/prover/fallback', '#c=1')
      pair.setIsolated(true)
      const third = acceptWith(pair, hub, '/prover/fallback')
      const starts = vi.fn()
      third.endpoint.on(Start, starts)
      await third.endpoint.ready
      expect(codes(third.events)).toEqual(['carrier-fallback'])
      expect(hub.carriers).toHaveLength(rounds + 2)
      const readies: number[] = []
      app.on(Ready, (r) => void readies.push(r.version))
      app.send(new Start())
      third.endpoint.send(new Ready(4))
      await tick()
      expect(starts).toHaveBeenCalledTimes(1) // only the post-authentication send
      expect(readies).toEqual([4])
      expect(codes(events).filter((c) => c === 'carrier-fallback')).toHaveLength(2)
      expect(codes(events)).not.toContain('connection-closed')
      expect(codes(events)).not.toContain('connection-failed')
    },
  )

  it('closes before the hop without navigating', async () => {
    const hub = fakeSignaling()
    const { pair } = severedPair(hub)
    const side = acceptWith(pair, hub, '/prover/fallback')
    await side.endpoint.close()
    await tick()
    expect(pair.popupProxy.replaced).toEqual([])
    expect(codes(side.events)).not.toContain('isolation-fallback')
    expect(await side.endpoint.closed).toEqual({ outcome: 'closed' })
  })

  it('reports a failed reconnection through the destination only', async () => {
    const hub = fakeSignaling()
    const { pair, app, events } = severedPair(hub)
    const first = acceptWith(pair, hub, '/prover/fallback')
    expect(await first.endpoint.closed).toEqual({ outcome: 'closed' })
    expect(pair.popupProxy.replaced).toHaveLength(1)
    expect(hub.carriers).toHaveLength(0)
    pair.relocate(POPUP_ORIGIN, '/prover/fallback', '')
    pair.setIsolated(true)
    hub.failNext = true
    const second = acceptWith(pair, hub, '/prover/fallback')
    await expect(second.endpoint.ready).rejects.toMatchObject({ code: 'fallback-failed' })
    // The application is not told and still awaits its first carrier, so it
    // cannot send into a gap: there is none.
    let appEnded = false
    void app.closed.then(() => (appEnded = true))
    await tick()
    expect(appEnded).toBe(false)
    expect(() => app.send(new Start())).toThrow('send-unavailable')
    expect(codes(events)).not.toContain('connection-failed')
  })

  it('fails without looping when the fallback document stays non-isolated', async () => {
    const hub = fakeSignaling()
    const { pair } = severedPair(hub)
    pair.relocate(POPUP_ORIGIN, '/prover/fallback', '')
    const side = acceptWith(pair, hub, '/prover/fallback')
    await expect(side.endpoint.ready).rejects.toThrow('isolation-unavailable')
    expect(pair.popupProxy.replaced).toEqual([])
    expect(hub.carriers).toHaveLength(0)
  })
})

describe('fallback seam [POPUP-CONNECTION-002/004/005] [POPUP-DIAGNOSTIC-003]', () => {
  it('fails closed with fallback-unavailable exactly once when no opener and no constructor [POPUP-DIAGNOSTIC-002]', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const side = acceptPopup(fakePair(), { opener: false })
    const failure = await side.endpoint.ready.catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(PopupError)
    expect((failure as PopupError).code).toBe('fallback-unavailable')
    expect(await side.endpoint.closed).toEqual({ outcome: 'failed', code: 'fallback-unavailable' })
    expect(codes(side.events)).toEqual(['fallback-unavailable', 'connection-failed'])
    // `ready` carries this failure, so it prints no console line.
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('emits no fallback diagnostic when MessagePort succeeds', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    await side.connection
    await tick()
    expect(codes(app.events).concat(codes(side.events))).not.toContain('fallback-unavailable')
  })

  it('invokes the application constructor once, installs the carrier only when it resolves, and aborts on close', async () => {
    const pair = fakePair()
    const [appCarrier, popupCarrier] = carrierPair()
    const signals: AbortSignal[] = []
    let resolveFallback: (c: Carrier) => void = () => {}
    const fallback = vi.fn((signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<Carrier>((resolve) => {
        resolveFallback = resolve
      })
    })
    const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    const events: PopupDiagnostic[] = []
    const connection = PopupConnection.connect<Messages>(popup, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      fallback,
      onDiagnostic: (e) => void events.push(e),
    })
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(signals[0].aborted).toBe(false)
    expect(() => connection.send(new Start())).toThrow('send-unavailable')

    // MessagePort wins first; the standby stays armed.
    await acceptPopup(pair).connection
    await tick()
    expect(codes(events)).toContain('carrier-message-port')

    // The popup's next document commits fallback: resolution replaces the port carrier.
    const readies: number[] = []
    connection.on(Ready, (r) => void readies.push(r.version))
    resolveFallback(appCarrier)
    await tick()
    expect(codes(events).at(-1)).toBe('carrier-fallback')
    popupCarrier.send(new Ready(3))
    await tick()
    expect(readies).toEqual([3])

    await connection.close()
    expect(signals[0].aborted).toBe(true)
  })

  it('the popup commits its constructor only after MessagePort is unavailable', async () => {
    const pair = fakePair()
    // Neither a port nor a navigation carrier, so no continuity path exists for it.
    let deliver: (value: unknown) => void = () => {}
    const popupCarrier: Carrier = {
      peerOrigin: APP_ORIGIN,
      send: () => {},
      on: (handler) => {
        deliver = handler
        return () => {}
      },
      close: () => {},
    }
    const fallback = vi.fn(() => Promise.resolve(popupCarrier))
    const popup = new CurrentWindow({ ...pair.popupWindow, opener: null } as Window, noRegistration)
    const events: PopupDiagnostic[] = []
    const connection = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      fallback,
      onDiagnostic: (e) => void events.push(e),
    })
    await connection.ready
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(codes(events)).toEqual(['carrier-fallback'])
    const starts = vi.fn()
    connection.on(Start, starts)
    deliver({ type: 'start' })
    expect(starts).toHaveBeenCalledTimes(1)
    // Navigation over a carrier that can neither be kept nor prepared fails
    // closed without navigating [POPUP-CONNECTION-008].
    await expect(connection.navigate('https://popup.example/next')).rejects.toThrow(
      'continuity-unsupported',
    )
    expect(pair.popupProxy.replaced).toEqual([])
    expect(await connection.closed).toEqual({ outcome: 'failed', code: 'continuity-unsupported' })
  })

  it('the popup with an opener never invokes its constructor', async () => {
    const pair = fakePair()
    connectApp(pair)
    const [, popupCarrier] = carrierPair()
    const fallback = vi.fn(() => Promise.resolve(popupCarrier))
    const side = acceptPopup(pair, { fallback })
    await side.connection
    expect(fallback).not.toHaveBeenCalled()
    expect(codes(side.events)).toEqual(['carrier-message-port'])
  })
})

describe('loss is never an outcome [POPUP-CONNECTION-006]', () => {
  it('a closed popup port delivers nothing and resolves no caller operation', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const handler = vi.fn()
    app.connection.on(Ready, handler)
    const popup = await acceptPopup(pair).connection
    await tick()
    ;(popup as unknown as { carrier: Carrier }).carrier.close()
    await tick()
    expect(handler).not.toHaveBeenCalled()
    expect(codes(app.events)).not.toContain('connection-closed')
    expect(codes(app.events)).not.toContain('connection-failed')
  })
})

describe('lifecycle outcome [POPUP-CONNECTION-006] [POPUP-DIAGNOSTIC-002]', () => {
  it('settles closed on close and failed with the code on a fail-closed path', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    const popup = await side.connection
    await tick()
    await expect(app.connection.ready).resolves.toBeUndefined()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(popup as unknown as { carrier: Carrier }).carrier.send({ type: 'unknown' })
    await tick()
    expect(await app.connection.closed).toEqual({ outcome: 'failed', code: 'decode-rejected' })
    // No operation carries it: one sanitized console line, and nothing else.
    expect(error).toHaveBeenCalledExactlyOnceWith('[@libid/popup] decode-rejected')
    await popup.close()
    expect(await popup.closed).toEqual({ outcome: 'closed' })
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })

  it('rejects the application ready when it closes before any carrier', async () => {
    const app = connectApp(fakePair())
    await app.connection.close()
    await expect(app.connection.ready).rejects.toThrow('connection-closed')
  })

  it('lets a throwing caller handler propagate without failing the connection [POPUP-API-003]', async () => {
    // A synchronous test carrier so the handler's throw surfaces to the test.
    let deliver: (value: unknown) => void = () => {}
    const carrier: Carrier = {
      peerOrigin: APP_ORIGIN,
      send: () => {},
      on: (handler) => {
        deliver = handler
        return () => {}
      },
      close: () => {},
    }
    const pair = fakePair()
    const popup = new CurrentWindow({ ...pair.popupWindow, opener: null } as Window, noRegistration)
    const events: PopupDiagnostic[] = []
    const connection = PopupConnection.accept<Messages>(popup, {
      connectionId: ID,
      allowedApplicationOrigins: [APP_ORIGIN],
      fallback: () => Promise.resolve(carrier),
      onDiagnostic: (e) => void events.push(e),
    })
    connection.on(Start, () => {
      throw new Error('user secret https://leak.example')
    })
    await connection.ready
    expect(() => deliver({ type: 'start' })).toThrow('user secret')
    expect(codes(events)).toEqual(['carrier-fallback'])
    expect(() => connection.send(new Ready(1))).not.toThrow()
  })
})

describe('selection order at accept level [POPUP-CONNECTION-002]', () => {
  it('skips Service Worker registration lookup and claim when claim is false', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const silent = { postMessage: vi.fn() }
    const registrations = vi.fn(registrationWith(silent))
    const events: PopupDiagnostic[] = []
    const endpoint = PopupConnection.accept<Messages>(
      new CurrentWindow(
        pair.popupWindow,
        registrations,
        `#!libid-popup-claim=${'a'.repeat(64)}&c=1`,
      ),
      {
        connectionId: ID,
        allowedApplicationOrigins: [APP_ORIGIN],
        claim: false,
        onDiagnostic: (e) => void events.push(e),
      },
    )
    await Promise.all([endpoint.ready, app.connection.ready])
    expect(registrations).not.toHaveBeenCalled()
    expect(silent.postMessage).not.toHaveBeenCalled()
    expect(codes(events)).toEqual(['carrier-message-port'])
    expect(codes(app.events)).toContain('carrier-message-port')
  })

  it('treats a silent worker as holding nothing and continues over the opener', async () => {
    vi.useFakeTimers()
    try {
      const pair = fakePair()
      const app = connectApp(pair)
      const silent = { postMessage: () => {} }
      const side = acceptPopup(pair, {
        worker: silent,
        fragment: `#!libid-popup-claim=${'a'.repeat(64)}`,
      })
      await vi.advanceTimersByTimeAsync(2_100)
      await side.connection
      expect(codes(side.events)).toEqual(['claim-empty', 'carrier-message-port'])
      expect(codes(app.events)).toContain('carrier-message-port')
    } finally {
      vi.useRealTimers()
    }
  })

  it('commits the fallback when the opener stays silent, and when it is closed', async () => {
    vi.useFakeTimers()
    try {
      const pair = fakePair()
      pair.appView.listeners.clear() // no application listening: the opener never answers
      const [, popupCarrier] = carrierPair()
      const side = acceptPopup(pair, { fallback: popupCarrier })
      await vi.advanceTimersByTimeAsync(30_100)
      await side.connection
      expect(codes(side.events)).toEqual(['opener-timeout', 'carrier-fallback'])
    } finally {
      vi.useRealTimers()
    }
    const pair = fakePair()
    pair.appProxy.closed = true
    const [, popupCarrier] = carrierPair()
    const side = acceptPopup(pair, { fallback: popupCarrier })
    await side.connection
    expect(codes(side.events)).toEqual(['carrier-fallback'])
  })

  it('keeps an authentication failure terminal even with a fallback supplied', async () => {
    const pair = fakePair()
    const [, popupCarrier] = carrierPair()
    const fallback = vi.fn(() => Promise.resolve(popupCarrier))
    const side = acceptPopup(pair, { fallback })
    await tick()
    pair.popupView.dispatch({
      data: { type: 'message-port', connectionVersion: CONNECTION_VERSION + 1, connectionId: ID },
      origin: APP_ORIGIN,
      source: pair.appProxy,
      ports: [new MessageChannel().port1],
    })
    await expect(side.connection).rejects.toMatchObject({ code: 'handshake-rejected' })
    expect(fallback).not.toHaveBeenCalled()
    expect(codes(side.events)).toEqual(['handshake-rejected', 'connection-failed'])
  })

  it('aborts the popup-side fallback signal on close', async () => {
    const pair = fakePair()
    const [, popupCarrier] = carrierPair()
    const signals: AbortSignal[] = []
    const side = acceptPopup(pair, {
      opener: false,
      fallback: (signal) => {
        signals.push(signal)
        return Promise.resolve(popupCarrier)
      },
    })
    const popup = await side.connection
    expect(signals[0].aborted).toBe(false)
    await popup.close()
    expect(signals[0].aborted).toBe(true)
  })

  it('rejects a fragment-only navigation without touching the carrier [POPUP-CONNECTION-013]', async () => {
    const pair = fakePair()
    connectApp(pair)
    const side = acceptPopup(pair, { worker: fakeScope().worker })
    const popup = await side.connection
    await tick()
    await expect(popup.navigate(`${POPUP_ORIGIN}/p`, new URLSearchParams('other'))).rejects.toThrow(
      TypeError,
    )
    expect(() => popup.send(new Ready(1))).not.toThrow()
  })
})

describe('authenticated peer origin [POPUP-CONNECTION-009] [POPUP-KEEPER-001]', () => {
  it('exposes the selected peer on both sides and clears it on retirement', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const side = acceptPopup(pair)
    expect(app.connection.peerOrigin).toBeNull()
    expect(side.endpoint.peerOrigin).toBeNull()
    const popup = await side.connection
    await app.connection.ready
    expect(app.connection.peerOrigin).toBe(POPUP_ORIGIN)
    expect(popup.peerOrigin).toBe(APP_ORIGIN)
    await app.connection.navigateAway('https://provider.example/')
    expect(app.connection.peerOrigin).toBeNull()
    await popup.close()
    expect(popup.peerOrigin).toBeNull()
    await app.connection.close()
  })

  it.each([
    { allowedOrigin: APP_ORIGIN, isolate: false },
    { allowedOrigin: 'https://other-app.example', isolate: false },
    { allowedOrigin: 'https://other-app.example', isolate: true },
  ])(
    'restores the binding and enforces the destination allowlist %s',
    async ({ allowedOrigin, isolate }) => {
      const pair = fakePair()
      const scope = fakeScope()
      const app = connectApp(pair)
      const first = await acceptPopup(pair, { worker: scope.worker }).connection
      const navigating = first.navigate(`${POPUP_ORIGIN}/next`)
      expect(first.peerOrigin).toBeNull() // Detached before the keeper can acknowledge.
      await navigating
      const fallback = vi.fn()
      const next = PopupConnection.accept(
        new CurrentWindow(
          { ...pair.popupWindow, opener: null } as Window,
          registrationWith(scope.worker),
          fragmentOf(pair.popupProxy.replaced.at(-1)!),
        ),
        {
          connectionId: ID,
          allowedApplicationOrigins: [allowedOrigin],
          fallback,
          ...(isolate && { isolationFallbackUrl: `${POPUP_ORIGIN}/isolated` }),
        },
      )
      if (allowedOrigin === APP_ORIGIN) {
        await next.ready
        expect(next.peerOrigin).toBe(APP_ORIGIN)
        const received = vi.fn()
        next.on(Start, received)
        app.connection.send(new Start())
        await tick()
        expect(received).toHaveBeenCalledOnce()
        await next.close()
      } else {
        await expect(next.ready).rejects.toMatchObject({ code: 'handshake-rejected' })
        expect(next.peerOrigin).toBeNull()
        expect(scope.pending).toHaveLength(1) // No second keep or isolation navigation.
      }
      expect(fallback).not.toHaveBeenCalled()
      await app.connection.close()
    },
  )

  it.each([undefined, 'null', `${APP_ORIGIN}/`, 'https://other-app.example'])(
    'rejects fallback origin %s before carrier subscription',
    async (peerOrigin) => {
      const pair = fakePair()
      const carrier = {
        peerOrigin,
        send: vi.fn(),
        on: vi.fn(),
        close: vi.fn(),
      } as unknown as Carrier
      const side = acceptPopup(pair, { opener: false, fallback: carrier })
      await expect(side.endpoint.ready).rejects.toMatchObject({ code: 'handshake-rejected' })
      expect(side.endpoint.peerOrigin).toBeNull()
      expect(carrier.on).not.toHaveBeenCalled()
      expect(carrier.close).toHaveBeenCalledOnce()
    },
  )
})

describe('reported document departure [POPUP-CONNECTION-006]', () => {
  it.each([false, true])(
    'ends exactly once on pagehide with a severed handle: %s',
    async (severed) => {
      const pair = fakePair()
      const app = connectApp(pair)
      const popup = await acceptPopup(pair).connection
      const ends = vi.fn()
      void app.connection.closed.then(ends)
      if (severed) pair.popupProxy.closed = true
      await tick()
      expect(ends).not.toHaveBeenCalled()
      pair.popupView.pagehide()
      pair.popupView.pagehide()
      await tick()
      expect(ends).toHaveBeenCalledExactlyOnceWith({ outcome: 'closed' })
      await expect(popup.closed).resolves.toEqual({ outcome: 'closed' })
      expect(codes(app.events)).not.toContain('connection-failed')
      expect(() => app.connection.send({ type: 'document-departed' } as never)).toThrow('reserved')
    },
  )

  it('notifies the application when the popup closes itself', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const popup = await acceptPopup(pair).connection
    await popup.close()
    await tick()
    expect(pair.popupProxy.closed).toBe(true)
    await expect(app.connection.closed).resolves.toEqual({ outcome: 'closed' })
  })

  // WebKit on Linux drops what a process sent just before it ended with its window.
  it.each(['answered', 'silent', 'failed'])(
    'closes the window only once a worker lookup shows its messages left: %s',
    async (lookup) => {
      let resolve!: (registration: undefined) => void
      let reject!: (error: Error) => void
      const answer = new Promise<undefined>((...settle) => {
        ;[resolve, reject] = settle
      })
      const post = vi.spyOn(MessagePort.prototype, 'postMessage')
      let lastSent: unknown
      const getRegistration = () => {
        lastSent = post.mock.lastCall?.[0]
        return answer
      }
      vi.stubGlobal('navigator', { serviceWorker: { getRegistration } })
      try {
        const pair = fakePair()
        const app = connectApp(pair)
        const readies = vi.fn()
        app.connection.on(Ready, readies)
        const popup = await acceptPopup(pair).connection
        await app.connection.ready
        vi.useFakeTimers()
        popup.send(new Ready(1))
        await popup.close()
        await expect(popup.closed).resolves.toEqual({ outcome: 'closed' })
        // Only a lookup sent after the last message can vouch for it.
        expect(lastSent).toEqual(DEPARTED)
        await vi.advanceTimersByTimeAsync(KEEPER_REPLY_TIMEOUT_MS - 1)
        expect(pair.popupProxy.closed).toBe(false)
        if (lookup === 'answered') resolve(undefined)
        else if (lookup === 'failed') reject(new Error('lookup failed'))
        await vi.advanceTimersByTimeAsync(lookup === 'silent' ? 1 : 0)
        expect(pair.popupProxy.closed).toBe(true)
        vi.useRealTimers()
        await expect(app.connection.closed).resolves.toEqual({ outcome: 'closed' })
        expect(readies).toHaveBeenCalledOnce()
      } finally {
        post.mockRestore()
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    },
  )

  it('closes the window where the browser refuses the lookup itself', async () => {
    vi.stubGlobal('navigator', {
      get serviceWorker() {
        throw new DOMException('refused', 'SecurityError')
      },
    })
    const close = vi.fn()
    try {
      await closeWindow({ close })
    } finally {
      vi.unstubAllGlobals()
    }
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not report expected navigation, or departure over a retired carrier', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const scope = fakeScope()
    const popup = await acceptPopup(pair, { worker: scope.worker }).connection
    const ends = vi.fn()
    void app.connection.closed.then(ends)
    await popup.navigate(`${POPUP_ORIGIN}/next`)
    pair.popupView.pagehide()
    await tick()
    expect(ends).not.toHaveBeenCalled()
    pair.relocate(POPUP_ORIGIN, '/next', fragmentOf(pair.popupProxy.replaced.at(-1)!))
    await acceptPopup(pair, { worker: scope.worker }).connection
    await app.connection.navigateAway('https://provider.example/consent')
    pair.popupView.pagehide()
    await tick()
    expect(ends).not.toHaveBeenCalled()
    await app.connection.close()
  })

  it('rejects a departure notification in the wrong direction', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const pair = fakePair()
      const app = connectApp(pair)
      const popup = await acceptPopup(pair).connection
      await app.connection.ready
      ;(app.connection as unknown as { carrier: Carrier }).carrier.send({
        type: 'document-departed',
      })
      await tick()
      await expect(popup.closed).resolves.toEqual({ outcome: 'failed', code: 'control-rejected' })
      expect(pair.popupProxy.closed).toBe(false)
      await app.connection.close()
    } finally {
      log.mockRestore()
    }
  })

  it('a failed departure send still closes locally without reporting another failure', async () => {
    const pair = fakePair()
    const app = connectApp(pair)
    const popup = await acceptPopup(pair).connection
    const carrier = (popup as unknown as { carrier: Carrier }).carrier
    vi.spyOn(carrier, 'send').mockImplementation(() => {
      throw new Error('unavailable')
    })
    pair.popupView.pagehide()
    await expect(popup.closed).resolves.toEqual({ outcome: 'closed' })
    await app.connection.close()
  })
})

describe('unreachable window [POPUP-CONNECTION-006]', () => {
  for (const blocked of [false, true])
    it(`fails on provider closure after ${blocked ? 'native-anchor' : 'scripted'} binding`, async () => {
      const pair = fakePair()
      const app = connectApp(pair, { blocked })
      const popup = await acceptPopup(pair).connection
      await app.connection.ready
      await app.connection.navigateAway('https://provider.example/consent')
      // No package code or departure message runs on the provider page.
      pair.popupProxy.closed = true
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(app.connection.closed).resolves.toEqual({
          outcome: 'failed',
          code: 'popup-unavailable',
        })
        expect(pair.appView.listeners.size).toBe(0)
        expect(new PopupError('popup-unavailable').message).toBe('popup-unavailable')
      } finally {
        log.mockRestore()
        await app.connection.close()
        await popup.close()
      }
    })

  it('ends once, closed, when a listener closes the connection as it hears the loss', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const pair = fakePair()
      const events: PopupDiagnostic[] = []
      const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
      const connection = PopupConnection.connect<Messages>(popup, {
        connectionId: ID,
        allowedPopupOrigins: [POPUP_ORIGIN],
        onDiagnostic: (e) => {
          events.push(e)
          if (e.code === 'popup-unavailable') void connection.close()
        },
      })
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(300)
      expect(codes(events)).toEqual([
        'window-opened',
        'handle-closed',
        'popup-unavailable',
        'connection-closed',
      ])
      await expect(connection.closed).resolves.toEqual({ outcome: 'closed' })
    } finally {
      log.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps an unbound anchor pending and stops polling on explicit closure', async () => {
    vi.useFakeTimers()
    const app = connectApp(fakePair(), { blocked: true })
    const ended = vi.fn()
    void app.connection.closed.then(ended)
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ended).not.toHaveBeenCalled()
      await app.connection.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await app.connection.close()
      vi.useRealTimers()
    }
  })

  it('rejects readiness when the handle is lost before any carrier is selected', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pair = fakePair()
    const app = connectApp(pair)
    const ready = app.connection.ready.catch((error) => error)
    try {
      // Loaded first: a window lost at once instead is judged unsupported.
      await vi.advanceTimersByTimeAsync(250)
      pair.popupProxy.closed = true
      await vi.advanceTimersByTimeAsync(250)
      expect(await ready).toMatchObject({ code: 'popup-unavailable' })
      await expect(app.connection.closed).resolves.toEqual({
        outcome: 'failed',
        code: 'popup-unavailable',
      })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await app.connection.close()
      vi.useRealTimers()
      log.mockRestore()
    }
  })

  it('does not mistake isolation with a preserved carrier for disconnection', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    const [carrier, peer] = carrierPair()
    const app = connectApp(pair, { fallback: carrier })
    await app.connection.ready
    pair.popupProxy.closed = true
    const ended = vi.fn()
    void app.connection.closed.then(ended)
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ended).not.toHaveBeenCalled()
      expect(app.connection.peerOrigin).toBe(POPUP_ORIGIN)
    } finally {
      await app.connection.close()
      peer.close()
      vi.useRealTimers()
    }
  })

  for (const outcome of ['connected', 'rejected', 'closed'] as const)
    it(`waits for fallback without a deadline until ${outcome}`, async () => {
      vi.useFakeTimers()
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const pair = fakePair()
      const [carrier, peer] = carrierPair()
      const dispose = vi.spyOn(carrier, 'close')
      let resolve!: (carrier: Carrier) => void
      let reject!: () => void
      let signal!: AbortSignal
      const connection = PopupConnection.connect<Messages>(
        new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView),
        {
          connectionId: ID,
          allowedPopupOrigins: [POPUP_ORIGIN],
          fallback: (abort) => {
            signal = abort
            return new Promise<Carrier>((yes, no) => {
              resolve = yes
              reject = no
            })
          },
        },
      )
      pair.popupProxy.closed = true
      const ended = vi.fn()
      void connection.closed.then(ended)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(ended).not.toHaveBeenCalled()
        if (outcome === 'closed') await connection.close()
        if (outcome === 'rejected') reject()
        else resolve(carrier)
        await vi.advanceTimersByTimeAsync(250)
        if (outcome === 'connected') {
          await connection.ready
          expect(connection.peerOrigin).toBe(POPUP_ORIGIN)
          expect(ended).not.toHaveBeenCalled()
        } else {
          await expect(connection.closed).resolves.toEqual(
            outcome === 'closed'
              ? { outcome: 'closed' }
              : { outcome: 'failed', code: 'popup-unavailable' },
          )
          expect(signal.aborted).toBe(true)
          expect(vi.getTimerCount()).toBe(0)
          if (outcome === 'closed') expect(dispose).toHaveBeenCalledTimes(1)
        }
      } finally {
        await connection.close()
        carrier.close()
        peer.close()
        vi.useRealTimers()
        log.mockRestore()
      }
    })
})

describe('first destination commit [POPUP-CONTROL-001]', () => {
  /** A handle on the opener-origin `about:blank` until `commit()`, then cross-origin. */
  function blankHandle() {
    let committed = false
    const handle = {
      closed: false,
      postMessage() {},
      location: {
        get href() {
          if (committed) throw new DOMException('Blocked a frame', 'SecurityError')
          return 'about:blank'
        },
        replace() {},
      },
    }
    return {
      handle,
      commit: () => {
        committed = true
      },
    }
  }

  function connectBlank() {
    const { handle, commit } = blankHandle()
    const events: PopupDiagnostic[] = []
    const connection = PopupConnection.connect<Messages>(
      new OpenedWindow(handle as unknown as WindowProxy, fakePair().appView),
      {
        connectionId: ID,
        allowedPopupOrigins: [POPUP_ORIGIN],
        onDiagnostic: (e) => void events.push(e),
      },
    )
    return { connection, handle, commit, events }
  }

  it('times the commit once, from the direct navigation that left about:blank', async () => {
    vi.useFakeTimers()
    let elapsed = 100
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    try {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      elapsed = 1100
      await vi.advanceTimersByTimeAsync(1000)
      expect(codes(app.events)).not.toContain('window-committed')
      app.commit()
      const href = vi.spyOn(app.handle.location, 'href', 'get')
      elapsed = 1350
      await vi.advanceTimersByTimeAsync(1000)
      expect(href).toHaveBeenCalledOnce()
      const committed = app.events.filter((e) => e.code === 'window-committed')
      expect(committed).toEqual([expect.objectContaining({ durationMs: 1250 })])
      await app.connection.close()
      expect(codes(app.events)).not.toContain('window-uncommitted')
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('stops polling the location once a carrier establishes that the window loaded', () =>
    withClock(async () => {
      const pair = fakePair()
      const [carrier, peer] = carrierPair()
      const { connection } = connectApp(pair, { fallback: carrier })
      try {
        await connection.ready
        const href = vi.spyOn(pair.popupProxy.location, 'href', 'get')
        await vi.advanceTimersByTimeAsync(1000)
        expect(href).not.toHaveBeenCalled()
      } finally {
        await connection.close()
        peer.close()
      }
    }))

  it('drops the carrier, and reports nothing more, when a listener closes as the commit is heard', async () => {
    const pair = fakePair()
    const events: PopupDiagnostic[] = []
    const popup = new OpenedWindow(pair.popupProxy as unknown as WindowProxy, pair.appView)
    // Still on the opener's about:blank as it navigates.
    Object.defineProperty(popup, 'blank', { get: () => true })
    const close = vi.spyOn(PortCarrier.prototype, 'close')
    const connection = PopupConnection.connect<Messages>(popup, {
      connectionId: ID,
      allowedPopupOrigins: [POPUP_ORIGIN],
      onDiagnostic: (e) => {
        events.push(e)
        if (e.code === 'window-committed') {
          void connection.close()
          close.mockClear()
        }
      },
    })
    await connection.navigate('https://popup.example/p')
    await acceptPopup(pair).connection.catch(() => {})
    await tick()
    expect(codes(events)).toEqual([
      'window-opened',
      'control-direct',
      'window-committed',
      'connection-closed',
    ])
    // The carrier that arrived as the listener closed: dropped, not installed.
    expect(close).toHaveBeenCalledOnce()
    close.mockRestore()
  })

  it('counts a commit first seen as the connection ends', async () => {
    const app = connectBlank()
    await app.connection.navigate('https://popup.example/p')
    app.commit()
    await app.connection.close()
    expect(codes(app.events)).toContain('window-committed')
    expect(codes(app.events)).not.toContain('window-uncommitted')
  })

  it.each([
    ['the popup is lost', 'popup-unavailable'],
    ['the application closes it', 'connection-closed'],
  ])('reports no commit when %s while still blank', async (_, ending) => {
    vi.useFakeTimers()
    try {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      if (ending === 'popup-unavailable') {
        app.handle.closed = true
        await vi.advanceTimersByTimeAsync(RENAVIGATE_MS + 250)
      } else {
        await app.connection.close()
      }
      const found = codes(app.events)
      expect(found).toContain('window-uncommitted')
      expect(found).not.toContain('window-committed')
      // Reported before the connection's own ending.
      expect(found.indexOf('window-uncommitted')).toBeLessThan(found.length - 1)
    } finally {
      vi.useRealTimers()
    }
  })

  /** Fake timers with `performance.now` on the faked clock. */
  async function withClock(run: () => Promise<void>) {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    try {
      await run()
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  }

  it('keeps the connection when the handle reads closed for a moment, then commits [POPUP-CONNECTION-006]', () =>
    withClock(async () => {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      app.handle.closed = true
      await vi.advanceTimersByTimeAsync(1000)
      app.handle.closed = false
      app.commit()
      await vi.advanceTimersByTimeAsync(250)
      const found = codes(app.events)
      expect(found).not.toContain('connection-failed')
      expect(found).toContain('window-committed')
      const recovered = app.events.filter((e) => e.code === 'handle-recovered')
      expect(recovered).toEqual([expect.objectContaining({ durationMs: 1000 })])
      await app.connection.close()
    }))

  it('restarts the grace after a usable reading [POPUP-CONNECTION-006]', () =>
    withClock(async () => {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      app.handle.closed = true
      await vi.advanceTimersByTimeAsync(2000)
      app.handle.closed = false
      await vi.advanceTimersByTimeAsync(500)
      app.handle.closed = true
      await vi.advanceTimersByTimeAsync(1500)
      const found = codes(app.events)
      expect(found).not.toContain('connection-failed')
      expect(found.filter((code) => code === 'handle-recovered')).toHaveLength(1)
      await app.connection.close()
    }))

  it('fails after the grace when the handle stays closed, naming the reason first [POPUP-CONNECTION-006]', () =>
    withClock(async () => {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      app.handle.closed = true
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS)
      expect(codes(app.events)).not.toContain('connection-failed')
      await vi.advanceTimersByTimeAsync(250)
      expect(codes(app.events).slice(-4)).toEqual([
        'handle-closed',
        'window-uncommitted',
        'popup-unavailable',
        'connection-failed',
      ])
      const closed = app.events.find((e) => e.code === 'handle-closed')
      expect(closed?.durationMs).toBe(RENAVIGATE_MS)
    }))

  it('names a handle whose closed state cannot be read [POPUP-CONNECTION-006]', () =>
    withClock(async () => {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      Object.defineProperty(app.handle, 'closed', {
        get() {
          throw new DOMException('Blocked a frame', 'SecurityError')
        },
      })
      await vi.advanceTimersByTimeAsync(RENAVIGATE_MS + 250)
      const found = codes(app.events)
      expect(found).toContain('handle-unreadable')
      expect(found).not.toContain('handle-closed')
      expect(found.at(-1)).toBe('connection-failed')
    }))

  it('fails on the first unusable reading once the destination has committed [POPUP-CONNECTION-006]', () =>
    withClock(async () => {
      const app = connectBlank()
      await app.connection.navigate('https://popup.example/p')
      app.commit()
      await vi.advanceTimersByTimeAsync(250)
      expect(codes(app.events)).toContain('window-committed')
      app.handle.closed = true
      await vi.advanceTimersByTimeAsync(250)
      expect(codes(app.events).slice(-3)).toEqual([
        'handle-closed',
        'popup-unavailable',
        'connection-failed',
      ])
    }))
})
