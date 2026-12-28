import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeBroadcastChannel } from '../../testing/channels.js'
import { type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { isTooOld, renewAuthorization } from './renewAuthorization.js'

const START = 1_798_174_800_000

let ui: FakeDocumentUi
let windows: { opener: unknown; location: { href: string } }[]
let blocked: boolean
let pauseDownloads: ReturnType<typeof vi.fn<() => void>>

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  ui = fakeDocumentUi()
  windows = []
  blocked = false
  pauseDownloads = vi.fn()
  vi.stubGlobal('window', {
    open: (url: string) => {
      expect(url).toBe('about:blank')
      if (blocked) return null
      const opened = { opener: 'prover', location: { href: '' } }
      windows.push(opened)
      return opened
    },
  })
})

afterEach(() => {
  expect(FakeBroadcastChannel.open.size).toBe(0)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** A renewal whose dropped code is `codeAge` old, `setup` ms after the token session's start. */
function renewal({
  codeAge = 40_000,
  setup = 40_000,
  ready = Promise.resolve() as Promise<unknown>,
} = {}) {
  const controller = new AbortController()
  const began = performance.now()
  const accept = vi.fn(({ query }: { query: string }, _state: string) =>
    query === '?denied' ? null : `code of ${query}`,
  )
  const renewed = renewAuthorization({
    platform: 'X',
    site: 'app.test',
    lifetimeMs: 25_000,
    age: () => codeAge + performance.now() - began,
    setupStarted: began - setup,
    ready,
    pauseDownloads,
    signal: controller.signal,
    view: ui,
    authorizationUrl: (state) => `https://x.test/authorize?state=${state}`,
    accept,
  })
  const outcome = renewed.then((code) => code && code.credential)
  const settled = vi.fn()
  outcome.then(settled, settled)
  return { controller, accept, renewed, outcome, settled }
}

const stateOf = (index: number) =>
  new URL(windows[index].location.href).searchParams.get('state') ?? ''

/** What the renewal page of window `index` hears after it offers a return of `ageMs`. */
function returnTo(index: number, { query = '?code=b', ageMs = 1_000, waitedMs = 0 } = {}) {
  const page = new FakeBroadcastChannel(`libid-renewal-${stateOf(index).slice('v1.renew.'.length)}`)
  const heard: unknown[] = []
  page.onmessage = ({ data }) => heard.push(data)
  page.postMessage({
    type: 'renewed-return',
    oauthReturn: { query, fragment: '' },
    returnedAt: Date.now() - ageMs,
    waitedMs,
  })
  page.close()
  return heard
}

it('counts a code as too old from three seconds before its lifetime ends', () => {
  expect(isTooOld(21_999, 25_000)).toBe(false)
  expect(isTooOld(22_000, 25_000)).toBe(true)
})

it('offers the button only once the first code is surely dead, and opens no window by itself', async () => {
  const { controller, settled } = renewal({ codeAge: 24_000, setup: 24_000 })
  await vi.advanceTimersByTimeAsync(5_999)
  expect(ui.renewal).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect(ui.renewal).toMatchObject({ platform: 'X', site: 'app.test', shown: 'offered' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(windows).toEqual([])
  expect(settled).not.toHaveBeenCalled()
  controller.abort(new Error('ended'))
  await vi.advanceTimersByTimeAsync(0)
})

it('offers the button only once both sessions are ready', async () => {
  const ready = Promise.withResolvers<void>()
  const { outcome } = renewal({ ready: ready.promise })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(ui.renewal).toBeUndefined()
  ready.resolve()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(returnTo(0)).toEqual(['taken'])
  await outcome
})

it('offers no button once the wait has ended', async () => {
  const ready = Promise.withResolvers<void>()
  const { controller, settled } = renewal({ ready: ready.promise })
  await vi.advanceTimersByTimeAsync(1_000)
  controller.abort(new Error('ended'))
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toHaveBeenCalledOnce()
  ready.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.renewal).toBeUndefined()
})

it('pauses the downloads from the press on, and anew for the code it takes', async () => {
  const { outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  expect(pauseDownloads).not.toHaveBeenCalled()
  ui.renewal!.press()
  expect(pauseDownloads).toHaveBeenCalledTimes(1)
  returnTo(0)
  expect(pauseDownloads).toHaveBeenCalledTimes(2)
  await outcome
})

it('hands on the new code with an age of its own, past a clock that was set back', async () => {
  const { renewed } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  returnTo(0, { ageMs: 4_000, waitedMs: 1_000 })
  const code = await renewed
  expect(code!.age()).toBe(4_000)
  vi.advanceTimersByTime(6_000)
  expect(code!.age()).toBe(10_000)
  vi.setSystemTime(START - 60_000)
  expect(code!.age()).toBe(7_000)
})

it('takes the return of the window a press opened, which has no opener', async () => {
  const { accept, outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(windows[0].opener).toBeNull()
  expect(stateOf(0)).toMatch(/^v1\.renew\.[0-9a-f-]{36}$/)
  expect(returnTo(0)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
  expect(accept).toHaveBeenCalledExactlyOnceWith({ query: '?code=b', fragment: '' }, stateOf(0))
  expect(ui.renewal!.shown).toBe('ended')
})

it('takes a code from an earlier window too', async () => {
  const { accept, outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  ui.renewal!.press()
  expect(stateOf(0)).not.toBe(stateOf(1))
  expect(returnTo(0)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
  expect(accept).toHaveBeenCalledExactlyOnceWith({ query: '?code=b', fragment: '' }, stateOf(0))
})

it('goes on past a denial or a broken return in an earlier window', async () => {
  const { accept, outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 3; i++) ui.renewal!.press()
  expect(returnTo(0, { query: '?denied' })).toEqual(['refused'])
  accept.mockImplementationOnce(() => {
    throw new Error('Invalid OAuth return')
  })
  expect(returnTo(1)).toEqual(['refused'])
  expect(returnTo(2)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
})

it('takes one return alone', async () => {
  const { accept, outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  returnTo(0)
  expect(returnTo(0, { query: '?code=second' })).toEqual([])
  expect(accept).toHaveBeenCalledOnce()
  await outcome
})

it('refuses a new code that is itself too old, and the button stays', async () => {
  const { accept, outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(returnTo(0, { ageMs: 22_000 })).toEqual(['stale'])
  expect(accept).not.toHaveBeenCalled()
  ui.renewal!.press()
  expect(returnTo(1)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
})

it('counts the age of a new code past a clock that was set back', async () => {
  const { accept, controller, settled } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(returnTo(0, { ageMs: -5_000, waitedMs: 22_000 })).toEqual(['stale'])
  expect(accept).not.toHaveBeenCalled()
  controller.abort(new Error('ended'))
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toHaveBeenCalledOnce()
})

it('says so when the browser blocks the window, and a later press opens it', async () => {
  const { outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  blocked = true
  ui.renewal!.press()
  expect(ui.renewal!.shown).toBe('blocked')
  blocked = false
  ui.renewal!.press()
  expect(ui.renewal!.shown).toBe('opened')
  returnTo(0)
  await outcome
})

it('reports a denial as null and passes on the refusal of any other return', async () => {
  const denied = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(returnTo(0, { query: '?denied' })).toEqual(['refused'])
  await expect(denied.outcome).resolves.toBeNull()

  const refused = renewal()
  refused.accept.mockImplementation(() => {
    throw new Error('Invalid OAuth return')
  })
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  expect(returnTo(1)).toEqual(['refused'])
  await expect(refused.outcome).rejects.toThrow('Invalid OAuth return')
})

it('ends 200 s after the setup began when no window is open', async () => {
  const { settled } = renewal()
  await vi.advanceTimersByTimeAsync(159_999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(new Error('X did not confirm in time. Please start again.'))
})

it.each([
  ['too late', { ageMs: 22_000 }, 'stale'],
  ['with a denial, a newer window having come back too late', { query: '?denied' }, 'refused'],
])(
  'ends 200 s after the setup began when every window came back: %s',
  async (_name, input, answer) => {
    const { settled } = renewal()
    await vi.advanceTimersByTimeAsync(0)
    ui.renewal!.press()
    ui.renewal!.press()
    returnTo(1, { ageMs: 22_000 })
    expect(returnTo(0, input)).toEqual([answer])
    await vi.advanceTimersByTimeAsync(159_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledWith(
      new Error('X did not confirm in time. Please start again.'),
    )
  },
)

it('ends at once when the last open window comes back too late after 200 s', async () => {
  const { settled } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  await vi.advanceTimersByTimeAsync(170_000)
  expect(settled).not.toHaveBeenCalled()
  expect(returnTo(0, { ageMs: 22_000 })).toEqual(['stale'])
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toHaveBeenCalledWith(new Error('X did not confirm in time. Please start again.'))
})

it('waits past 200 s for an earlier window when the latest comes back too late', async () => {
  const { outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  ui.renewal!.press()
  await vi.advanceTimersByTimeAsync(170_000)
  expect(returnTo(1, { ageMs: 22_000 })).toEqual(['stale'])
  expect(returnTo(0)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
})

it('lets an open window return until 240 s, and offers no other one after 200 s', async () => {
  const { settled } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  await vi.advanceTimersByTimeAsync(160_000)
  expect(ui.renewal!.shown).toBe('closed')
  ui.renewal!.press()
  expect(windows).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(39_999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(new Error('X did not confirm in time. Please start again.'))
})

it('waits on for the newer window when an earlier one returns too late', async () => {
  const { outcome } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  ui.renewal!.press()
  await vi.advanceTimersByTimeAsync(170_000)
  expect(returnTo(0, { ageMs: 22_000 })).toEqual(['stale'])
  expect(returnTo(1)).toEqual(['taken'])
  await expect(outcome).resolves.toBe('code of ?code=b')
})

it('answers a return that comes as the wait ends', async () => {
  const { accept, settled } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  vi.advanceTimersByTime(200_000)
  expect(returnTo(0)).toEqual(['stale'])
  await vi.advanceTimersByTimeAsync(0)
  expect(accept).not.toHaveBeenCalled()
  expect(settled).toHaveBeenCalledWith(new Error('X did not confirm in time. Please start again.'))
})

it('ends with the reason of the signal, and listens to nothing after it', async () => {
  const { controller, outcome, accept } = renewal()
  await vi.advanceTimersByTimeAsync(0)
  ui.renewal!.press()
  const lost = new Error('connection lost')
  controller.abort(lost)
  await expect(outcome).rejects.toBe(lost)
  expect(returnTo(0)).toEqual([])
  expect(accept).not.toHaveBeenCalled()
})
