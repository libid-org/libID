import { afterEach, expect, it, vi } from 'vitest'
import { EventFeed } from '../../events.js'
import { messages } from '../uiMessages.js'
import { jitOff } from './jit.js'
import { adoptShell, eventView, failView } from './ui.js'

vi.mock('./jit.js', () => ({ jitOff: vi.fn(async () => false) }))

interface FakeElement {
  tag: string
  className: string
  textContent: string
  max: number
  value: number
  removed: boolean
  attributes: Record<string, string>
  children: FakeElement[]
  parent?: FakeElement
  listeners: Record<string, () => void>
  setAttribute(name: string, value: string): void
  addEventListener(type: string, listener: () => void): void
  append(...nodes: FakeElement[]): void
  after(...nodes: FakeElement[]): void
  prepend(...nodes: FakeElement[]): void
  replaceWith(node: FakeElement): void
  replaceChildren(...nodes: FakeElement[]): void
  remove(): void
  querySelector(selector: string): FakeElement | null
}

function element(
  tag: string,
  attributes: Record<string, string> = {},
  textContent = '',
): FakeElement {
  const el: FakeElement = {
    tag,
    className: '',
    textContent,
    max: 1,
    value: 0,
    removed: false,
    attributes: { ...attributes },
    children: [],
    listeners: {},
    setAttribute(name, value) {
      el.attributes[name] = value
    },
    addEventListener(type, listener) {
      el.listeners[type] = listener
    },
    append(...nodes) {
      for (const node of nodes) node.parent = el
      el.children.push(...nodes)
    },
    after(...nodes) {
      const siblings = el.parent!.children
      for (const node of nodes) node.parent = el.parent
      siblings.splice(siblings.indexOf(el) + 1, 0, ...nodes)
    },
    prepend(...nodes) {
      for (const node of nodes) node.parent = el
      el.children.unshift(...nodes)
    },
    replaceWith(node) {
      el.after(node)
      el.parent!.children = el.parent!.children.filter((child) => child !== el)
    },
    replaceChildren(...nodes) {
      for (const node of nodes) node.parent = el
      el.children = [...nodes]
    },
    remove() {
      el.removed = true
    },
    querySelector(selector) {
      if (selector === 'p[role="status"]')
        return el.children.find((c) => c.tag === 'p' && c.attributes.role === 'status') ?? null
      if (selector === 'progress') return el.children.find((c) => c.tag === 'progress') ?? null
      return null
    },
  }
  return el
}

