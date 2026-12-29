import { FAILED_TEXT } from '../../errors.js'
import type { EventFeed, StageEvent } from '../../events.js'
import { CeremonyStage, messages } from '../uiMessages.js'
import { jitOff } from './jit.js'
import { proofProgress } from './progress.js'

const PAINT_FALLBACK_MS = 100

/** The button that closes a failure page's window on a tap, or gives way to words where it cannot. */
function closeButton(root: HTMLElement, label: HTMLElement): void {
  const button = document.createElement('button')
  button.setAttribute('type', 'button')
  button.className = 'libid-close'
  button.textContent = messages.closeTab
  button.addEventListener('click', () => {
    window.close()
    if (window.closed) return
    button.remove()
    label.textContent = messages.closeByHand(label.textContent ?? '')
  })
  root.append(button)
}

/** Show a failure on a document that adopted no shell. */
export function failView(text: string) {
  adoptShell().fail(text)
}

/**
 * Adopt the shell the build pre-rendered (`shell` in distribution.ts), so first-paint layout and
 * the indeterminate progress animation continue uninterrupted. An opener-cause page has no bar.
 */
export function adoptShell() {
  const root = document.getElementById('libid-root')!
  const label = root.querySelector<HTMLParagraphElement>('p[role="status"]')!
  const bar = root.querySelector<HTMLProgressElement>('progress')!
  return {
    root,
    label,
    bar,
    /** Show determinate progress, as the proof's bar does. */
    progress(value: number, max: number) {
      bar.max = max
      bar.value = value
    },
    /** Leave a manual close button if the browser refuses the document's close request. */
    fail(text: string) {
      bar?.remove()
      label.textContent = text
      closeButton(root, label)
    },
  }
}

/** The lightweight shell handle used by documents without an EventFeed or progress tracker. */
export type ShellView = ReturnType<typeof adoptShell>

/** Documents never project the authorization stage, so no platform name is needed. */
function stageLabel(event: StageEvent): string {
  switch (event.status) {
    case 'active':
      return CeremonyStage.message(event.stage, '')
    case 'completed':
      return messages.proofReceived
    case 'denied':
      return messages.returnToApplication(messages.authorizationDeclined)
    // Failed and closed updates always carry their display text.
    case 'failed':
    case 'closed':
      return messages.returnToApplication(event.message ?? FAILED_TEXT)
  }
}

/** The handle a document drives its package-owned UI through. */
export type DocumentView = ReturnType<typeof eventView>

/** The same local projection as the Application; subscriptions never mediate wire delivery. */
export function eventView(feed: EventFeed) {
  const { root, label, bar } = adoptShell()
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
      if (event.status !== 'completed') closeButton(root, label)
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
    /** Offer a renewed authorization in the bar's place; `press` runs inside the click. */
    offerRenewal(platform: string, site: string, press: () => void) {
      const before = label.textContent
      const button = document.createElement('button')
      button.setAttribute('type', 'button')
      button.className = 'libid-close'
      button.textContent = messages.renewalButton(platform)
      button.addEventListener('click', press)
      const show = (text: string) => () => {
        label.textContent = text
      }
      const offered = show(messages.renewalNeeded(platform, site))
      offered()
      quip.remove()
      bar.replaceWith(button)
      return {
        blocked: show(messages.renewalBlocked(platform)),
        opened: offered,
        /** No new window from here on; one already open may still return. */
        close() {
          button.remove()
          label.textContent = messages.renewalClosed(platform)
        },
        /** Back to the progress, unless the run ended and its outcome stands here. */
        end() {
          button.remove()
          if (ended) return
          label.after(bar)
          foot.prepend(quip)
          label.textContent = before
        },
      }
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
  }
}
