import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeBroadcastChannel } from '../../testing/channels.js'
import { CEREMONY_ID, type FakeDocumentUi, fakeDocumentUi } from '../../testing/index.js'
import { renewalFragment } from '../navigation.js'
import { startRenewal } from './renewal.js'

const NOW = 1_798_174_800_000
const oauthReturn = { query: `?code=b&state=v1.renew.${CEREMONY_ID}`, fragment: '' }

let ui: FakeDocumentUi
let close: ReturnType<typeof vi.fn>
/** The Prover's end of the channel, and what it heard. */
let prover: FakeBroadcastChannel
let heard: unknown[]

vi.mock('./ui.js', async () => (await import('../../testing/index.js')).documentUi(() => ui))

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  close = vi.fn()
  vi.stubGlobal('window', { close })
  ui = fakeDocumentUi()
  heard = []
  prover = new FakeBroadcastChannel(`libid-renewal-${CEREMONY_ID}`)
  prover.onmessage = ({ data }) => heard.push(data)
})

afterEach(() => {
  prover.close()
  expect(FakeBroadcastChannel.open.size).toBe(0)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const start = (input = oauthReturn, returnedAt = NOW) =>
  startRenewal(String(renewalFragment(input, returnedAt)))

it('offers its return on the channel of its state and closes once it is taken', () => {
  start()
  expect(heard).toEqual([{ type: 'renewed-return', oauthReturn, returnedAt: NOW, waitedMs: 0 }])
  prover.postMessage('taken')
  expect(ui.failures).toEqual(['Confirmed. You can close this window.'])
  expect(close).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(30_000)
  expect(heard).toHaveLength(1)
})

it.each([
  ['refused', 'Not confirmed. You can close this window.', 1],
  ['stale', 'This confirmation ran out. Go back to the other tab.', 0],
])('says why a return counts no more: %s', (answer, text, closes) => {
  start()
  prover.postMessage(answer)
  expect(ui.failures).toEqual([text])
  expect(close).toHaveBeenCalledTimes(closes)
})

it('offers its return to a tab that sleeps until no code lives any more, then drops it', () => {
  start(oauthReturn, NOW - 40_000)
  vi.advanceTimersByTime(19_999)
  expect(heard).toHaveLength(20)
  expect(ui.label).toBe('Go back to the other tab to finish.')
  expect(ui.failures).toEqual([])
  vi.advanceTimersByTime(1)
  expect(heard).toHaveLength(20)
  expect(ui.failures).toEqual(['This confirmation ran out. Go back to the other tab.'])
})

it('drops a return after a minute of its own, though the clock was set back meanwhile', () => {
  start()
  vi.setSystemTime(NOW - 90_000)
  vi.advanceTimersByTime(60_000)
  expect(ui.failures).toEqual(['This confirmation ran out. Go back to the other tab.'])
})

it.each([
  ['a ceremony state', { query: `?code=b&state=v1.${CEREMONY_ID}`, fragment: '' }],
  ['no state', { query: '?code=b', fragment: '' }],
])('offers nothing for a return with %s', (_name, input) => {
  start(input)
  vi.advanceTimersByTime(5_000)
  expect(heard).toEqual([])
  expect(ui.failures).toEqual(['Unable to continue.'])
})
