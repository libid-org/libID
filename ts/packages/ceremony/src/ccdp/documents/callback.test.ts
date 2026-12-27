import { PopupError } from '@libid/popup'
import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterEach, beforeEach, expect, it, type Mock, vi } from 'vitest'
import { CEREMONY_ID, type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { messages, popupErrorMessages } from '../uiMessages.js'
import { startCallback } from './callback.js'

const { accept, current } = vi.hoisted(() => ({ accept: vi.fn(), current: vi.fn() }))

vi.mock('@libid/popup', async (original) => ({
  ...(await original<typeof import('@libid/popup')>()),
  accept,
  currentWindow: current,
}))

vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

const id = CEREMONY_ID

const v1Inputs = [['https://app.test', 'https://ccdp.test'], 'https://ccdp.test']

let connection: FakeConnection
let ui: FakeDocumentUi
let config: unknown
let locationInput: {
  search: string
  hash: string
  pathname: string
  origin: string
  replace: Mock<(url: string) => void>
}

const BEGAN = 1_798_174_800_000
const LOADED_MS = 4_000.5

const cleared = () => expect(locationInput.search + locationInput.hash).toBe('')

beforeEach(() => {
  vi.stubGlobal('window', { close: vi.fn() })
  vi.clearAllMocks()
  // Loading the document took 4 s of the code's time.
  vi.spyOn(Date, 'now').mockReturnValue(BEGAN + 4_001)
  vi.spyOn(performance, 'now').mockReturnValue(LOADED_MS)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  connection = fakeConnection({ peerOrigin: 'https://app.test' })
  ui = fakeDocumentUi()
  config = v1Inputs
  locationInput = {
    search: '',
    hash: `#state=v1.${id}&error=access_denied`,
    pathname: '/callback',
    origin: 'https://bridge.test',
    replace: vi.fn(),
  }
  vi.stubGlobal('location', locationInput)
  vi.stubGlobal('history', {
    replaceState: vi.fn(() => {
      locationInput.search = ''
      locationInput.hash = ''
    }),
  })
  vi.stubGlobal('document', { getElementById: () => ({ textContent: JSON.stringify(config) }) })
  vi.spyOn(ui, 'failView').mockImplementation(cleared)
  accept.mockImplementation(() => {
    cleared()
    return connection
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The Prover fragment of the one navigation Callback made. */
const proverFragment = () => new URLSearchParams(connection.navigations[0].fragment)

it('clears before acceptance and preserves exact private return with shared deployment inputs, exchanging nothing [KIT-006] [KIT-010] [KIT-012] [TEST-CCDP-03] [LIBID-ASSET-006] [LIBID-OAUTH-005] [LIBID-OAUTH-011] [LIBID-OAUTH-028] [LIBID-BROWSER-004]', async () => {
  const original = locationInput.hash
  connection.peerOrigin = 'https://other-app.test'
  config = [['https://other-app.test', 'https://other-ccdp.test'], 'https://other-ccdp.test']
  const send = vi.spyOn(connection, 'send')
  const navigate = vi.spyOn(connection, 'navigate')
  // Only the isolated Prover exchanges the return; Callback fetches nothing.
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  startCallback()
  await Promise.resolve()
  expect(fetch).not.toHaveBeenCalled()
  expect(accept).toHaveBeenCalledWith(undefined, {
    connectionId: id,
    allowedApplicationOrigins: ['https://other-app.test', 'https://other-ccdp.test'],
    claim: false,
    onDiagnostic: expect.any(Function),
  })
  expect(connection.navigations).toEqual([
    {
      url: 'https://other-ccdp.test/ccdp/v1/prover',
      fragment: new URLSearchParams({
        ceremonyId: id,
        applicationOrigin: 'https://other-app.test',
        oauthQuery: '',
        oauthFragment: original,
        returnedAt: String(BEGAN),
      }).toString(),
      away: false,
    },
  ])
  expect(connection.sent).toEqual([
    { type: 'event', event: 'authorization', phase: 'finished', timestamp: expect.any(Number) },
  ])
  expect(send.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0])
})

it('takes a renewed return to its page, clears it first and asks for no Application', () => {
  const query = `?code=b&state=v1.renew.${id}`
  locationInput.hash = ''
  locationInput.search = query
  locationInput.replace.mockImplementation(cleared)
  startCallback()
  expect(locationInput.replace).toHaveBeenCalledExactlyOnceWith(
    `https://ccdp.test/ccdp/v1/prover/renewal#${new URLSearchParams({
      oauthQuery: query,
      oauthFragment: '',
      returnedAt: String(BEGAN),
    })}`,
  )
  expect(accept).not.toHaveBeenCalled()
  expect(window.close).not.toHaveBeenCalled()
})

it.each([
  ['another value beside its state', `?code=b&state=v1.renew.${id}&state=v1.renew.${id}`],
  ['a malformed value', '?code=b&state=v1.renew.x'],
])('refuses a renewed return with %s', (_name, query) => {
  locationInput.hash = ''
  locationInput.search = query
  startCallback()
  expect(locationInput.replace).not.toHaveBeenCalled()
  expect(ui.failView).toHaveBeenCalledOnce()
})

it('takes a renewed return only to an admitted CCDP origin', () => {
  config = [['https://app.test'], 'https://ccdp.test']
  locationInput.hash = ''
  locationInput.search = `?code=b&state=v1.renew.${id}`
  startCallback()
  expect(locationInput.replace).not.toHaveBeenCalled()
  expect(ui.failView).toHaveBeenCalledOnce()
})

it.each(['2', '99', '99999999999999999999'])(
  'rejects unbundled/retired version %s locally [LIBID-ASSET-015] [LIBID-ASSET-007]',
  (version) => {
    locationInput.hash = `#state=v${version}.${id}`
    startCallback()
    expect(ui.failView).toHaveBeenCalledWith(expect.stringContaining('no longer supported'))
    expect(accept).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
    expect(connection.sent).toEqual([])
  },
)

it.each([
  { search: `?state=v1.${id}`, hash: `#state=v1.${id}` },
  { hash: `#state=v01.${id}` },
  { hash: `#state=v0.${id}` },
  { hash: `#state=v1.${id.toUpperCase()}` },
  { hash: '#state=v1.invalid' },
  { hash: `#state=v1.${id}%FF` },
  { hash: '#code=x' },
  { hash: `#${'x'.repeat(32768)}` },
])(
  'clears malformed or oversized return before fixed local failure [KIT-010] [LIBID-OAUTH-005] [LIBID-OAUTH-023]',
  (input) => {
    Object.assign(locationInput, input)
    startCallback()
    expect(ui.failView).toHaveBeenCalledWith(expect.stringMatching(/Return to your application/))
    expect(accept).not.toHaveBeenCalled()
  },
)

it.each(
  [
    null,
    {},
    { versionedInputs: { 1: v1Inputs } },
    [],
    [['https://app.test']],
    [[], 'https://ccdp.test'],
    [['https://app.test'], 'https://ccdp.test'], // Missing effective CCDP admission.
    [['https://app.test', 'https://app.test'], 'https://ccdp.test'],
    [['https://app.test/path'], 'https://ccdp.test'],
    [['https://app.test'], 'https://ccdp.test/path'],
    ['https://app.test', 'https://ccdp.test'],
    [[null], 'https://ccdp.test'],
    [['https://app.test'], null],
  ].map((input) => ({ input })),
)('rejects malformed deployment data before connection setup [KIT-010]', ({ input }) => {
  config = input
  startCallback()
  expect(ui.failView).toHaveBeenCalledWith(expect.stringMatching(/Return to your application/))
  expect(accept).not.toHaveBeenCalled()
})

it.each([null, { textContent: '' }, { textContent: '[' }])(
  'reports a missing or unparsable deployment slot as invalid inputs: %o [KIT-010]',
  (slot) => {
    vi.stubGlobal('document', { getElementById: () => slot })
    startCallback()
    expect(ui.failView).toHaveBeenCalledExactlyOnceWith(
      messages.returnToApplication(messages.invalidCallbackInputs),
    )
    expect(accept).not.toHaveBeenCalled()
  },
)

it('clears a double-slash callback path without treating it as another host [CSP-005]', () => {
  locationInput.pathname = '//auth/callback'
  startCallback()
  expect(history.replaceState).toHaveBeenCalledWith(null, '', 'https://bridge.test//auth/callback')
  expect(accept).toHaveBeenCalledOnce()
})

it.each([[], [null], [{ optional: { nested: [1, 2] } }]].map((trailing) => ({ trailing })))(
  'ignores optional trailing inputs and deeply freezes the parsed list [LIBID-ASSET-015] [KIT-010] [LIBID-ASSET-006]',
  async ({ trailing }) => {
    config = [...v1Inputs, ...trailing]
    const parse = vi.spyOn(JSON, 'parse')
    try {
      startCallback()
      await Promise.resolve()
      const inputs = parse.mock.results[0].value
      expect(Object.isFrozen(inputs)).toBe(true)
      expect(Object.isFrozen(inputs[0])).toBe(true)
      if (inputs[2]?.optional) {
        expect(Object.isFrozen(inputs[2].optional.nested)).toBe(true)
        expect(() => inputs[2].optional.nested.push(3)).toThrow()
      }
      expect(accept).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          allowedApplicationOrigins: ['https://app.test', 'https://ccdp.test'],
        }),
      )
      expect(connection.navigations).toEqual([
        { url: 'https://ccdp.test/ccdp/v1/prover', fragment: expect.any(String), away: false },
      ])
    } finally {
      parse.mockRestore()
    }
  },
)

it('does not prevent private navigation when the advisory readiness send fails [LIBID-OAUTH-028]', async () => {
  vi.spyOn(connection, 'send').mockImplementationOnce(() => {
    throw new Error('transport send failure')
  })
  startCallback()
  await Promise.resolve()
  expect(connection.navigations).toHaveLength(1)
})

it('takes the selected peer from authentication, never from OAuth fields or allowlist order [TEST-CCDP-04] [LIBID-OAUTH-017]', async () => {
  config = [
    ['https://other-app.test', 'https://app.test', 'https://ccdp.test'],
    'https://ccdp.test',
  ]
  locationInput.hash += '&applicationOrigin=https%3A%2F%2Fother-app.test'
  startCallback()
  await Promise.resolve()
  expect(proverFragment().get('applicationOrigin')).toBe('https://app.test')
  expect(proverFragment().get('oauthFragment')).toContain('applicationOrigin=')
})

it('reports a return whose Prover fragment would exceed its bound instead of navigating [LIBID-OAUTH-005]', async () => {
  // Within Callback's own bound, but every `/` re-encodes to three characters.
  locationInput.hash = `#state=v1.${id}&code=${'/'.repeat(22000)}`
  startCallback()
  await vi.waitFor(() =>
    expect(connection.sent).toEqual([
      {
        type: 'ceremony-failed',
        event: 'authorization',
        message: messages.oauthReturnTooLarge,
      },
    ]),
  )
  expect(connection.navigations).toEqual([])
})

it.each([null, 'null', 'https://app.test/'])(
  'fails locally when the authenticated peer origin is unavailable or invalid: %s [TEST-CCDP-04]',
  async (value) => {
    connection.peerOrigin = value
    startCallback()
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
    expect(connection.navigations).toEqual([])
    expect(connection.sent).toEqual([])
  },
)

it.each(['ready-first', 'closed-first'])(
  'keeps the connection failure visible locally when Application is unreachable: %s [TEST-CCDP-08] [LIBID-OAUTH-030]',
  async (order) => {
    const error = new PopupError('fallback-unavailable')
    connection = fakeConnection({ ready: 'pending', peerOrigin: null })
    startCallback()
    if (order === 'ready-first') connection.settle(error)
    connection.end({ outcome: 'failed', code: error.code })
    if (order === 'closed-first') connection.settle(error)
    await vi.waitFor(() =>
      expect(ui.failures).toEqual([messages.returnToApplication(popupErrorMessages[error.code])]),
    )
    expect(connection.navigations).toEqual([])
    expect(connection.sent).toEqual([])
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
  },
)

it.each(['no-opener', 'opener-timeout'])(
  'moves a Callback left without its opener to the CCDP page for %s, naming at most the ceremony [TEST-CCDP-03A] [LIBID-BROWSER-034]',
  async (cause) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const error = new PopupError('fallback-unavailable')
    connection = fakeConnection({ ready: 'pending', peerOrigin: null })
    startCallback()
    if (cause === 'opener-timeout')
      accept.mock.calls[0][1].onDiagnostic({ code: 'opener-timeout', timestamp: 0 })
    connection.settle(error)
    connection.end({ outcome: 'failed', code: error.code })
    await vi.waitFor(() =>
      expect(locationInput.replace).toHaveBeenCalledExactlyOnceWith(
        `https://ccdp.test/ccdp/v1/diag/${cause}${cause === 'no-opener' ? `#${id}` : ''}`,
      ),
    )
    // The failure is drawn first, and stays if the move is refused; the cause page closes the window.
    expect(ui.failures).toEqual([messages.returnToApplication(popupErrorMessages[error.code])])
    expect(window.close).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  },
)

