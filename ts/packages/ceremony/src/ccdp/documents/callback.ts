import { accept, currentWindow, type Message, type PopupConnection, PopupError } from '@libid/popup'
import { type OpenerCause, openerCausePath, route } from '../../assets/keys.js'
import { isOrigin } from '../../primitives.js'
import { ccdpError, endError, reportFailure } from '../failure.js'
import type { EventMessage } from '../index.js'
import { MAX_NAVIGATION_FRAGMENT_CHARS, MAX_OAUTH_RETURN_CHARS } from '../limits.js'
import {
  type OAuthReturn,
  proverFragment,
  readOAuthState,
  readRenewalState,
  renewalFragment,
} from '../navigation.js'
import { messages } from '../uiMessages.js'
import { adoptShell, failView } from './ui.js'

/** The complete Callback artifact owns clearing and dispatch; the Bridge inserts data only. */
export function startCallback(): void {
  // When the platform sent the browser here: loading this document used up the code's time too.
  const returnedAt = Math.floor(Date.now() - performance.now())
  try {
    const oversized = location.search.length + location.hash.length > MAX_OAUTH_RETURN_CHARS
    const oauthReturn = oversized
      ? undefined
      : Object.freeze({ query: location.search, fragment: location.hash })
    history.replaceState(null, '', location.origin + location.pathname)
    if (!oauthReturn) throw new TypeError(messages.oauthReturnTooLarge)
    const states = [
      ...new URLSearchParams(oauthReturn.query).getAll('state'),
      ...new URLSearchParams(oauthReturn.fragment.slice(1)).getAll('state'),
    ]
    if (states.length === 1 && readRenewalState(states[0])) {
      forwardRenewal(oauthReturn, returnedAt)
      return
    }
    const returnState = states.length === 1 ? readOAuthState(states[0]) : null
    if (!returnState) throw new TypeError(messages.invalidOAuthState)
    // This closed dispatch retains only implementations supported by this artifact.
    if (returnState.ccdpVersion !== '1') {
      failView(messages.unsupportedVersion)
      window.close()
      return
    }
    callbackV1(oauthReturn, returnedAt, returnState.ceremonyId, deploymentInputs())
  } catch (error) {
    const failure = ccdpError(error, 'authorization')
    reportFailure(undefined, failure)
    failView(messages.returnToApplication(failure.message))
    window.close()
  }
}

/** A missing, malformed or non-list slot is invalid deployment data, not a parser message. */
function deploymentInputs(): readonly unknown[] {
  let inputs: unknown
  try {
    inputs = JSON.parse(
      document.getElementById('libid-callback-config')?.textContent ?? '',
      (_key, value) => (value && typeof value === 'object' ? Object.freeze(value) : value),
    )
  } catch {
    /* Reported below. */
  }
  if (!Array.isArray(inputs)) throw new TypeError(messages.invalidCallbackInputs)
  return inputs
}

function readInputs(inputs: readonly unknown[]) {
  const [allowedApplicationOrigins, ccdpOrigin] = inputs
  if (
    !Array.isArray(allowedApplicationOrigins) ||
    !isOrigin(ccdpOrigin) ||
    !allowedApplicationOrigins.includes(ccdpOrigin)
  )
    throw new TypeError(messages.invalidCallbackInputs)
  return { allowedApplicationOrigins, ccdpOrigin }
}

function callbackV1(
  oauthReturn: OAuthReturn,
  returnedAt: number,
  id: string,
  inputs: readonly unknown[],
): void {
  const { allowedApplicationOrigins, ccdpOrigin } = readInputs(inputs)
  void new CallbackDocument(
    id,
    oauthReturn,
    returnedAt,
    ccdpOrigin,
    allowedApplicationOrigins,
  ).start()
}

/** Take a renewed authorization's return to the CCDP page that hands it to its Prover. */
function forwardRenewal(oauthReturn: OAuthReturn, returnedAt: number): void {
  const { ccdpOrigin } = readInputs(deploymentInputs())
  const fragment = String(renewalFragment(oauthReturn, returnedAt))
  if (fragment.length >= MAX_NAVIGATION_FRAGMENT_CHARS)
    throw new TypeError(messages.oauthReturnTooLarge)
  location.replace(`${ccdpOrigin}${route('prover/renewal')}#${fragment}`)
}