function stubDocument(root: FakeElement | null, hidden = false) {
  const createElement = vi.fn((tag: string) => element(tag))
  vi.stubGlobal('document', {
    hidden,
    getElementById: (id: string) => (id === 'libid-root' ? root : null),
    createElement,
  })
  return { createElement }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('adopts a pre-rendered shell in place without tearing down DOM or restarting progress', () => {
  const root = element('main')
  const logo = element('a', { 'aria-label': messages.brandLink }, messages.brand)
  const label = element('p', { role: 'status' }, messages.proofPreparation)
  const bar = element('progress', { 'aria-label': messages.progress })
  root.append(logo, label, bar)
  const replace = vi.spyOn(root, 'replaceChildren')
  const { createElement } = stubDocument(root)
  const close = vi.fn()
  vi.stubGlobal('window', { close })

  const shell = adoptShell()
  expect(replace).not.toHaveBeenCalled()
  expect(createElement).not.toHaveBeenCalled()
  expect(shell.label).toBe(label)
  expect(shell.bar).toBe(bar)
  // Preserves the pre-rendered label text until updated.
  expect(label.textContent).toBe(messages.proofPreparation)

  expect(close).not.toHaveBeenCalled()
  shell.fail('Failed')
  expect(bar.removed).toBe(true)
  expect(label.textContent).toBe('Failed')
  expect(close).not.toHaveBeenCalled()
})

it('drives stage updates, progress, the JIT hint, and terminal cleanup in eventView', async () => {
  vi.useFakeTimers()
  vi.mocked(jitOff).mockClear().mockResolvedValueOnce(true)
  const root = element('main')
  const label = element('p', { role: 'status' }, messages.proofPreparation)
  const bar = element('progress', { 'aria-label': messages.progress })
  root.append(element('div'), label, bar)
  stubDocument(root, true)

  const feed = new EventFeed()
  const ui = eventView(feed)
  expect(ui).toBeDefined()
  ui.trackProof({ 'zk-proof-generation': 1 })
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  await Promise.resolve()
  const hint = root.children.find((c) => c.className === 'libid-hint')
  expect(hint?.textContent).toBe(messages.slowProving)
  // The first proving stage probes once; later stages neither probe nor append again.
  feed.emit({ event: 'zk-proof-generation', phase: 'started', timestamp: 1, status: 'active' })
  expect(jitOff).toHaveBeenCalledTimes(1)
  expect(root.children.filter((c) => c.className === 'libid-hint')).toHaveLength(1)
  await ui.finishProof()
  expect(bar.value).toBe(1)
  ui.delivered()
  expect(label.textContent).toBe('Proof delivered. Go back to the previous tab.')
  feed.emit({ status: 'denied', timestamp: 2 })
  expect(bar.removed).toBe(true)
  expect(hint?.removed).toBe(true)
  ui.stop()
  expect(vi.getTimerCount()).toBe(0)
})

/** A run's feed that has ended as `status`. */
const endedRun = (status: 'denied' | 'failed' | 'closed') => () => {
  const feed = new EventFeed()
  eventView(feed)
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  feed.emit(
    status === 'denied'
      ? { status, timestamp: 2 }
      : { status, event: 'prover', message: 'Popup connection ended', timestamp: 2 },
  )
}

it.each([
  ['a shell that fails', () => adoptShell().fail('Unable to continue.')],
  ['a failure before any shell is adopted', () => failView('Invalid OAuth state')],
  ['a denied run', endedRun('denied')],
  ['a failed run', endedRun('failed')],
  ['a closed run', endedRun('closed')],
])(
  'leaves automatic closure to the document and offers a manual close after %s [TEST-CCDP-08A] [LIBID-BROWSER-033]',
  (_name, fail) => {
    const root = element('main')
    root.append(element('p', { role: 'status' }), element('progress'))
    stubDocument(root)
    const close = vi.fn()
    vi.stubGlobal('window', { close })
    fail()
    const buttons = root.children.filter((c) => c.tag === 'button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toMatchObject({
      className: 'libid-close',
      textContent: 'Close this tab and go back',
      attributes: { type: 'button' },
    })
    expect(close).not.toHaveBeenCalled()
    // A browser that refuses keeps the failure text, and the button tries again.
    const status = root.children.find((c) => c.attributes.role === 'status')!
    const failure = status.textContent
    expect(failure).toMatch(/\S/)
    buttons[0]!.listeners.click!()
    expect(close).toHaveBeenCalledOnce()
    // Refused once more, it gives way to words.
    expect(buttons[0]!.removed).toBe(true)
    expect(status.textContent).toBe(
      `${failure} Your browser keeps this tab open. Close it yourself.`,
    )
  },
)

it('puts the renewal button in the place of the bar, and the bar back when it ends', () => {
  const root = element('main')
  const label = element('p', { role: 'status' }, messages.notarization)
  const bar = element('progress')
  root.append(label, bar)
  stubDocument(root)
  const feed = new EventFeed()
  const view = eventView(feed)
  const press = vi.fn()
  const offer = view.offerRenewal('X', 'app.test', press)
  const needed =
    'Your connection took longer than X allows. Everything is ready: X only has to confirm once more, for app.test.'
  expect(label.textContent).toBe(needed)
  const [, button] = root.children
  expect(button).toMatchObject({ tag: 'button', textContent: 'Continue with X' })
  expect(root.children).not.toContain(bar)
  button.listeners.click()
  expect(press).toHaveBeenCalledOnce()
  offer.blocked()
  expect(label.textContent).toBe("Your browser blocked X's window. Allow it, then press again.")
  offer.opened()
  expect(label.textContent).toBe(needed)
  offer.close()
  expect(button.removed).toBe(true)
  expect(label.textContent).toBe(
    'Confirm in the X window that is open. If you closed it, please start again.',
  )
  offer.end()
  expect(button.removed).toBe(true)
  expect(root.children[1]).toBe(bar)
  expect(label.textContent).toBe(messages.notarization)
  // Ended by a failure, the page keeps the failure's text and shows no bar again.
  const last = view.offerRenewal('X', 'app.test', press)
  feed.emit({ status: 'failed', event: 'token-fetch', message: 'Lost.', timestamp: 1 })
  last.end()
  expect(label.textContent).toBe('Lost. Return to your application.')
  expect(root.children).not.toContain(bar)
})

