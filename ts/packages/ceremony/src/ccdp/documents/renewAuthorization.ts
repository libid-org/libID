import type { OAuthReturn } from '../navigation.js'
import { renewalState } from '../navigation.js'
import { messages } from '../uiMessages.js'
import { isRenewedReturn, openRenewalChannel, type RenewalAnswer } from './renewalChannel.js'
import type { DocumentView } from './ui.js'

/** A code this close to its end is not sent: the request still has to reach the platform. */
const SEND_MARGIN_MS = 3_000
/** Past its measured lifetime by this much, the first code is surely dead. */
const DEAD_MARGIN_MS = 5_000
/** From the token session's setup. The notary ends a session after 300 s. */
const LAST_OFFER_MS = 200_000
const LAST_RETURN_MS = 240_000

/** Whether a code of `ageMs` is too old to send. */
export const isTooOld = (ageMs: number, lifetimeMs: number) => ageMs >= lifetimeMs - SEND_MARGIN_MS

/**
 * Get a new code for the same request, in a window the person opens: null when they decline.
 * Each press makes a value of its own, and only the latest one's return counts.
 */
export async function renewAuthorization(options: {
  platform: string
  /** The site the request is for, as the person knows it. */
  site: string
  lifetimeMs: number
  /** The dropped code's age. */
  age(): number
  setupStarted: number
  signal: AbortSignal
  view: Pick<DocumentView, 'offerRenewal'>
  authorizationUrl(state: string): string
  /** The return's code, or null for a denial; throws for any other return. */
  accept(oauthReturn: OAuthReturn, state: string): string | null
}): Promise<string | null> {
  const { platform, lifetimeMs, signal, setupStarted } = options
  const { promise, resolve, reject } = Promise.withResolvers<string | null>()
  const running = () => performance.now() - setupStarted
  const channels: BroadcastChannel[] = []
  const timers: ReturnType<typeof setTimeout>[] = []
  let offer: ReturnType<DocumentView['offerRenewal']> | undefined
  let latest: string | undefined

  const expire = () => reject(new Error(messages.renewalExpired(platform)))
  const abort = () => reject(signal.reason)

  function listen(value: string) {
    const channel = openRenewalChannel(value)
    channels.push(channel)
    channel.onmessage = ({ data }) => {
      if (!isRenewedReturn(data)) return
      const answer = (text: RenewalAnswer) => channel.postMessage(text)
      if (value !== latest) return answer('superseded')
      if (running() >= LAST_RETURN_MS) return expire()
      if (isTooOld(Date.now() - data.returnedAt, lifetimeMs)) {
        answer('stale')
        if (running() >= LAST_OFFER_MS) expire()
        return
      }
      latest = undefined
      answer('taken')
      try {
        resolve(options.accept(data.oauthReturn, renewalState(value)))
      } catch (error) {
        reject(error)
      }
    }
  }

  /** The window opens empty inside the click, so no blocker stops it, and loses its opener. */
  function press() {
    if (running() >= LAST_OFFER_MS) return
    const opened = window.open('about:blank')
    if (!opened) return offer?.blocked()
    const value = crypto.randomUUID()
    latest = value
    listen(value)
    opened.opener = null
    opened.location.href = options.authorizationUrl(renewalState(value))
    offer?.opened()
  }

  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    const dead = lifetimeMs + DEAD_MARGIN_MS - options.age()
    timers.push(
      setTimeout(
        () => {
          offer = options.view.offerRenewal(platform, options.site, press)
        },
        Math.max(0, dead),
      ),
      // With no window open, nothing can return any more.
      setTimeout(
        () => (channels.length ? offer?.close() : expire()),
        Math.max(0, LAST_OFFER_MS - running()),
      ),
      setTimeout(expire, Math.max(0, LAST_RETURN_MS - running())),
    )
    return await promise
  } finally {
    signal.removeEventListener('abort', abort)
    timers.forEach(clearTimeout)
    for (const channel of channels) channel.close()
    offer?.end()
  }
}