it.each(['connected', 'rejected'] as const)(
  'stays on a failure the Application can hear of or another refusal: %s [TEST-CCDP-03A] [LIBID-BROWSER-034]',
  async (kind) => {
    if (kind === 'connected')
      vi.spyOn(connection, 'navigate').mockImplementationOnce(async () => {
        connection.end({ outcome: 'failed', code: 'fallback-unavailable' })
      })
    else connection = fakeConnection({ ready: 'pending', peerOrigin: null })
    startCallback()
    if (kind === 'rejected') {
      const error = new PopupError('handshake-rejected')
      connection.settle(error)
      connection.end({ outcome: 'failed', code: error.code })
    }
    await vi.waitFor(() => expect(ui.failures).toHaveLength(1))
    expect(locationInput.replace).not.toHaveBeenCalled()
    expect(window.close).toHaveBeenCalledOnce()
  },
)

it('closes the failure page when the move to the opener cause is refused [LIBID-BROWSER-034]', async () => {
  const close = vi.fn()
  vi.stubGlobal('window', { close })
  locationInput.replace.mockImplementation(() => {
    throw new TypeError('blocked')
  })
  const error = new PopupError('fallback-unavailable')
  connection = fakeConnection({ ready: 'pending', peerOrigin: null })
  startCallback()
  connection.settle(error)
  connection.end({ outcome: 'failed', code: error.code })
  await vi.waitFor(() => expect(locationInput.replace).toHaveBeenCalledOnce())
  expect(ui.failures).toEqual([messages.returnToApplication(popupErrorMessages[error.code])])
  expect(close).toHaveBeenCalledOnce()
})

