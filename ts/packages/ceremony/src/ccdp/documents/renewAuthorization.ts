import type { RenewedCode } from '../../platforms/context.js'
import type { OAuthReturn } from '../navigation.js'
import { renewalState } from '../navigation.js'
import { messages } from '../uiMessages.js'
import { ageOf, isRenewedReturn, openRenewalChannel, type RenewalAnswer } from './renewalChannel.js'
import type { DocumentView } from './ui.js'

/** A code this close to its end is not sent: the request still has to reach the platform. */
const SEND_MARGIN_MS = 3_000
/** Past its measured lifetime by this much, the first code is surely dead. */
const DEAD_MARGIN_MS = 5_000
/** From the token session's setup, its runtime loaded. The notary ends a session after 300 s. */
const LAST_OFFER_MS = 200_000
const LAST_RETURN_MS = 240_000

/** Whether a code of `ageMs` is too old to send. */
export const isTooOld = (ageMs: number, lifetimeMs: number) => ageMs >= lifetimeMs - SEND_MARGIN_MS

/**
 * Get a new code for the same request, in a window the person opens: null when they decline.
 * Each press opens a window with a value of its own. The first code from any of them is taken;
 * a denial or a broken return ends the wait only from the latest. A new code's request has the link
 * to itself: the button comes once `ready` resolves, and downloads pause from each press on.
 */
export async function renewAuthorization(options: {
  platform: string
  /** The site the request is for, as the person knows it. */
  site: string
  lifetimeMs: number
  /** The dropped code's age. */
  age(): number
  setupStarted: number
  ready: Promise<unknown>
  /** Pauses for a limited time; a call while paused begins it anew. */
  pauseDownloads(): void
  signal: AbortSignal
  view: Pick<DocumentView, 'offerRenewal'>
  authorizationUrl(state: string): string
  /** The return's code, or null for a denial; throws for any other return. */
  accept(oauthReturn: OAuthReturn, state: string): string | null
}): Promise<RenewedCode | null> {
  const { platform, lifetimeMs, signal, setupStarted } = options
  const { promise, resolve, reject } = Promise.withResolvers<RenewedCode | null>()
  const running = () => performance.now() - setupStarted
  /** The windows that may still bring a code, by the value of their state. */
  const open = new Map<string, BroadcastChannel>()
  const timers: ReturnType<typeof setTimeout>[] = []
  let offer: ReturnType<DocumentView['offerRenewal']> | undefined
  let latest: string | undefined
  let ended = false

  const expire = () => reject(new Error(messages.renewalExpired(platform)))
  const abort = () => reject(signal.reason)

  function shut() {
    for (const channel of open.values()) channel.close()
  }

  /** This window brings no code any more; without another, nothing can after the last offer. */
  function drop(value: string) {
    open.get(value)?.close()
    open.delete(value)
    if (!open.size && running() >= LAST_OFFER_MS) expire()
  }

  function listen(value: string) {
    const channel = openRenewalChannel(value)
    open.set(value, channel)
    channel.onmessage = ({ data }) => {
      if (!isRenewedReturn(data)) return
      const answer = (text: RenewalAnswer) => channel.postMessage(text)
      const received = performance.now()
      const aged = (): number =>
        ageOf({ ...data, waitedMs: data.waitedMs + performance.now() - received })
      if (running() >= LAST_RETURN_MS || isTooOld(aged(), lifetimeMs)) {
        answer('stale')
        return drop(value)
      }
      let end: () => void
      try {
        const credential = options.accept(data.oauthReturn, renewalState(value))
        answer(credential === null ? 'refused' : 'taken')
        if (credential === null && value !== latest) return drop(value)
        if (credential !== null) options.pauseDownloads()
        end = () => resolve(credential === null ? null : { credential, age: aged })
      } catch (error) {
        answer('refused')
        if (value !== latest) return drop(value)
        end = () => reject(error)
      }
      shut()
      end()
    }
  }

  /** The window opens empty inside the click, so no blocker stops it, and loses its opener. */
  function press() {
    if (running() >= LAST_OFFER_MS) return
    const value = crypto.randomUUID()
    const url = options.authorizationUrl(renewalState(value))
    const opened = window.open('about:blank')
    if (!opened) return offer?.blocked()
    options.pauseDownloads()
    latest = value
    listen(value)
    opened.opener = null
    opened.location.href = url
    offer?.opened()
  }

  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    const dead = Promise.withResolvers<void>()
    // A failed `ready` ends the wait through the signal.
    void Promise.all([dead.promise, options.ready]).then(
      () => {
        if (!ended) offer = options.view.offerRenewal(platform, options.site, press)
      },
      () => {},
    )
    timers.push(
      setTimeout(dead.resolve, Math.max(0, lifetimeMs + DEAD_MARGIN_MS - options.age())),
      // With no window open, nothing can return any more.
      setTimeout(
        () => (open.size ? offer?.close() : expire()),
        Math.max(0, LAST_OFFER_MS - running()),
      ),
      setTimeout(expire, Math.max(0, LAST_RETURN_MS - running())),
    )
    return await promise
  } finally {
    ended = true
    signal.removeEventListener('abort', abort)
    timers.forEach(clearTimeout)
    shut()
    offer?.end()
  }
}
