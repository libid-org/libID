import { type Carrier, PopupConnection, PopupWindow } from '@libid/popup'
import { afterEach, expect, it, vi } from 'vitest'
import { CEREMONY_ID, ccdpClient, testnet } from '../../testing/index.js'
import { isCeremonyId } from '../navigation.js'

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['https://ccdp.test', 'https://bridge.test', true],
  ['https://ccdp.test', 'https://ccdp.test', true],
  ['https://bridge.test', 'https://bridge.test', true],
  ['https://ccdp.test', 'https://untrusted.test', false],
])(
  'connect admits the configured peer and preserves composition: %s / %s [LIBID-MOD-017]',
  async (ccdpOrigin, peerOrigin, admitted) => {
    const handle = { closed: false, close: vi.fn() }
    vi.stubGlobal('window', Object.assign(new EventTarget(), { open: () => handle }))
    const popup = PopupWindow.open('left=0,top=0')
    const client = await ccdpClient({ ccdpOrigin, platforms: { google: { clientId: 'client' } } })
    let receive: (message: unknown) => void = () => {}
    const carrier: Carrier = {
      peerOrigin,
      send: vi.fn(),
      on(handler) {
        receive = handler
        return () => {}
      },
      close: vi.fn(),
    }
    const fallback = vi.fn(async (_signal: AbortSignal) => carrier)
    const onDiagnostic = vi.fn()
    // A JavaScript caller can neither widen the configuration-derived allowlist nor pick the ID.
    const options = {
      connectionId: CEREMONY_ID,
      fallback,
      onDiagnostic,
      allowedPopupOrigins: ['*'],
    }
    const connection = client.connect<{ type: 'wallet' }>(popup, options)
    expect(connection.connectionId).not.toBe(CEREMONY_ID)
    const observed = vi.fn()
    connection.on({ type: 'wallet', decode: () => ({ type: 'wallet' }) }, observed)
    try {
      if (admitted) {
        await connection.ready
        expect(connection.peerOrigin).toBe(peerOrigin)
        receive({ type: 'wallet' })
        expect(observed).toHaveBeenCalledWith({ type: 'wallet' })
        connection.send({ type: 'wallet' })
        expect(carrier.send).toHaveBeenCalledWith({ type: 'wallet' })
        expect(onDiagnostic).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'carrier-fallback' }),
        )
        expect(handle.close).not.toHaveBeenCalled()
      } else {
        await expect(connection.ready).rejects.toMatchObject({ code: 'handshake-rejected' })
        expect(observed).not.toHaveBeenCalled()
        expect(carrier.send).not.toHaveBeenCalled()
      }
    } finally {
      await connection.close()
    }
    expect(fallback).toHaveBeenCalledOnce()
    expect(fallback.mock.calls[0][0].aborted).toBe(true)
    expect(carrier.close).toHaveBeenCalledOnce()
  },
)

it('gives each connection a fresh ID, which its ceremony runs under [KIT-007] [KIT-008]', async () => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { open: () => ({ closed: false }) }))
  const client = await ccdpClient({
    ccdpOrigin: 'https://ccdp.test',
    platforms: { google: { clientId: 'client' } },
  })
  const [first, second] = [1, 2].map(() => client.connect(PopupWindow.open('left=0,top=0')))
  for (const { connectionId } of [first, second]) expect(isCeremonyId(connectionId)).toBe(true)
  expect(first.connectionId).not.toBe(second.connectionId)
  const ceremony = client.new(first, 'google', testnet, new Uint8Array(32), new Uint8Array())
  expect(new URL(ceremony.launchUrl).hash).toContain(`ceremonyId=${first.connectionId}`)
  await Promise.all([first.close(), second.close()])
})

it('declares that the first destination, Prefetch, keeps the opener', async () => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { open: () => ({ closed: false }) }))
  const connect = vi.spyOn(PopupConnection, 'connect')
  const client = await ccdpClient({
    ccdpOrigin: 'https://ccdp.test',
    platforms: { google: { clientId: 'client' } },
  })
  const connection = client.connect(PopupWindow.open('left=0,top=0'), {
    keepsOpener: false,
  } as never)
  try {
    expect(connect.mock.calls[0][1]).toMatchObject({ keepsOpener: true })
  } finally {
    await connection.close()
    connect.mockRestore()
  }
})

it('runs the popup over a window the person chose to try in a browser its engine tells, where libID hands off without one [REQ-HANDOFF-04]', async () => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { open: () => ({ closed: false }) }))
  vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Android WebView' }] } })
  vi.stubGlobal('location', new URL('https://app.test/'))
  const store = { get: async () => null, put: async () => {} }
  const client = await ccdpClient(
    { ccdpOrigin: 'https://ccdp.test', platforms: { google: { clientId: 'client' } } },
    undefined,
    { handoff: { store, ledger: testnet, describe: () => 'Link this wallet' } },
  )
  PopupWindow.forget()
  const tried = client.connect(PopupWindow.open('left=0,top=0'))
  // The trial covered that one creation: the browser reads embedded again.
  expect(PopupWindow.supported).toBe(false)
  const run = client.new(tried, 'google', testnet, new Uint8Array(32), new Uint8Array())
  expect(run.launchUrl).toMatch(/\/prefetch#/)
  const windowless = client.connect(PopupWindow.open('left=0,top=0'))
  const handoff = client.new(windowless, 'google', testnet, new Uint8Array(32), new Uint8Array())
  expect(handoff.launchUrl).not.toMatch(/\/prefetch#/)
  // One the application connected itself, whatever its window, hands off where the browser reads
  // embedded, and stays the application's to close.
  PopupWindow.forget()
  const own = PopupConnection.connect(PopupWindow.open('left=0,top=0'), {
    connectionId: crypto.randomUUID(),
    allowedPopupOrigins: ['https://ccdp.test'],
  })
  const ended = vi.fn()
  void own.closed.then(ended)
  const elsewhere = client.new(own, 'google', testnet, new Uint8Array(32), new Uint8Array())
  expect(elsewhere.launchUrl).not.toMatch(/\/prefetch#/)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(ended).not.toHaveBeenCalled()
  await Promise.all([tried.close(), windowless.close(), own.close()])
})

it('cancels a blocked anchor where it hands off, which would replace the page [REQ-HANDOFF-04]', async () => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { open: () => null }))
  vi.stubGlobal('navigator', {
    userAgentData: { brands: [{ brand: 'Android WebView' }] },
    userActivation: { isActive: true },
  })
  vi.stubGlobal('location', new URL('https://app.test/'))
  vi.stubGlobal('HTMLAnchorElement', class {})
  const store = { get: async () => null, put: async () => {} }
  const client = await ccdpClient(
    { ccdpOrigin: 'https://ccdp.test', platforms: { google: { clientId: 'client' } } },
    undefined,
    { handoff: { store, ledger: testnet, describe: () => 'Link this wallet' } },
  )
  PopupWindow.forget()
  const anchor = new (globalThis.HTMLAnchorElement as unknown as new () => object)()
  const event = { currentTarget: anchor, preventDefault: vi.fn() } as unknown as MouseEvent
  // No window for the tried tap: its anchor's navigation is left to open one.
  const conn = client.connect(PopupWindow.fromAnchor(event, 'left=0,top=0'))
  expect(event.preventDefault).not.toHaveBeenCalled()
  client.new(conn, 'google', testnet, new Uint8Array(32), new Uint8Array())
  expect(event.preventDefault).toHaveBeenCalled()
})
