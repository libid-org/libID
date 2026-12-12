import { describe, expect, it, vi } from 'vitest'
import { CONNECTION_VERSION } from './message.js'
import {
  listenForPopupPorts,
  OPENER_HANDSHAKE_TIMEOUT_MS,
  PortCarrier,
  requestApplicationPort,
} from './port.js'
import {
  APP_ORIGIN,
  type FakePair,
  fakePair,
  ID,
  OTHER_ID,
  POPUP_ORIGIN,
  tick,
} from './testing/fakes.js'

const handshake = (connectionId = ID) => ({
  type: 'message-port',
  connectionVersion: CONNECTION_VERSION,
  connectionId,
})

interface Harness {
  pair: FakePair
  ports: MessagePort[]
  fails: number
  bound: unknown[]
  stop: () => void
}

function listen(source: 'handle' | null = 'handle', pair = fakePair()): Harness {
  const h: Harness = { pair, ports: [], fails: 0, bound: [], stop: () => {} }
  h.stop = listenForPopupPorts(
    {
      view: pair.appView,
      source: source === 'handle' ? (pair.popupProxy as unknown as WindowProxy) : null,
      onBind: (s) => void h.bound.push(s),
      allowedPopupOrigins: [POPUP_ORIGIN],
      connectionId: ID,
    },
    { onPort: (port) => void h.ports.push(port), onFail: () => void h.fails++ },
  )
  return h
}

const request = (
  pair: FakePair,
  overrides: Partial<Parameters<typeof requestApplicationPort>[0]> = {},
) =>
  requestApplicationPort({
    view: pair.popupView,
    opener: pair.appProxy as unknown as WindowProxy,
    allowedOrigins: [APP_ORIGIN],
    connectionId: ID,
    signal: new AbortController().signal,
    timeoutMs: 200,
    ...overrides,
  })

const requestPort = async (pair: FakePair, overrides = {}): Promise<MessagePort> => {
  const port = await request(pair, overrides)
  if (!port) throw new Error('expected a port')
  return port.detach().port
}

async function roundTrip(app: MessagePort, popup: MessagePort): Promise<unknown[]> {
  const received: unknown[] = []
  popup.onmessage = (e) => void received.push(e.data)
  app.postMessage({ type: 'ping', n: 1 })
  await tick()
  return received
}

/**
 * Runs `start`, then every microtask it queues, in order, and returns what each threw: the
 * errors the event loop would otherwise report.
 */
function runMicrotasks(start: () => void): unknown[] {
  const microtasks: Array<() => void> = []
  const thrown: unknown[] = []
  vi.stubGlobal('queueMicrotask', (task: () => void) => void microtasks.push(task))
  try {
    start()
    for (let task = microtasks.shift(), runs = 1; task; task = microtasks.shift(), runs++) {
      // A microtask that keeps queueing itself would otherwise hang the suite.
      if (runs > 100) throw new Error('microtasks never settle')
      try {
        task()
      } catch (error) {
        thrown.push(error)
      }
    }
  } finally {
    vi.unstubAllGlobals()
  }
  return thrown
}

