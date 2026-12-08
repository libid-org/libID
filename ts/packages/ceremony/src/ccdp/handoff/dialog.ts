// libID's own dialog in the application's document (ceremony-handoff.md), the handoff's default
// renderer: a shadow root with a constructed stylesheet, so application styles neither reach it
// nor depend on it, and an explicit background, since some in-app browsers paint white behind
// pages in dark mode.

import type { PlatformId } from '../../platforms/index.js'
import { CeremonyStage, messages } from '../uiMessages.js'
import type { HandoffSurface, HandoffView, UnusableReason } from './handoff.js'

export interface Action {
  label: string
  /** An anchor, for the action that opens the ceremony popup from its activation. */
  anchor?: boolean
  /** Dismissive: never the emphasized action. */
  secondary?: boolean
  run(event: Event): void
}

export interface Content {
  title: string
  text?: string
  /** The operation, as the application describes it. */
  quote?: string
  /** A link to copy, with its own Copy button. */
  link?: string
  status?: string
  busy?: boolean
  actions: Action[]
}

export interface Dialog {
  show(content: Content): void
  close(): void
}

/** brand/palette.json; a test keeps them equal. */
export const palette = {
  logo: '#b57614',
  dark: {
    background: '#1c1714',
    surface: '#231e1b',
    text: '#e8ddc2',
    muted: '#948b7f',
    border: '#443b36',
    accent: '#83a598',
  },
  light: {
    background: '#fbf1c7',
    surface: '#f2e5bc',
    text: '#3c3836',
    muted: '#665c54',
    border: '#bdae93',
    accent: '#076678',
  },
}

const variables = (colors: Record<string, string>) =>
  Object.entries({ ...colors, logo: palette.logo })
    .map(([name, value]) => `--${name}:${value};`)
    .join('')

const css = `
:host { all: initial; }
dialog {
  color-scheme: dark; ${variables(palette.dark)}
  box-sizing: border-box; width: min(26em, calc(100vw - 2em)); padding: 1.5em;
  border: 1px solid var(--border); border-radius: 1em;
  background: var(--background); color: var(--text);
  font: 400 1em / 1.6 Georgia, serif; text-align: center; overflow-wrap: anywhere;
}
@media (prefers-color-scheme: light) {
  dialog { color-scheme: light; ${variables(palette.light)} }
}
dialog::backdrop { background: rgb(0 0 0 / 0.6); }
.logo { color: var(--logo); font-size: 1.5em; }
h2 { margin: 0.4em 0 0.8em; font-size: 1.25em; font-weight: 400; }
p { margin: 0.75em 0; }
blockquote { margin: 1em 0; padding: 0.75em 1em; border-radius: 0.5em; background: var(--surface); }
.status { color: var(--muted); }
[hidden] { display: none; }
input {
  box-sizing: border-box; width: 100%; padding: 0.5em; border: 1px solid var(--muted);
  border-radius: 0.5em; background: var(--surface); color: var(--text);
  font: 0.875em ui-monospace, monospace;
}
.actions { display: flex; flex-direction: column; gap: 0.5em; margin-top: 1.25em; }
a, button {
  display: block; padding: 0.75em 1em; border: 1px solid var(--muted); border-radius: 0.5em;
  background: transparent; color: var(--text); font: inherit; text-decoration: none; cursor: pointer;
}
.primary { border-color: var(--accent); background: var(--accent); color: var(--background); }
.copy { margin-top: 0.5em; width: 100%; }
:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
h2:focus-visible { outline: none; }
progress {
  display: block; width: 100%; height: 0.5em; margin-top: 1em; border: 0; border-radius: 1em;
  appearance: none; background: linear-gradient(var(--accent), var(--accent)) no-repeat var(--border);
  background-size: 30% 100%; animation: sweep 1.5s ease-in-out infinite;
}
progress::-webkit-progress-bar { background: transparent; }
progress::-moz-progress-bar { background: transparent; }
@keyframes sweep { from { background-position: -50% 0; } to { background-position: 150% 0; } }
@media (prefers-reduced-motion: reduce) { progress { animation: none; background-position: 50% 0; } }
`

let sheet: CSSStyleSheet | undefined
/** How long a new view's actions ignore taps. */
const SETTLE_MS = 500

