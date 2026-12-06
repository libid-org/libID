import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { messages } from '../uiMessages.js'
import { openDialog } from './dialog.js'

/** Just enough DOM for the dialog: elements, a shadow root, listeners and focus. */
class FakeElement {
  className = ''
  id = ''
  type = ''
  href = ''
  value = ''
  readOnly = false
  textContent = ''
  open = false
  hidden = false
  tabIndex = 0
  selected = false
  removed = false
  readonly attributes: Record<string, string> = {}
  readonly listeners: Record<string, ((event: unknown) => void)[]> = {}
  children: FakeElement[] = []
  shadow?: { adoptedStyleSheets: unknown[]; children: FakeElement[]; append(n: FakeElement): void }
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string) {
    this.attributes[name] = value
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener]
  }
  dispatch(type: string, event: object = {}) {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes)
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children = nodes
  }
  remove() {
    this.removed = true
  }
  attachShadow() {
    this.shadow = {
      adoptedStyleSheets: [],
      children: [],
      append(node) {
        this.children.push(node)
      },
    }
    return this.shadow
  }
  showModal() {
    this.open = true
  }
  close() {
    this.open = false
  }
  select() {
    this.selected = true
  }
  focus() {
    focus(this)
  }
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()])
  }
}
class FakeAnchor extends FakeElement {}

let focused: FakeElement | null
const focus = (element: FakeElement) => {
  focused = element
}
let body: FakeElement