describe('MessagePort handshake [POPUP-PORT-001]', () => {
  it('authenticates both endpoints and resolves entangled ports after the echo', async () => {
    const h = listen()
    const popupPort = await requestPort(h.pair)
    await tick()
    expect(h.ports).toHaveLength(1)
    expect(h.fails).toBe(0)
    expect(await roundTrip(h.ports[0], popupPort)).toEqual([{ type: 'ping', n: 1 }])
    h.stop()
  })

  it('selects nothing before the popup echo', async () => {
    const h = listen()
    // Raw handshake from the popup without the echo step.
    h.pair.appProxy.postMessage(handshake(), '*')
    await tick()
    expect(h.ports).toHaveLength(0)
    expect(h.fails).toBe(0)
    h.stop()
  })

  it('rejects a mismatched echo and ignores a duplicate one', async () => {
    const h = listen()
    // Intercept the application's response to capture the transferred port.
    const transferred = await new Promise<MessagePort>((resolve) => {
      const observer = (event: MessageEvent) => {
        h.pair.popupView.removeEventListener('message', observer)
        resolve(event.ports[0])
      }
      h.pair.popupView.addEventListener('message', observer)
      h.pair.appProxy.postMessage(handshake(), '*')
    })
    transferred.postMessage({ ...handshake(), connectionVersion: CONNECTION_VERSION + 1 })
    await tick()
    expect(h.ports).toHaveLength(0)
    expect(h.fails).toBe(1)

    // A second echo after acceptance is an ordinary value, not a re-selection.
    const h2 = listen()
    const popupPort = await requestPort(h2.pair)
    await tick()
    popupPort.postMessage(handshake())
    await tick()
    expect(h2.ports).toHaveLength(1)
    expect(h2.fails).toBe(0)
    h.stop()
    h2.stop()
  })

  it('ignores events that are not addressed to this connection', async () => {
    const h = listen()
    h.pair.appProxy.postMessage({ type: 'oauth-result', state: 'x' }, '*')
    h.pair.appProxy.postMessage(handshake(OTHER_ID), '*')
    h.pair.appProxy.postMessage('string', '*')
    await tick()
    expect(h.fails).toBe(0)
    h.stop()
  })

  it('ignores an attempt from a wrong origin or source; rejects a malformed one from the peer', async () => {
    for (const ignored of [
      { data: handshake(), origin: 'https://evil.example', source: 'handle' },
      { data: handshake(), origin: POPUP_ORIGIN, source: 'other' },
    ]) {
      const h = listen()
      h.pair.appView.dispatch({
        ...ignored,
        source: ignored.source === 'handle' ? h.pair.popupProxy : {},
      })
      await tick()
      expect(h.fails, JSON.stringify(ignored)).toBe(0)
      expect(h.ports).toHaveLength(0)
      // Still live: a proper handshake succeeds afterwards.
      await requestPort(h.pair)
      await tick()
      expect(h.ports).toHaveLength(1)
      h.stop()
    }
    for (const bad of [
      { data: { ...handshake(), connectionVersion: CONNECTION_VERSION + 1 } },
      { data: { ...handshake(), extra: 1 } },
      { data: handshake(), ports: [new MessageChannel().port1] },
    ]) {
      const h = listen()
      h.pair.appView.dispatch({ origin: POPUP_ORIGIN, ...bad, source: h.pair.popupProxy })
      await tick()
      expect(h.fails, JSON.stringify(bad)).toBe(1)
      expect(h.ports).toHaveLength(0)
      h.stop()
    }
  })

  it('accepts sequential handshakes over one listener, superseding a pending attempt', async () => {
    const h = listen()
    const first = await requestPort(h.pair)
    await tick()
    // A second document handshakes; the first port is not disturbed by us.
    const second = await requestPort(h.pair)
    await tick()
    expect(h.ports).toHaveLength(2)
    expect(await roundTrip(h.ports[1], second)).toHaveLength(1)
    first.close()
    // A pending attempt (no echo yet) is superseded by a newer accepted one.
    h.pair.appProxy.postMessage(handshake(), '*')
    await tick()
    const third = await requestPort(h.pair)
    await tick()
    expect(h.ports).toHaveLength(3)
    expect(await roundTrip(h.ports[2], third)).toHaveLength(1)
    h.stop()
  })

  it('binds the native-anchor source once and pins it [POPUP-WINDOW-002]', async () => {
    const h = listen(null)
    const port = await requestPort(h.pair)
    await tick()
    expect(h.bound).toEqual([h.pair.popupProxy])
    expect(h.ports).toHaveLength(1)
    port.close()
    // A handshake from another window is not an attempt on this connection.
    h.pair.appView.dispatch({ data: handshake(), origin: POPUP_ORIGIN, source: {} })
    await tick()
    expect(h.fails).toBe(0)
    expect(h.bound).toHaveLength(1)
    h.stop()
  })

  it('lets an unacknowledged attempt lapse so a closed popup can be seen', async () => {
    vi.useFakeTimers()
    try {
      const pending = vi.fn()
      const pair = fakePair()
      listenForPopupPorts(
        {
          view: pair.appView,
          source: pair.popupProxy as unknown as WindowProxy,
          onBind: () => {},
          allowedPopupOrigins: [POPUP_ORIGIN],
          connectionId: ID,
        },
        { onPort: () => {}, onFail: () => {}, onPending: pending },
      )
      // The popup sends its handshake and is then gone before it can acknowledge.
      pair.appProxy.postMessage(handshake(), '*')
      await vi.advanceTimersByTimeAsync(0)
      expect(pending.mock.calls).toEqual([[true]])
      await vi.advanceTimersByTimeAsync(OPENER_HANDSHAKE_TIMEOUT_MS)
      expect(pending.mock.calls).toEqual([[true], [false]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers no handshake whose binding stopped the listener', async () => {
    vi.useFakeTimers()
    try {
      const pending = vi.fn()
      const pair = fakePair()
      // A diagnostics listener closes the connection as it hears the window bind.
      const stop = listenForPopupPorts(
        {
          view: pair.appView,
          source: null,
          onBind: () => stop(),
          allowedPopupOrigins: [POPUP_ORIGIN],
          connectionId: ID,
        },
        { onPort: () => {}, onFail: () => {}, onPending: pending },
      )
      const answered = vi.spyOn(pair.popupProxy, 'postMessage')
      pair.appProxy.postMessage(handshake(), '*')
      await vi.advanceTimersByTimeAsync(0)
      expect(pending).not.toHaveBeenCalled()
      expect(answered).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops listening on stop', async () => {
    const h = listen()
    h.stop()
    h.pair.appProxy.postMessage(handshake(), '*')
    await tick()
    expect(h.ports).toHaveLength(0)
    expect(h.pair.appView.listeners.size).toBe(0)
  })
})

describe('popup request', () => {
  it('rejects a response from the opener with a wrong origin, shape, or port count', async () => {
    const pair = fakePair()
    const cases: Array<{ data: unknown; origin: string; source: unknown; ports?: MessagePort[] }> =
      [
        {
          data: handshake(),
          origin: 'https://evil.example',
          source: pair.appProxy,
          ports: [new MessageChannel().port1],
        },
        { data: handshake(), origin: APP_ORIGIN, source: pair.appProxy, ports: [] },
        {
          data: { ...handshake(), connectionVersion: CONNECTION_VERSION + 1 },
          origin: APP_ORIGIN,
          source: pair.appProxy,
          ports: [new MessageChannel().port1],
        },
      ]
    for (const event of cases) {
      const pending = request(pair)
      pair.popupView.dispatch(event)
      await expect(pending).rejects.toMatchObject({ code: 'handshake-rejected' })
    }
    expect(pair.popupView.listeners.size).toBe(0)
  })

  it('answers a refused response on its port, so the application fails at once', async () => {
    const pair = fakePair()
    const channel = new MessageChannel()
    const answered = new Promise((resolve) => {
      channel.port2.onmessage = (e) => resolve(e.data)
    })
    const pending = request(pair)
    pair.popupView.dispatch({
      data: handshake(),
      origin: 'https://evil.example',
      source: pair.appProxy,
      ports: [channel.port1],
    })
    await expect(pending).rejects.toMatchObject({ code: 'handshake-rejected' })
    expect(await answered).toEqual({ ...handshake(), refused: true })
    channel.port2.close()
  })

  it('ignores unrelated traffic and another window, then resolves null when the opener stays silent', async () => {
    const pair = fakePair()
    const pending = request(pair, { timeoutMs: 30 })
    pair.popupView.dispatch({ data: { type: 'noise' }, origin: APP_ORIGIN, source: pair.appProxy })
    pair.popupView.dispatch({
      data: handshake(OTHER_ID),
      origin: APP_ORIGIN,
      source: pair.appProxy,
    })
    pair.popupView.dispatch({
      data: handshake(),
      origin: APP_ORIGIN,
      source: {},
      ports: [new MessageChannel().port1],
    })
    await expect(pending).resolves.toBeNull()
    expect(pair.popupView.listeners.size).toBe(0)
  })

  it('rejects on abort', async () => {
    const pair = fakePair()
    const controller = new AbortController()
    const pending = request(pair, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow('connection-closed')
  })
})

describe('PortCarrier [POPUP-PORT-002]', () => {
  it('forwards ordered structured-clone values without reallocation', async () => {
    const channel = new MessageChannel()
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN)
    const received: unknown[] = []
    carrier.on((value) => void received.push(value))
    const bytes = new Uint8Array([1, 2, 3])
    channel.port2.postMessage({ type: 'a', bytes })
    channel.port2.postMessage({ type: 'b' })
    await tick()
    expect(received.map((v) => (v as { type: string }).type)).toEqual(['a', 'b'])
    expect((received[0] as { bytes: Uint8Array }).bytes).toBeInstanceOf(Uint8Array)
    carrier.close()
    expect(() => carrier.send({ type: 'x' })).toThrow('send-unavailable')
    expect(() => carrier.close()).not.toThrow()
  })

  it('surrenders a started port, collecting what it still dispatches into the backlog', async () => {
    const channel = new MessageChannel()
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, [{ type: 'earlier' }])
    const handler = vi.fn()
    carrier.on(handler)
    await tick()
    expect(handler).toHaveBeenCalledWith({ type: 'earlier' })
    handler.mockClear()
    const { port, backlog } = carrier.detach()
    expect(port).toBe(channel.port1)
    expect(() => carrier.send({ type: 'x' })).toThrow('send-unavailable')
    channel.port2.postMessage({ type: 'after' })
    await tick()
    expect(handler).not.toHaveBeenCalled()
    expect(backlog).toEqual([{ type: 'after' }])
  })

  it('delivers its backlog ahead of everything still queued in the port', async () => {
    const channel = new MessageChannel()
    channel.port2.postMessage({ type: 'queued' })
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, [{ type: 'held' }])
    const received: unknown[] = []
    carrier.on((value) => void received.push(value))
    await tick()
    expect(received).toEqual([{ type: 'held' }, { type: 'queued' }])
    carrier.close()
  })

  it('delivers the rest of its backlog in order when a handler throws [POPUP-API-003] [POPUP-KEEPER-001]', async () => {
    const channel = new MessageChannel()
    channel.port2.postMessage({ type: 'queued' })
    const backlog = [{ type: 'fails' }, { type: 'held' }, { type: 'fails' }]
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, backlog)
    const failure = new Error('handler failure')
    const received: unknown[] = []
    const thrown = runMicrotasks(() =>
      carrier.on((value) => {
        received.push(value)
        if ((value as { type: string }).type === 'fails') throw failure
      }),
    )
    await tick()
    expect(received).toEqual([
      { type: 'fails' },
      { type: 'held' },
      { type: 'fails' },
      { type: 'queued' },
    ])
    expect(thrown).toHaveLength(2)
    for (const error of thrown) expect(error).toBe(failure)
    carrier.close()
  })

  it('hands the undelivered backlog on when a delivered value makes the document leave [POPUP-CONNECTION-003]', async () => {
    const channel = new MessageChannel()
    channel.port2.postMessage({ type: 'queued' })
    const backlog = [{ type: 'leave' }, { type: 'second' }, { type: 'third' }]
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, backlog)
    const received: unknown[] = []
    let handedOn: unknown[] = []
    carrier.on((value) => {
      received.push(value)
      if ((value as { type: string }).type === 'leave') handedOn = carrier.detach().backlog
    })
    await tick()
    expect(received).toEqual([{ type: 'leave' }])
    // What the port still dispatches joins after the values the handler did not reach.
    expect(handedOn).toEqual([{ type: 'second' }, { type: 'third' }, { type: 'queued' }])
  })

  it('hands the rest on and stops when a handler detaches then throws [POPUP-API-003] [POPUP-CONNECTION-003]', async () => {
    const channel = new MessageChannel()
    channel.port2.postMessage({ type: 'queued' })
    const backlog = [{ type: 'leave' }, { type: 'second' }]
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, backlog)
    const failure = new Error('handler failure')
    const received: unknown[] = []
    let handedOn: unknown[] = []
    const thrown = runMicrotasks(() =>
      carrier.on((value) => {
        received.push(value)
        handedOn = carrier.detach().backlog
        throw failure
      }),
    )
    await tick()
    expect(thrown).toHaveLength(1)
    expect(thrown[0]).toBe(failure)
    expect(received).toEqual([{ type: 'leave' }])
    expect(handedOn).toEqual([{ type: 'second' }, { type: 'queued' }])
  })

  it('surrenders an unstarted port untouched, with only the backlog it was given', () => {
    const channel = new MessageChannel()
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN, [{ type: 'held' }])
    const { port, backlog } = carrier.detach()
    expect(port.onmessage).toBeNull()
    expect(backlog).toEqual([{ type: 'held' }])
  })

  it('hands an undeserializable value to routing as undecodable', () => {
    const channel = new MessageChannel()
    const carrier = new PortCarrier(channel.port1, APP_ORIGIN)
    const handler = vi.fn()
    carrier.on(handler)
    channel.port1.onmessageerror?.(new MessageEvent('messageerror'))
    expect(handler).toHaveBeenCalledWith(undefined)
    carrier.close()
  })
})