it('ignores readiness that arrives after the connection closed [LIBID-BROWSER-022]', async () => {
  connection = fakeConnection({ ready: 'pending', peerOrigin: 'https://app.test' })
  startCallback()
  connection.end()
  connection.settle()
  await connection.ready
  expect(ui.failures).toEqual([messages.returnToApplication(messages.callbackClosed)])
  // The ended connection cannot carry the report; its loss is logged locally.
  expect(connection.sent).toEqual([])
  expect(console.error).toHaveBeenCalledExactlyOnceWith('[ceremony] failure report unavailable')
  expect(connection.navigations).toEqual([])
})

it.each(['*', '*.lib.id'])(
  'passes Bridge admission pattern %s to Popup and retains only the exact authenticated origin',
  async (pattern) => {
    config = [[pattern, 'https://ccdp.test'], 'https://ccdp.test']
    connection.peerOrigin = 'https://wallet.preview.lib.id'
    startCallback()
    await Promise.resolve()
    expect(accept).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        allowedApplicationOrigins: [pattern, 'https://ccdp.test'],
      }),
    )
    expect(proverFragment().get('applicationOrigin')).toBe(connection.peerOrigin)
  },
)

it.each(['success', 'rejected', 'failed'] as const)(
  'distinguishes expected connection retirement from a failed handoff: %s [TEST-CCDP-08]',
  async (outcome) => {
    const navigate = vi.spyOn(connection, 'navigate').mockImplementationOnce(async () => {
      connection.end(
        outcome === 'failed'
          ? { outcome: 'failed', code: 'fallback-unavailable' }
          : { outcome: 'closed' },
      )
      await Promise.resolve()
      if (outcome === 'rejected') throw new Error('Navigation failed')
    })
    startCallback()
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce())
    expect(ui.failures).toHaveLength(outcome === 'success' ? 0 : 1)
    if (outcome === 'success') expect(console.error).not.toHaveBeenCalled()
  },
)

it('reports Callback failure before requesting local closure [TEST-CCDP-08A]', async () => {
  vi.spyOn(connection, 'navigate').mockRejectedValueOnce(new Error('Cannot navigate'))
  const send = vi.spyOn(connection, 'send')
  startCallback()
  await vi.waitFor(() => expect(window.close).toHaveBeenCalledOnce())
  expect(connection.sent.at(-1)).toMatchObject({ type: 'ceremony-failed' })
  expect(send.mock.invocationCallOrder.at(-1)).toBeLessThan(
    vi.mocked(window.close).mock.invocationCallOrder[0],
  )
})
