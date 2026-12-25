import { readRenewal, readRenewalState } from '../navigation.js'
import { messages } from '../uiMessages.js'
import {
  isRenewalAnswer,
  openRenewalChannel,
  RENEWED_RETURN_MS,
  type RenewalAnswer,
  type RenewedReturn,
} from './renewalChannel.js'
import { adoptShell, failView } from './ui.js'

/** A tab that slept hears nothing, so the return is offered again until it is too old. */
const OFFER_EVERY_MS = 1_000
/** Offers without an answer before the page asks the person to go back to the other tab. */
const QUIET_OFFERS = 2

const answers: Record<RenewalAnswer, string> = {
  taken: messages.renewalTaken,
  superseded: messages.renewalSuperseded,
  stale: messages.renewalStale,
}

/** Hand a renewed authorization's return to the one Prover that asked for it. */
export function startRenewal(fragment: string): void {
  try {
    const input = readRenewal(fragment)
    const { query } = input.oauthReturn
    const value = readRenewalState(new URLSearchParams(query).get('state') ?? '')
    if (!value) throw new TypeError(messages.invalidOAuthState)
    const shell = adoptShell()
    const channel = openRenewalChannel(value)
    let offer: RenewedReturn | null = { type: 'renewed-return', ...input }
    let offers = 0
    const end = (answer: RenewalAnswer) => {
      clearInterval(timer)
      offer = null
      channel.close()
      shell.fail(answers[answer])
      if (answer === 'taken') window.close()
    }
    const send = () => {
      if (!offer) return
      if (Date.now() - offer.returnedAt >= RENEWED_RETURN_MS) return end('stale')
      channel.postMessage(offer)
      if (++offers > QUIET_OFFERS) shell.label.textContent = messages.renewalUnanswered
    }
    channel.onmessage = ({ data }) => {
      if (isRenewalAnswer(data)) end(data)
    }
    const timer = setInterval(send, OFFER_EVERY_MS)
    send()
  } catch {
    failView(messages.unableToContinue)
  }
}