it('offers no close while a run proves or once it has delivered [TEST-CCDP-08A] [LIBID-BROWSER-033]', async () => {
  const root = element('main')
  root.append(element('p', { role: 'status' }), element('progress'))
  stubDocument(root, true)
  const close = vi.fn()
  vi.stubGlobal('window', { close })
  const feed = new EventFeed()
  const ui = eventView(feed)
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  await ui.finishProof()
  ui.delivered()
  feed.emit({ event: 'prover', phase: 'finished', timestamp: 2, status: 'completed' })
  ui.stop()
  expect(root.children.filter((c) => c.tag === 'button')).toEqual([])
  expect(close).not.toHaveBeenCalled()
})

it('shows no hint while proving with a JIT, or once the run has ended', async () => {
  const root = element('main')
  root.append(element('p', { role: 'status' }), element('progress'))
  stubDocument(root)
  const hinted = () => root.children.some((c) => c.className === 'libid-hint')
  let feed = new EventFeed()
  eventView(feed)
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  await Promise.resolve()
  expect(hinted()).toBe(false)

  // A jitless verdict that arrives after the run ended adds nothing.
  const verdict = Promise.withResolvers<boolean>()
  vi.mocked(jitOff).mockReturnValueOnce(verdict.promise)
  feed = new EventFeed()
  eventView(feed)
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  feed.emit({ status: 'denied', timestamp: 2 })
  verdict.resolve(true)
  await verdict.promise
  await Promise.resolve()
  expect(hinted()).toBe(false)
})

it('rotates phrases above the keep-open note under the progress bar while proving and clears them when it ends', () => {
  const quips = messages.provingQuips
  const root = element('main')
  const label = element('p', { role: 'status' })
  const bar = element('progress')
  root.append(label, bar)
  stubDocument(root)
  const foot = () => root.children.find((c) => c.className === 'libid-foot')
  const quip = () => foot()?.children[0]

  let feed = new EventFeed()
  eventView(feed)
  feed.emit({ event: 'prefetch-dispatch', phase: 'started', timestamp: 1, status: 'active' })
  expect(foot()).toBeUndefined()
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  // Right below the bar: the phrase, hidden from assistive technology, which follows the label
  // instead, then the note to keep the page open.
  expect(root.children.indexOf(foot()!)).toBe(root.children.indexOf(bar) + 1)
  expect(foot()?.children.map((c) => c.className)).toEqual(['libid-quip', 'libid-stay'])
  expect(quip()?.attributes['aria-hidden']).toBe('true')
  expect(foot()?.children[1]?.textContent).toBe(messages.keepOpen)
  expect(quip()?.textContent).toBe(quips[0])
  // Each fade cycle of its CSS animation hands over to the next phrase, and they wrap.
  const cycle = () => quip()!.listeners.animationiteration!()
  cycle()
  expect(quip()?.textContent).toBe(quips[1])
  for (let i = 1; i < quips.length; i++) cycle()
  expect(quip()?.textContent).toBe(quips[0])
  // Later stages neither restart nor duplicate it.
  feed.emit({ event: 'zk-proof-generation', phase: 'started', timestamp: 2, status: 'active' })
  expect(root.children.filter((c) => c.className === 'libid-foot')).toHaveLength(1)
  feed.emit({ event: 'prover', phase: 'finished', timestamp: 3, status: 'completed' })
  expect(foot()?.removed).toBe(true)

  feed = new EventFeed()
  const ui = eventView(feed)
  feed.emit({ event: 'prover', phase: 'started', timestamp: 1, status: 'active' })
  ui.stop()
  expect(root.children.filter((c) => c.className === 'libid-foot').every((c) => c.removed)).toBe(
    true,
  )
})
