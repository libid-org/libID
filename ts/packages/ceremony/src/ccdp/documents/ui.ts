import { FAILED_TEXT } from '../../errors.js'
import type { EventFeed, StageEvent } from '../../events.js'
import { CeremonyStage, messages } from '../uiMessages.js'
import { jitOff } from './jit.js'
import { proofProgress } from './progress.js'

const PAINT_FALLBACK_MS = 100

/** Package-owned DOM: no remote resources, application markup, or styling inputs. */
export function view(title: string) {
  const root = document.getElementById('libid-root')
  if (!root) throw new Error(messages.missingRoot)
  root.replaceChildren()
  const logo = document.createElement('a')
  logo.textContent = messages.brand
  logo.setAttribute('href', messages.brandUrl)
  logo.setAttribute('target', '_blank')
  logo.setAttribute('rel', 'noopener noreferrer')
  logo.setAttribute('aria-label', messages.brandLink)
  logo.className = 'libid-logo'
  const label = document.createElement('p')
  label.textContent = title
  label.setAttribute('role', 'status')
  root.append(logo, label)
  return { root, label }
}

/**
 * End a failure page by closing its window. Every CCDP document runs in the window the
 * Application's script opened, which may close itself even after an isolation switch hid its
 * opener. A browser that refuses keeps the failure text and a button that tries again on a tap.
 * The window closes in a later task, so a report sent in this one still leaves.
 */
function closeFailed(root: HTMLElement): void {
  closeButton(root)
  window.close()
}

/** The button that closes a failure page's window on a tap. */
function closeButton(root: HTMLElement): void {
  const button = document.createElement('button')
  button.setAttribute('type', 'button')
  button.className = 'libid-close'
  button.textContent = messages.closeTab
  button.addEventListener('click', () => window.close())
  root.append(button)
}

/** A failure page drawn from scratch, before any shell is adopted. */
export function failView(text: string) {
  closeFailed(view(text).root)
}

/**
 * Adopt the pre-rendered `#libid-root` shell in place when present so first-paint layout and the
 * indeterminate progress animation continue uninterrupted; build it when `#libid-root` is empty.
 */
export function adoptShell(fallbackTitle: string) {
  const root = document.getElementById('libid-root')
  if (!root) throw new Error(messages.missingRoot)
  let label = root.querySelector<HTMLParagraphElement>('p[role="status"]')
  let bar = root.querySelector<HTMLProgressElement>('progress')
  if (!label || !bar) {
    const created = view(fallbackTitle)
    label = created.label
    bar = document.createElement('progress')
    bar.setAttribute('aria-label', messages.progress)
    root.append(bar)
  }
  return {
    root,
    label,
    bar,
    message(text: string) {
      label.textContent = text
    },
    /** Show determinate progress, as the proof's bar does. */
    progress(value: number, max: number) {
      bar.max = max
      bar.value = value
    },
    /**
     * Show the failure and close the window, or with `close` false only draw the button: the page
     * then moves on to one that closes the window itself.
     */
    fail(text: string, close = true) {
      bar.remove()
      label.textContent = text
      if (close) closeFailed(root)
      else closeButton(root)
    },
  }
}

/** The lightweight shell handle used by documents without an EventFeed or progress tracker. */
export type ShellView = ReturnType<typeof adoptShell>

/** Documents never project the authorization stage, so no platform name is needed. */
function stageLabel(event: StageEvent): string {
  if (event.status === 'active') return CeremonyStage.message(event.stage, '')
  if (event.status === 'completed') return messages.proofReceived
  if (event.status === 'denied') return messages.returnToApplication(messages.authorizationDeclined)
  // Failed and closed updates always carry their display text.
  return messages.returnToApplication(event.message ?? FAILED_TEXT)
}

/** The handle a document drives its package-owned UI through. */
export type DocumentView = ReturnType<typeof eventView>

/** The same local projection as the Application; subscriptions never mediate wire delivery. */
export function eventView(feed: EventFeed) {
  const { root, label, bar } = adoptShell(messages.preparation)
  const hint = document.createElement('p')
  hint.className = 'libid-hint'
  hint.setAttribute('role', 'status')
  hint.textContent = messages.slowProving
  // Decoration: the stage label stays the status assistive technology follows.
  const quip = document.createElement('p')
  quip.className = 'libid-quip'
  quip.setAttribute('aria-hidden', 'true')
  const stay = document.createElement('p')
  stay.className = 'libid-stay'
  stay.textContent = messages.keepOpen
  const foot = document.createElement('div')
  foot.className = 'libid-foot'
  foot.append(quip, stay)
  let proving = false
  let ended = false
  let offProgress = () => {}
  const off = feed.onStage((event) => {
    label.textContent = stageLabel(event)
    // Documents project no authorization stage: past preparation is proving work, which the hint
    // explains only when it runs without a JIT. The probe runs alongside it, never ahead of it.
    if (event.status === 'active' && event.stage !== 'preparation' && !proving) {
      proving = true
      void jitOff().then((jitless) => {
        if (jitless && !ended) root.append(hint)
      })
      // Its CSS animation fades each phrase in and out; a new one takes over at each fade-out.
      let next = 0
      const rotate = () => {
        quip.textContent = messages.provingQuips[next++ % messages.provingQuips.length]!
      }
      rotate()
      quip.addEventListener('animationiteration', rotate)
      bar.after(foot)
    }
    if (event.status !== 'active') {
      ended = true
      hint.remove()
      foot.remove()
      bar.remove()
      // A completed run is no failure: delivery decides what its window shows.
      if (event.status !== 'completed') closeFailed(root)
    }
  })
  return {
    /** ProveIdentity supplies the platform before any prover events are produced. */
    trackProof(weights: Readonly<Record<string, number>>) {
      offProgress()
      bar.max = 1
      bar.value = 0
      const progress = proofProgress(weights)
      offProgress = feed.onEvent((event) => {
        const value = progress(event)
        if (value !== undefined) bar.value = value
      })
    },
    /** Give the full bar a paint opportunity before delivery; hidden documents need no wait. */
    async finishProof() {
      bar.value = 1
      if (document.hidden) return
      await new Promise<void>((resolve) => {
        let frame = 0
        const finish = () => {
          clearTimeout(timeout)
          cancelAnimationFrame(frame)
          resolve()
        }
        // Animation frames can stop if the document becomes hidden.
        const timeout = setTimeout(finish, PAINT_FALLBACK_MS)
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(finish)
        })
      })
    },
    /** Local delivery updates the label, without emitting or claiming Application acceptance. */
    delivered() {
      bar.value = 1
      label.textContent = messages.backToPreviousTab(messages.proofDelivered)
    },
    stop() {
      ended = true
      off()
      offProgress()
      hint.remove()
      foot.remove()
    },
    message(text: string) {
      label.textContent = text
    },
  }
}