/** Open a modal dialog; `onDismiss` runs when the person presses Escape. */
export function openDialog(onDismiss: () => void): Dialog {
  const host = document.createElement('libid-dialog')
  const root = host.attachShadow({ mode: 'open' })
  if (!sheet) {
    sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
  }
  root.adoptedStyleSheets = [sheet]
  const dialog = document.createElement('dialog')
  dialog.setAttribute('aria-labelledby', 'title')
  // Its text is English whatever the page's language and direction, which a shadow tree inherits.
  dialog.setAttribute('lang', 'en')
  dialog.setAttribute('dir', 'ltr')
  // A view without controls still takes focus, so its text is read.
  dialog.tabIndex = -1
  let closing = false
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    onDismiss()
  })
  // Without a recent activation, a close request closes the dialog whatever its cancel does.
  dialog.addEventListener('close', () => closing || onDismiss())
  // The status stays in place, so assistive technology announces its changes.
  const body = element('div')
  const status = element('p', '', 'status')
  status.setAttribute('role', 'status')
  const progress = element('progress')
  progress.setAttribute('aria-hidden', 'true')
  const actions = element('div', undefined, 'actions')
  dialog.append(body, status, progress, actions)
  root.append(dialog)
  // A client created from the head may resolve before the body exists.
  ;(document.body ?? document.documentElement).append(host)
  dialog.showModal()
  // A click meant for one view can land on whatever takes its place, so a new view's actions wait.
  // ponytail: fixed delay, about a double click's interval.
  let settled = 0
  // By when the click happened, not when a busy page gets to it.
  const ready = (at: number) => at >= settled
  let current: Content | undefined
  return {
    show(content) {
      const same = current !== undefined && sameView(current, content)
      current = content
      status.textContent = content.status ?? ''
      progress.hidden = !content.busy
      // A busy view whose status alone changes keeps its nodes, reading position and focus; an idle
      // one that repeats, as after a failed try, draws again.
      if (same && content.busy) return
      const primary = content.actions.find((action) => !action.secondary)
      const { nodes, heading } = render(content, !primary)
      body.replaceChildren(...nodes)
      settled = performance.now() + SETTLE_MS
      actions.replaceChildren(...content.actions.map((action) => control(action, primary, ready)))
      // Focus lands on the view's own heading, never a control: a held or stray key commits nothing,
      // Tab reaches the controls in order, and as focus moves to a new element a screen reader reads
      // out the view and what it asks.
      const described = [content.text && 'text', content.quote && 'quote'].filter(Boolean)
      heading.setAttribute('aria-describedby', described.join(' '))
      heading.focus()
    },
    close() {
      closing = true
      dialog.close()
      host.remove()
    },
  }
}

const sameView = (a: Content, b: Content) =>
  a.title === b.title &&
  a.text === b.text &&
  a.quote === b.quote &&
  a.link === b.link &&
  a.actions.length === b.actions.length &&
  a.actions.every((action, index) => action === b.actions[index])

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

/** Everything above the status; without an action to emphasize, copying the link leads. */
function render(content: Content, copyLeads: boolean) {
  const heading = identified(element('h2', content.title), 'title')
  // Focusable, yet no stop for Tab.
  heading.tabIndex = -1
  const nodes: Node[] = [element('div', messages.brand, 'logo'), heading]
  if (content.text) nodes.push(identified(element('p', content.text), 'text'))
  if (content.quote) {
    // The application's words: its page's language, their own direction.
    const quote = identified(element('blockquote', content.quote), 'quote')
    quote.setAttribute('lang', document.documentElement.lang)
    quote.setAttribute('dir', 'auto')
    nodes.push(quote)
  }
  if (content.link) nodes.push(...linkField(content.link, copyLeads))
  return { nodes, heading }
}

const identified = (node: HTMLElement, id: string) => {
  node.id = id
  return node
}

function control(
  action: Action,
  primary: Action | undefined,
  ready: (at: number) => boolean,
): HTMLElement {
  const node = action.anchor ? element('a', action.label) : element('button', action.label)
  if (node instanceof HTMLAnchorElement) {
    // Styled and announced as a button, so Space activates it too; Safari's Tab skips a link
    // without a tabindex.
    node.href = '#'
    node.setAttribute('role', 'button')
    node.setAttribute('tabindex', '0')
    // As a button: Space scrolls nothing and activates as it comes up, once per press, judged by
    // when it did; Firefox opens a popup on that keyup, not the keydown. The key event is the
    // person's own; a scripted click would not be.
    node.addEventListener('keydown', (event) => {
      if (event.key === ' ') event.preventDefault()
    })
    node.addEventListener('keyup', (event) => {
      if (event.key !== ' ') return
      event.preventDefault()
      if (ready(event.timeStamp)) action.run(event)
    })
  } else node.type = 'button'
  if (action === primary) node.className = 'primary'
  node.addEventListener('click', (event) => {
    if (!ready(event.timeStamp)) return event.preventDefault()
    action.run(event)
  })
  return node
}

/**
 * The link, selectable; a button that copies it or selects it for the system's own copy; and a
 * status that announces which.
 */
