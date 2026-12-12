import { type CoreEvent, isCoreEvent, type OperationEvent } from '../../events.js'

type Phase = 'new' | 'prefetch' | 'oauth' | 'proving' | 'done'

/** Ordering violations only; other handler failures keep their own, possibly localized, text. */
const sequenceError = (reason: string) => new Error(`Invalid ceremony sequence: ${reason}`)

/** One run's protocol state. Navigation, notifications and proof validation stay with the client. */
export class CeremonySequence {
  private phase: Phase = 'new'
  private readonly observations = new Map<CoreEvent, OperationEvent['phase']>()
  private expiredIn?: string

  constructor(
    private readonly ccdpOrigin: string,
    private readonly bridgeOrigin: string,
    private readonly platformEvents: readonly CoreEvent[],
  ) {}

  is(phase: Phase): boolean {
    return this.phase === phase
  }

  start(): boolean {
    if (this.phase !== 'new') return false
    this.phase = 'prefetch'
    return true
  }

  finish(): void {
    this.phase = 'done'
    this.observations.clear()
    this.expiredIn = undefined
  }

  /** Advance before any effect can call back into the client. */
  accept({ event, phase, instrumentation }: OperationEvent, origin: string | null) {
    if (!isCoreEvent(event)) {
      const attributes = instrumentation?.attributes
      if (
        this.phase === 'proving' &&
        origin === this.ccdpOrigin &&
        event === 'platform-refusal' &&
        attributes?.reason === 'authorization-expired'
      )
        this.expiredIn = typeof attributes.operation === 'string' ? attributes.operation : undefined
      return
    }
    if (event === 'prefetch-dispatch') {
      this.expect('prefetch')
      this.expectCcdp(origin)
      if (phase !== 'finished') throw sequenceError('Invalid prefetch readiness')
      this.phase = 'oauth'
      return 'authorize'
    }
    if (event === 'prover') {
      this.expect('oauth')
      this.expectCcdp(origin)
      if (phase !== 'started') throw sequenceError('Invalid prover readiness')
      // Return signals belong to OAuth. From here on only proof work enters the map.
      this.observations.clear()
      this.phase = 'proving'
      return 'prove'
    }
    this.observe(event, phase, origin)
  }

  checkResult(type: 'identity-proof' | 'user-denied', origin: string | null): void {
    this.expect('proving')
    this.expectCcdp(origin)
    if (type === 'user-denied' && this.observations.size > 0)
      throw sequenceError('Denial after proof work began')
  }

  expiredDuring(event: string): boolean {
    return this.expiredIn === event
  }

  /** The operation a failure interrupts. */
  interruptedEvent(): string {
    if (this.phase === 'new' || this.phase === 'prefetch') return 'prefetch-dispatch'
    // Once the return reached Callback, the Prover is what is still pending.
    return this.phase === 'oauth' && this.observations.size === 0 ? 'authorization' : 'prover'
  }

  private expect(state: Phase): void {
    if (this.phase !== state) throw sequenceError('Unexpected ceremony message')
  }

  /** Readiness and results count only from a CCDP document; the Bridge is also an admitted popup origin. */
  private expectCcdp(origin: string | null): void {
    if (origin !== this.ccdpOrigin) throw sequenceError('Message from outside the CCDP')
  }

  /** Core observations must fit the run's state and platform, once each, started before finished. */
  private observe(event: CoreEvent, phase: OperationEvent['phase'], origin: string | null): void {
    if (event === 'authorization') {
      if (origin !== this.bridgeOrigin)
        throw sequenceError('Authorization observation from outside the Bridge')
    } else this.expectCcdp(origin)
    if (event === 'authorization' || event === 'prover-fallback') {
      this.expect('oauth')
      if (event === 'authorization' && phase !== 'finished')
        throw sequenceError('Invalid authorization observation')
    } else {
      this.expect('proving')
      if (!this.platformEvents.includes(event))
        throw sequenceError('Event does not apply to platform')
    }
    // Only a started operation can have a second occurrence, its finish.
    if (this.observations.has(event)) {
      if (this.observations.get(event) !== 'started' || phase !== 'finished')
        throw sequenceError('Duplicate core occurrence')
    } else if (phase === 'finished' && event !== 'authorization') {
      throw sequenceError('Core finish precedes start')
    }
    this.observations.set(event, phase)
  }
}
