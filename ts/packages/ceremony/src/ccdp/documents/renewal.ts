import { SHORT_CODE_SECONDS } from '../../platforms/notarized/profile.js'
import { readRenewal, readRenewalState } from '../navigation.js'
import { messages } from '../uiMessages.js'
import { ageOf, isRenewalAnswer, openRenewalChannel, type RenewalAnswer } from './renewalChannel.js'
import { adoptShell, failView } from './ui.js'

/** A tab that slept hears nothing, so the return is offered again. */
const OFFER_EVERY_MS = 1_000
/** No code that Prover renews lives longer. Prover judges by the platform's own lifetime. */
const LAST_OFFER_AGE_MS = SHORT_CODE_SECONDS * 1000
/** Offers without an answer before the page asks the person to go back to the other tab. */
const QUIET_OFFERS = 2

const answers: Record<RenewalAnswer, string> = {
  taken: messages.renewalTaken,
  refused: messages.renewalRefused,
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
    let ended = false
    let offers = 0
    const end = (answer: RenewalAnswer) => {
      clearInterval(timer)
      ended = true
      channel.close()
      shell.fail(answers[answer])
      if (answer !== 'stale') window.close()
    }
    const send = () => {
      if (ended) return
      const waitedMs = performance.now()
      if (ageOf({ ...input, waitedMs }) >= LAST_OFFER_AGE_MS) return end('stale')
      channel.postMessage({ type: 'renewed-return', ...input, waitedMs })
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