function linkField(link: string, primary: boolean): Node[] {
  const input = element('input')
  input.readOnly = true
  input.value = link
  input.setAttribute('aria-label', messages.handoff.linkLabel)
  input.addEventListener('focus', () => input.select())
  // A click's mouseup would collapse that selection in WebKit; the field has no caret to place.
  input.addEventListener('mouseup', (event) => event.preventDefault())
  const copy = element('button', messages.handoff.copy, primary ? 'copy primary' : 'copy')
  copy.type = 'button'
  const note = element('p', '', 'status')
  note.setAttribute('role', 'status')
  // Webviews may lack the clipboard API or refuse it; a focused, selected field still copies.
  const pick = () => {
    input.focus()
    input.select()
    note.textContent = messages.handoff.selected
  }
  copy.addEventListener('click', () => {
    if (typeof navigator.clipboard?.writeText !== 'function') return pick()
    navigator.clipboard.writeText(link).then(() => {
      note.textContent = messages.handoff.copied
    }, pick)
  })
  return [input, copy, note]
}

const text = messages.handoff
const names: Record<PlatformId, string> = messages.platformNames
const unusable: Record<UnusableReason, string> = {
  invalid: text.invalid,
  expired: text.linkExpired,
  used: text.used,
  unsupported: text.unsupported,
  undescribed: text.undescribed,
  requester: text.requester,
}

// REQ-HANDOFF-05: once Open stayed inside the embedding, only the link remains.
const linkText = (view: Extract<HandoffView, { kind: 'link' }>, platform: string) =>
  view.stayed ? text.stayed : text.explain(platform)

/** A handoff's views in libID's dialog, opened with the first one. */
export function dialogSurface(opener = openDialog): HandoffSurface {
  let current: HandoffView | undefined
  let dialog: Dialog | undefined
  // One action per label and view function, so a view that changes only its status keeps its
  // controls, focus and reading position.
  const actions = new Map<string, Action>()
  const act = (label: string, call: string, extra: Partial<Action> = {}) => {
    const key = `${call}:${label}`
    const run = (event: Event) =>
      (current as unknown as Record<string, ((event: Event) => void) | undefined>)[call]?.(event)
    if (!actions.has(key)) actions.set(key, { label, ...extra, run })
    return actions.get(key)!
  }
  return {
    show(view) {
      current = view
      dialog ??= opener(() => current?.close())
      dialog.show(contentOf(view, act))
    },
    close() {
      dialog?.close()
    },
  }
}

function contentOf(
  view: HandoffView,
  act: (label: string, call: string, extra?: Partial<Action>) => Action,
): Content {
  const close = act(text.close, 'close', { secondary: true })
  const cancel = act(text.cancel, 'close', { secondary: true })
  const platform = 'platform' in view ? names[view.platform] : ''
  switch (view.kind) {
    case 'preparing':
      return { title: text.title, status: text.preparing, busy: true, actions: [cancel] }
    case 'link':
      return {
        title: text.title,
        text: linkText(view, platform),
        link: view.url,
        status: text.waiting,
        busy: true,
        actions: [...(view.open ? [act(text.open, 'open')] : []), cancel],
      }
    case 'confirm':
      return {
        title: text.checkTitle,
        text: text.signedIn(platform, view.account),
        actions: [act(text.continue, 'accept'), act(text.notYou, 'reject', { secondary: true })],
      }
    case 'loading':
      return { title: text.title, status: text.loading, busy: true, actions: [close] }
    case 'ready':
      return {
        title: text.confirmTitle(platform),
        text: text.confirm(platform),
        quote: view.description,
        status: view.failure,
        actions: [
          act(view.failure ? text.tryAgain : text.start(platform), 'start', { anchor: true }),
          close,
        ],
      }
    case 'running':
      return {
        title: text.confirmTitle(platform),
        quote: view.description,
        status:
          view.stage !== undefined ? CeremonyStage.message(view.stage, platform) : text.loading,
        busy: true,
        actions: [act(text.cancel, 'cancel', { secondary: true })],
      }
    case 'sending':
      return {
        title: text.confirmTitle(platform),
        quote: view.description,
        status: text.sending,
        busy: true,
        actions: [close],
      }
    case 'done':
      return {
        title: text.doneTitle,
        text: view.declined ? text.declined : text.done,
        actions: [close],
      }
    case 'unusable':
      return {
        title: text.unusableTitle,
        text: unusable[view.reason],
        actions: [...(view.restart ? [act(text.restart, 'restart')] : []), close],
      }
    case 'unreachable':
      return {
        title: text.unreachableTitle,
        text: view.sending ? text.unsent : text.unreachable,
        actions: [act(text.tryAgain, 'retry'), close],
      }
    case 'embedded':
      return embeddedContent(view, act, close)
  }
}

/** REQ-HANDOFF-09: the link, and a way to run here where the engine said embedded. */
function embeddedContent(
  view: Extract<HandoffView, { kind: 'embedded' }>,
  act: (label: string, call: string, extra?: Partial<Action>) => Action,
  close: Action,
): Content {
  if (view.tryHere)
    return {
      title: text.embeddedTitle,
      text: text.mayEmbed,
      link: view.url,
      actions: [act(text.tryHere, 'tryHere', { secondary: true }), close],
    }
  return {
    title: text.embeddedTitle,
    text: view.framed ? text.framed : text.embedded,
    link: view.url,
    actions: [close],
  }
}
