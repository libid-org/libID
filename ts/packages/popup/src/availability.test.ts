import { expect, it } from 'vitest'
import { PopupAvailability } from './availability.js'

const launch = {
  createdAt: 100,
  keepsOpener: true,
  activatedAnchor: false,
  hidden: false,
  fallbackPending: false,
}
const popup = { opened: true, direct: true, aside: false, unseen: true }
const page = { visible: true, connected: false }

it.each([
  [2099, 'popup-unsupported'],
  [2100, 'popup-unavailable'],
] as const)(
  'classifies a loss starting at %i even after a long fallback [POPUP-WINDOW-006]',
  (at, code) => {
    const state = new PopupAvailability({ ...launch, fallbackPending: true })
    expect(state.unusable(at)).toBeUndefined()
    expect(state.unusable(60_000)).toBeUndefined()
    state.fallbackSettled()
    expect(state.unusable(60_000)).toBe(60_000 - at)
    expect(state.lossCode(60_000, false)).toBe(code)
  },
)

it('extends recovery for a late handshake without restarting the loss clock [POPUP-CONNECTION-006]', () => {
  const state = new PopupAvailability(launch)
  state.navigatedFromBlank(200)
  expect(state.unusable(300)).toBeUndefined()
  state.handshake(3100)
  expect(state.unusable(6099)).toBeUndefined()
  expect(state.unusable(6100)).toBe(5800)
  expect(state.lossCode(6100, false)).toBe('popup-unavailable')
})

it('starts handshake grace at the first loss if the answer came earlier', () => {
  const state = new PopupAvailability(launch)
  state.handshake(200)
  expect(state.unusable(4000)).toBeUndefined()
  expect(state.usable(4200)).toBe(200)
  expect(state.usable(4300)).toBeUndefined()
  expect(state.unusable(5000)).toBeUndefined()
  expect(state.unusable(8000)).toBe(3000)
})

it('keeps the commit probe after a handshake only while a navigation timing is pending', () => {
  const state = new PopupAvailability(launch)
  state.navigatedFromBlank(200)
  state.handshake(250)
  state.handshake(undefined)
  expect(state.needsCommitProbe).toBe(true)
  state.committed()
  expect(state.takeNavigationStart()).toBe(200)
  expect(state.takeNavigationStart()).toBeUndefined()
  expect(state.needsCommitProbe).toBe(false)
})

it('forgets the loss a carrier survived before monitoring the next document', () => {
  const state = new PopupAvailability({ ...launch, fallbackPending: true })
  expect(state.unusable(200)).toBeUndefined()
  state.fallbackSettled()
  state.carrierSelected()
  expect(state.needsCommitProbe).toBe(false)
  expect(state.usable(300)).toBeUndefined()
  expect(state.unusable(400)).toBe(0)
  expect(state.lossCode(400, false)).toBe('popup-unavailable')
})

it.each([true, false])('rechecks a return when fallback fails with direct access %s', (direct) => {
  const state = new PopupAvailability({ ...launch, fallbackPending: true })
  state.navigatedFromBlank(200)
  state.hide()
  expect(state.unsupported('return', popup, page)).toBe(false)
  state.fallbackSettled()
  expect(state.unsupported('fallback', { ...popup, direct }, page)).toBe(direct)
})

it('counts an anchor deadline from activation and rechecks it when recovery ends', () => {
  const state = new PopupAvailability({
    ...launch,
    activatedAnchor: true,
    keepsOpener: false,
    fallbackPending: true,
  })
  const anchor = { ...popup, opened: false, direct: false, unseen: false }
  expect(state.launchDelay(false, 2000)).toBe(100)
  expect(state.unsupported('deadline', anchor, page)).toBe(false)
  state.fallbackSettled()
  expect(state.unsupported('fallback', anchor, page)).toBe(true)
})

it('skips the blank-window probe for background tabs and after focus loss', () => {
  const state = new PopupAvailability(launch)
  const status = {
    ...popup,
    aside: true,
    get unseen(): boolean {
      throw new Error('unexpected window probe')
    },
  }
  expect(state.unsupported('deadline', status, page)).toBe(false)
  status.aside = false
  state.blur()
  expect(state.unsupported('deadline', status, page)).toBe(false)
})
