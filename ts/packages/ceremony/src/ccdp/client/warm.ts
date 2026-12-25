import { PopupWindow } from '@libid/popup'
import { WARM_PATH } from '../../assets/keys.js'

/** How long a frame stays after the client is ready. */
export const WARM_FRAME_LIFETIME_MS = 300_000

/** One CCDP origin's frame; `inserted` is unset until the page has loaded and the frame is in. */
interface WarmFrame {
  readonly frame: HTMLIFrameElement
  inserted?: number
  timer?: ReturnType<typeof setTimeout>
}

/** Every client of one CCDP origin shares its frame. */
const frames = new Map<string, WarmFrame>()

/**
 * Invisible and never in the way. Rendered, as measured; it does not stop Chromium from shedding
 * the process's compiled extension code: the frame saves about 60% of that work in its first half
 * minute and about 30% after two.
 */
const style = {
  position: 'fixed',
  top: '0',
  left: '0',
  width: '1px',
  height: '1px',
  border: '0',
  opacity: '0',
  'pointer-events': 'none',
}

/**
 * WebKit (Safari, every iOS browser) gives no site its own process, so the frame would only cost.
 * Chromium's agents carry Chrome/; Firefox's carry no AppleWebKit.
 */
const webkit = () =>
  typeof navigator !== 'undefined' &&
  /AppleWebKit\//.test(navigator.userAgent) &&
  !/Chrome\//.test(navigator.userAgent)

/**
 * Frame the CCDP's blank page for the next five minutes. The popup keeps its opener, so a browser
 * that gives each site its own process puts the popup's Prefetch in the frame's, where extension
 * content scripts are already compiled. Added after the page's load event, and never throws.
 */
export function warm(origin: string): void {
  try {
    if (typeof document === 'undefined' || PopupWindow.embedded || webkit()) return
    const existing = frames.get(origin)
    // Page code may have removed it; one still waiting for the load event counts as present.
    const present = existing && (existing.inserted === undefined || existing.frame.isConnected)
    if (!present) {
      cool(origin)
      const frame = document.createElement('iframe')
      frame.src = origin + WARM_PATH
      frame.referrerPolicy = 'no-referrer'
      frame.inert = true
      for (const [name, value] of Object.entries(style))
        frame.style.setProperty(name, value, 'important')
      const entry: WarmFrame = { frame }
      frames.set(origin, entry)
      const insert = () => {
        if (frames.get(origin) !== entry) return
        try {
          ;(document.body ?? document.documentElement).append(frame)
          entry.inserted = performance.now()
        } catch {
          cool(origin)
        }
      }
      if (document.readyState === 'complete') insert()
      else window.addEventListener('load', insert, { once: true })
    }
    const entry = frames.get(origin)
    if (!entry) return
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => cool(origin), WARM_FRAME_LIFETIME_MS)
  } catch {
    // A page that refuses the frame only loses the head start.
  }
}

/** Remove the origin's frame, if any; a page that already removed it is fine. */
export function cool(origin: string): void {
  const entry = frames.get(origin)
  if (!entry) return
  frames.delete(origin)
  clearTimeout(entry.timer)
  try {
    entry.frame.remove()
  } catch {
    // Already gone, as far as this module is concerned.
  }
}

/** Milliseconds since the origin's frame entered the page, while it is still there. */
export function warmAge(origin: string): number | undefined {
  try {
    const entry = frames.get(origin)
    if (entry?.inserted === undefined || !entry.frame.isConnected) return undefined
    return Math.round(performance.now() - entry.inserted)
  } catch {
    return undefined
  }
}