beforeEach(() => {
  focused = null
  body = new FakeElement('body')
  vi.stubGlobal('HTMLAnchorElement', FakeAnchor)
  vi.stubGlobal(
    'CSSStyleSheet',
    class {
      css = ''
      replaceSync(css: string) {
        this.css = css
      }
    },
  )
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      body,
      documentElement: Object.assign(new FakeElement('html'), { lang: 'ar' }),
      createElement: (tag: string) => (tag === 'a' ? new FakeAnchor(tag) : new FakeElement(tag)),
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const dialogOf = () => {
  const host = body.children.at(-1)!
  return { host, dialog: host.shadow!.children[0] }
}
const find = (root: FakeElement, tag: string) => root.descendants().filter((el) => el.tag === tag)

describe('Handoff dialog', () => {
  it('renders content into a modal in its own shadow root, emphasizing the leading action', () => {
    const run = vi.fn()
    const handle = openDialog(() => {})
    const { host, dialog } = dialogOf()
    expect([host.tag, dialog.tag, dialog.open]).toEqual(['libid-dialog', 'dialog', true])
    const { lang, dir, 'aria-labelledby': labelledBy } = dialog.attributes
    expect([labelledBy, lang, dir]).toEqual(['title', 'en', 'ltr'])
    const [sheet] = host.shadow!.adoptedStyleSheets as { css: string }[]
    expect(sheet.css).toContain('--background:#1c1714')
    handle.show({
      title: 'Title',
      text: 'Text',
      quote: 'Quote',
      status: 'Status',
      busy: true,
      actions: [
        { label: 'Start', anchor: true, run },
        { label: 'Close', run, secondary: true },
      ],
    })
    const [body, status, progress, actions] = dialog.children
    const [logo, title, text, quote] = body.children
    expect(logo.textContent).toBe(messages.brand)
    expect([title.tag, title.id, title.textContent]).toEqual(['h2', 'title', 'Title'])
    expect([text.textContent, quote.tag, quote.textContent]).toEqual([
      'Text',
      'blockquote',
      'Quote',
    ])
    expect([quote.attributes.lang, quote.attributes.dir]).toEqual(['ar', 'auto'])
    expect([status.attributes.role, status.textContent]).toEqual(['status', 'Status'])
    expect([progress.tag, progress.hidden, progress.attributes['aria-hidden']]).toEqual([
      'progress',
      false,
      'true',
    ])
    const [start, close] = actions.children
    expect(start).toBeInstanceOf(FakeAnchor)
    expect([
      start.href,
      start.attributes.role,
      start.attributes.tabindex,
      start.className,
      close.type,
      close.className,
    ]).toEqual(['#', 'button', '0', 'primary', 'button', ''])
    // Focus lands on the view's heading, out of Tab's order, which carries what the view asks.
    expect([
      focused,
      title.tabIndex,
      text.id,
      quote.id,
      title.attributes['aria-describedby'],
    ]).toEqual([title, -1, 'text', 'quote', 'text quote'])
    // Once its view has settled, a click acts.
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1_000)
    const click = { type: 'click', timeStamp: performance.now() }
    start.dispatch('click', click)
    expect(run).toHaveBeenCalledWith(click)
    // Announced as a button, the anchor answers Space as one does, and no other key: it scrolls
    // nothing while held, acts once as it comes up, and not for a press made too soon, however
    // late its handler runs.
    const key = (type: string, key = ' ', timeStamp = performance.now()) => {
      const event = { type, key, repeat: type === 'keydown', timeStamp, preventDefault: vi.fn() }
      start.dispatch(type, event)
      return event
    }
    key('keydown', 'a')
    key('keyup', 'a')
    expect([key('keydown'), key('keydown')].map((e) => e.preventDefault.mock.calls.length)).toEqual(
      [1, 1],
    )
    expect(run).toHaveBeenCalledTimes(1)
    key('keyup', ' ', 0)
    const up = key('keyup')
    // The keyup itself, which is the person's own, as a scripted click would not be; Firefox
    // opens a popup on it.
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenLastCalledWith(up)
    // A second dialog shares the stylesheet.
    openDialog(() => {})
    expect(dialogOf().host.shadow!.adoptedStyleSheets[0]).toBe(sheet)
  })

  it('leads with Copy when no action is emphasized, focusing the heading', () => {
    const handle = openDialog(() => {})
    const { dialog } = dialogOf()
    handle.show({
      title: 'T',
      link: 'https://app.test/#x',
      actions: [{ label: 'Cancel', run() {}, secondary: true }],
    })
    const [input] = find(dialog, 'input')
    const copy = find(dialog, 'button').find((b) => b.textContent === messages.handoff.copy)!
    expect([input.value, input.readOnly, input.attributes['aria-label']]).toEqual([
      'https://app.test/#x',
      true,
      messages.handoff.linkLabel,
    ])
    expect(copy.className).toBe('copy primary')
    expect(focused?.tag).toBe('h2')
    input.dispatch('focus')
    expect(input.selected).toBe(true)
    const mouseup = { preventDefault: vi.fn() }
    input.dispatch('mouseup', mouseup)
    expect(mouseup.preventDefault).toHaveBeenCalled()
    // The status region stays in place across views; only its text changes.
    const [body, status, progress] = dialog.children
    handle.show({ title: 'T', status: 'Waiting', actions: [] })
    expect(dialog.children[1]).toBe(status)
    expect(body.children.map((el) => el.tag)).toEqual(['div', 'h2'])
    expect([status.textContent, progress.hidden]).toEqual(['Waiting', true])
    expect(focused).toBe(body.children[1])
  })

  it("moves focus to each view's heading, described by its text, never to a control", () => {
    const handle = openDialog(() => {})
    const { dialog } = dialogOf()
    handle.show({
      title: 'T',
      text: 'Continue only if you started this',
      quote: 'Link wallet',
      actions: [
        { label: 'Continue', run: vi.fn() },
        { label: 'Close', secondary: true, run: vi.fn() },
      ],
    })
    const [, heading] = dialog.children[0].children
    expect([focused, heading.attributes['aria-describedby']]).toEqual([heading, 'text quote'])
    // The next view's heading is a new element: focus moves, so a screen reader reads it out.
    handle.show({ title: 'U', actions: [] })
    expect([focused?.textContent, focused === heading]).toEqual(['U', false])
  })

  it('leaves every action deaf a moment after its view appears', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const run = vi.fn()
    const leave = vi.fn()
    const handle = openDialog(() => {})
    const { dialog } = dialogOf()
    handle.show({
      title: 'T',
      actions: [
        { label: 'Continue', run },
        { label: 'Not you', run: leave, secondary: true },
      ],
    })
    const [confirm, other] = dialog.children[3].children
    const tap = (node = confirm, timeStamp = performance.now()) =>
      node.dispatch('click', { type: 'click', timeStamp, preventDefault: vi.fn() })
    // A click meant for the view before, as a double click's second: no action takes it, even
    // when a busy page gets to it later.
    tap()
    tap(other)
    clock.mockReturnValue(1_500)
    tap(confirm, 1_100)
    tap(other, 1_100)
    tap()
    tap(other)
    expect([run.mock.calls.length, leave.mock.calls.length]).toEqual([1, 1])
  })

  it('copies the link, or selects it where the clipboard is missing or refused', async () => {
    // Each in a fresh dialog, so nothing selected or focused carries over.
    const show = () => {
      openDialog(() => {}).show({ title: 'T', link: 'L', actions: [] })
      const { dialog } = dialogOf()
      const [input] = find(dialog, 'input')
      const copy = find(dialog, 'button')[0]
      // The link field's own status, in the body, apart from the dialog's.
      const note = find(dialog.children[0], 'p').at(-1)!
      expect([note.attributes.role, note.textContent]).toEqual(['status', ''])
      copy.dispatch('click')
      return { input, copy, note }
    }
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const copied = show()
    await vi.waitFor(() => expect(copied.note.textContent).toBe(messages.handoff.copied))
    expect(writeText).toHaveBeenCalledWith('L')
    writeText.mockRejectedValueOnce(new Error('denied'))
    const refused = show()
    await vi.waitFor(() => expect(refused.input.selected).toBe(true))
    expect([focused, refused.note.textContent]).toEqual([refused.input, messages.handoff.selected])
    for (const navigator of [{}, { clipboard: {} }]) {
      vi.stubGlobal('navigator', navigator)
      const { input, note } = show()
      expect([input.selected, focused, note.textContent]).toEqual([
        true,
        input,
        messages.handoff.selected,
      ])
    }
  })

  it('updates only the status when the view stays, keeping focus and nodes', () => {
    const handle = openDialog(() => {})
    const { dialog } = dialogOf()
    const actions = [{ label: 'Cancel', run() {}, secondary: true }]
    handle.show({ title: 'T', quote: 'Q', status: 'One', busy: true, actions })
    const [body, status, , row] = dialog.children
    const [nodes, controls] = [body.children, row.children]
    focused = null
    handle.show({ title: 'T', quote: 'Q', status: 'Two', busy: true, actions })
    expect([body.children, row.children, status.textContent, focused]).toEqual([
      nodes,
      controls,
      'Two',
      null,
    ])
    const idle = { title: 'T', quote: 'Q', status: 'Two', actions: [{ ...actions[0] }] }
    handle.show(idle)
    expect(row.children).not.toBe(controls)
    // An idle view that repeats, as after a failed try, draws again and takes focus back.
    const drawn = row.children
    focused = null
    handle.show({ ...idle })
    expect([row.children === drawn, focused]).toEqual([false, body.children[1]])
  })

  it('reports Escape and closes that skip cancel, and removes itself on close', () => {
    const dismissed = vi.fn()
    const handle = openDialog(dismissed)
    const { host, dialog } = dialogOf()
    const cancel = { preventDefault: vi.fn() }
    dialog.dispatch('cancel', cancel)
    expect(cancel.preventDefault).toHaveBeenCalledOnce()
    expect(dismissed).toHaveBeenCalledOnce()
    expect(dialog.open).toBe(true)
    // Without a recent activation the browser closes it anyway.
    dialog.dispatch('close')
    expect(dismissed).toHaveBeenCalledTimes(2)
    handle.close()
    dialog.dispatch('close')
    expect(dismissed).toHaveBeenCalledTimes(2)
    expect([dialog.open, host.removed]).toEqual([false, true])
  })

  it('attaches to the root element before the body exists', () => {
    const root = new FakeElement('html')
    vi.stubGlobal('document', { ...document, body: null, documentElement: root })
    openDialog(() => {})
    expect(root.children[0].tag).toBe('libid-dialog')
  })
})