/** Forwards the one OAuth return from the Bridge to the Prover, navigating the popup there. */
class CallbackDocument {
  /** The return until navigation hands it to the Prover. */
  #oauthReturn: OAuthReturn | null
  #ended = false
  #connected = false
  /** The connection asked an opener that never answered; failing unconnected without it, there was none. */
  #openerTimedOut = false
  readonly #shell = adoptShell()
  private readonly connection: PopupConnection<Message>

  constructor(
    private readonly id: string,
    oauthReturn: OAuthReturn,
    private readonly returnedAt: number,
    private readonly ccdpOrigin: string,
    allowedApplicationOrigins: readonly string[],
  ) {
    this.#oauthReturn = oauthReturn
    // Popup owns validation and matching of the Bridge's admission patterns. Callback always arrives
    // from a cross-origin OAuth provider, so no worker on the Bridge origin can hold a kept port.
    this.connection = accept(currentWindow(), {
      connectionId: id,
      allowedApplicationOrigins,
      claim: false,
      onDiagnostic: ({ code }) => {
        if (code === 'opener-timeout') this.#openerTimedOut = true
      },
    })
  }

  async start(): Promise<void> {
    // Its own navigation ends the connection; only a failure ends it early then.
    void this.connection.closed.then((end) => {
      if (!(this.#oauthReturn === null && end.outcome !== 'failed'))
        this.fail(endError(end, messages.callbackClosed))
    })
    try {
      await this.connection.ready
      this.#connected = true
      if (this.#ended || this.#oauthReturn === null) return
      const applicationOrigin = this.connection.peerOrigin
      if (!isOrigin(applicationOrigin)) throw new TypeError(messages.missingApplicationOrigin)
      const fragment = proverFragment(
        this.id,
        applicationOrigin,
        this.#oauthReturn,
        this.returnedAt,
      )
      // Re-encoding grows the return; validate before emitting authorization/finished or navigating.
      if (String(fragment).length >= MAX_NAVIGATION_FRAGMENT_CHARS)
        throw new TypeError(messages.oauthReturnTooLarge)
      const observation: EventMessage = {
        type: 'event',
        event: 'authorization',
        phase: 'finished',
        timestamp: performance.timeOrigin + performance.now(),
      }
      try {
        this.connection.send(observation)
      } catch {
        /* A lost observation does not gate navigation. */
      }
      this.#oauthReturn = null
      await this.connection.navigate(this.ccdpOrigin + route('prover'), fragment)
      this.#ended = true
    } catch (error) {
      this.fail(error)
    }
  }

  /** Drop the captured return and report failure once, updating the shell in place. */
  private fail(error: unknown): void {
    if (this.#ended) return
    this.#ended = true
    this.#oauthReturn = null
    const failure = ccdpError(error, 'authorization')
    // Without an opener the Application never hears of this run; only the CCDP origin can count it,
    // on a page that closes the window in place of this one.
    const moving =
      !this.#connected && error instanceof PopupError && error.code === 'fallback-unavailable'
    reportFailure(this.connection, failure)
    this.#shell.fail(messages.returnToApplication(failure.message))
    if (moving) this.showOpenerCause(this.#openerTimedOut ? 'opener-timeout' : 'no-opener')
    else window.close()
  }

  /**
   * Moves to the CCDP page that shows this same failure under a path naming the cause. Without an
   * opener the fragment names the ceremony, by which that page finds the way back. The OAuth
   * return is gone by now, and this document sends no Referer.
   */
  private showOpenerCause(cause: OpenerCause): void {
    try {
      const ceremony = cause === 'no-opener' ? `#${this.id}` : ''
      location.replace(this.ccdpOrigin + openerCausePath(cause) + ceremony)
    } catch {
      // The failure stays drawn here and closes like any other.
      window.close()
    }
  }
}
