import { RENAVIGATE_MS } from './window.js'

/** Judge a launch from creation or anchor activation, even when connect comes later. */
const LAUNCH_MS = 2_000

interface Launch {
  createdAt: number
  keepsOpener: boolean
  activatedAnchor: boolean
  hidden: boolean
  fallbackPending: boolean
}

/** Observations only. Read direct and unseen lazily, since they can probe a foreign window. */
interface WindowStatus {
  readonly opened: boolean
  readonly direct: boolean
  readonly aside: boolean
  readonly unseen: boolean
}

export type LaunchCheck = 'return' | 'deadline' | 'fallback'

/**
 * One application's evidence about its popup (REQ-POPUP-LIFE-07). The endpoint supplies
 * timestamps and observations and owns all timers, diagnostics and connection effects.
 */
export class PopupAvailability {
  private navigatedAt?: number
  private unusableAt?: number
  /** A timestamp only while an answered handshake still awaits acknowledgement. */
  private answeredAt?: number
  private loaded = false
  private returned = false
  private due = false
  private blurred = false
  private hidden: boolean
  private fallbackPending: boolean

  constructor(private readonly launch: Launch) {
    this.hidden = launch.hidden
    this.fallbackPending = launch.fallbackPending
  }

  launchDelay(opened: boolean, now: number): number | undefined {
    if (!this.launch.activatedAnchor && !(opened && this.launch.keepsOpener)) return
    return Math.max(0, LAUNCH_MS - (now - this.launch.createdAt))
  }

  hide(): void {
    this.hidden = true
  }

  blur(): void {
    this.blurred = true
  }

  handshake(answeredAt: number | undefined): void {
    this.answeredAt = answeredAt
    // The request itself came from a loaded document, even if the attempt later lapses.
    if (answeredAt !== undefined) this.loaded = true
  }

  fallbackSettled(): void {
    this.fallbackPending = false
  }

  carrierSelected(): void {
    this.loaded = true
    // A carrier outlived this loss. Time any subsequent loss afresh.
    this.unusableAt = undefined
  }

  navigatedFromBlank(now: number): void {
    this.navigatedAt = now
  }

  /** A handshake may precede the first observed commit, whose timing is still owed. */
  get needsCommitProbe(): boolean {
    return !this.loaded || this.navigatedAt !== undefined
  }

  committed(): void {
    this.loaded = true
  }

  /** Consume the timing before a diagnostic listener can reenter the connection. */
  takeNavigationStart(): number | undefined {
    const start = this.navigatedAt
    this.navigatedAt = undefined
    return start
  }

  /** Duration of a recovered loss, if any. */
  usable(now: number): number | undefined {
    const start = this.unusableAt
    this.unusableAt = undefined
    if (start !== undefined) return now - start
  }

  /**
   * Duration of a terminal loss, or undefined while recovery is possible. WebKit can
   * report a closed handle briefly during a first navigation. A handshake gets its
   * own grace from the later of the first loss and the answer. Fallback has no deadline.
   */
  unusable(now: number): number | undefined {
    this.unusableAt ??= now
    const elapsed = now - this.unusableAt
    if (this.fallbackPending) return
    if (this.navigatedAt !== undefined && elapsed < RENAVIGATE_MS) return
    if (
      this.answeredAt !== undefined &&
      now - Math.max(this.unusableAt, this.answeredAt) < RENAVIGATE_MS
    )
      return
    return elapsed
  }

  /** Judge when the loss began, including time spent waiting for recovery. */
  lossCode(now: number, aside: boolean): 'popup-unsupported' | 'popup-unavailable' {
    const immediate = (this.unusableAt ?? now) - this.launch.createdAt < LAUNCH_MS
    return immediate &&
      this.launch.keepsOpener &&
      !this.loaded &&
      !aside &&
      !this.hidden &&
      !this.blurred
      ? 'popup-unsupported'
      : 'popup-unavailable'
  }

  /** Revisit a return or a missed launch when a pending fallback gives up. */
  unsupported(
    event: LaunchCheck,
    popup: WindowStatus,
    { visible, connected }: { visible: boolean; connected: boolean },
  ): boolean {
    if (this.loaded) return false
    const anchorPending = this.launch.activatedAnchor && !popup.opened
    if (event === 'return' && (this.navigatedAt !== undefined || anchorPending))
      this.returned = true
    if (event === 'deadline') this.due = true
    if (this.fallbackPending) return false

    if (event !== 'deadline' && this.returnedWithoutLoad(popup, anchorPending)) return true

    // A modified activation may intentionally open a background tab. An activated
    // anchor must hide the page, whereas a scripted window may just take focus.
    if (event === 'return' || !this.due || this.hidden || popup.aside || !visible) return false
    return anchorPending || (this.launch.keepsOpener && !this.blurred && !connected && popup.unseen)
  }

  /** A return with no document loaded can mean another app took the navigation. */
  private returnedWithoutLoad(popup: WindowStatus, anchorPending: boolean): boolean {
    if (!this.returned || !this.launch.keepsOpener) return false
    return anchorPending || (this.navigatedAt !== undefined && popup.direct)
  }
}
