/**
 * POO-259: payment center session probe — the pure, unit-testable half of
 * PaymentCenterView. Three pieces live here:
 *
 * 1. The probe SCRIPT string, executed inside the payment guest via
 *    `webview.executeJavaScript`. It must never import renderer modules (it
 *    runs in the guest world) and must return only serializable data — the
 *    host never trusts guest DOM beyond this snapshot.
 * 2. The probe SCHEDULE: three samples (0/300/1000ms) after
 *    `did-stop-loading`, plus one probe per `did-navigate` /
 *    `did-navigate-in-page` and one per tab activation (the view calls those
 *    directly; this module owns the timed sample trio).
 * 3. The RENEW BUDGET: single-flight, ≥3s between attempts, and at most ONE
 *    renewal per activation segment — a completed renewal spends the segment
 *    for good; only the next activation or a manual reload re-arms it (a
 *    successful landing refills the allowance but never re-arms the
 *    segment). A renewal that leaves the session still expired is
 *    additionally hard-stopped. Timer/clock ports are injectable so tests
 *    drive the schedule deterministically.
 */

/** Marker meta the login card renders when the payment session is expired (POL-308). */
export const PAYMENT_SESSION_STATE_META = 'polo-session-state'
/** Test id the payment login card keeps for the redeem entry. */
export const PAYMENT_SESSION_ENTRY_TESTID = 'payment-session-entry'
/** The bare handoff landing path; back here without a hash after having landed = expired. */
export const PAYMENT_CENTER_HANDOFF_PATH = '/pay/handoff'

/**
 * Executed in the guest via `webview.executeJavaScript`. Returns a
 * serializable snapshot — NEVER a live DOM node. Expired when the login card
 * rendered its `polo-session-state=expired` meta OR its
 * `payment-session-entry` test id (the meta only exists since POL-308; the
 * test id is the pre-POL-308 fallback).
 */
export const PAYMENT_CENTER_PROBE_SCRIPT = `(() => {
  let expired = false
  try {
    const meta = document.querySelector('meta[name="${PAYMENT_SESSION_STATE_META}"]')
    if (meta && meta.getAttribute('content') === 'expired') expired = true
    if (!expired && document.querySelector('[data-testid="${PAYMENT_SESSION_ENTRY_TESTID}"]')) expired = true
  } catch { expired = false }
  return { expired, path: String(location.pathname || ''), hash: String(location.hash || '') }
})()`

/** Serializable guest snapshot the probe script returns. */
export interface PaymentCenterProbeSnapshot {
  expired: boolean
  path: string
  hash: string
}

export type PaymentCenterSessionState = 'expired' | 'ok' | 'unknown'

/** Guest data is host-untrusted: only the exact shape is accepted, everything else is `unknown` (never `expired`). */
export function parsePaymentCenterProbeSnapshot(raw: unknown): PaymentCenterProbeSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.expired !== 'boolean') return null
  if (typeof candidate.path !== 'string' || typeof candidate.hash !== 'string') return null
  return { expired: candidate.expired, path: candidate.path, hash: candidate.hash }
}

/** After a successful landing, being back on the bare `/pay/handoff` path (no hash) counts as expired. */
export function isBarePaymentHandoffPath(path: string, hash: string): boolean {
  return path === PAYMENT_CENTER_HANDOFF_PATH && hash === ''
}

/**
 * Classifies one probe snapshot. `landedOnce` = the tab has shown the real
 * payment page at least once (host-tracked); the bare-handoff rule only
 * applies after that, so the initial handoff landing (same path, with its
 * `#ticket` hash or pre-redirect state) is never mistaken for an expiry.
 */
export function classifyPaymentCenterProbe(
  snapshot: PaymentCenterProbeSnapshot | null,
  landedOnce: boolean,
): PaymentCenterSessionState {
  if (!snapshot) return 'unknown'
  if (snapshot.expired) return 'expired'
  if (landedOnce && isBarePaymentHandoffPath(snapshot.path, snapshot.hash)) return 'expired'
  return 'ok'
}

/**
 * Full classification of one `executeJavaScript` outcome. A thrown/missing
 * probe (navigation in flight, guest torn down) is `unknown` — never expired,
 * so a flaky probe can never trigger a renewal.
 */
export function classifyPaymentCenterProbeResult(raw: unknown, landedOnce: boolean): PaymentCenterSessionState {
  return classifyPaymentCenterProbe(parsePaymentCenterProbeSnapshot(raw), landedOnce)
}

/** Post-`did-stop-loading` sample delays (ms). */
export const PAYMENT_CENTER_PROBE_DELAYS_MS = [0, 300, 1000] as const

/** Minimum spacing between two renewal attempts (ms). */
export const PAYMENT_CENTER_RENEW_MIN_INTERVAL_MS = 3000

/** Injectable time port so tests drive the schedule and budget deterministically. */
export interface PaymentCenterTimerPort {
  setTimer(handler: () => void, timeoutMs: number): unknown
  clearTimer(handle: unknown): void
  now(): number
}

export const realPaymentCenterTimerPort: PaymentCenterTimerPort = {
  setTimer: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
}

/**
 * The timed probe schedule: (re)sampling 0/300/1000ms after every
 * `did-stop-loading`. A newer stop cancels the previous pending samples so a
 * quick load→reload never probes a torn-down guest.
 */
export class PaymentCenterProbeSchedule {
  private handles: unknown[] = []

  constructor(
    private readonly probe: () => void,
    private readonly timers: PaymentCenterTimerPort = realPaymentCenterTimerPort,
  ) {}

  scheduleAfterStopLoading(): void {
    this.cancel()
    for (const delayMs of PAYMENT_CENTER_PROBE_DELAYS_MS) {
      this.handles.push(this.timers.setTimer(this.probe, delayMs))
    }
  }

  cancel(): void {
    for (const handle of this.handles) this.timers.clearTimer(handle)
    this.handles = []
  }
}

/**
 * The renewal budget. Enforces the plan's 续期限频 rule: single-flight
 * (concurrent expiries share one attempt), ≥3s between attempts (the gap
 * clock is NOT refilled — back-to-back expiries after a landing still wait),
 * and AT MOST ONE renewal per activation segment: a completed `run()` sets
 * the segment flag and every further attempt in the segment is denied, no
 * matter what the guest probes answer afterwards — the handoff page probes
 * `ok` even while the session is still expired, so an `ok` landing must not
 * re-arm the segment. "Still expired after a renewal → stop" is enforced by
 * that same segment flag: with no real landing (and no new activation or
 * manual reload) nothing clears it, so the session stays stopped. Only
 * `beginSegment()` / `resetAfterManualReload()` clear the flag;
 * `blockedAfterFailedRenewal` additionally records an attempt that itself
 * FAILED (returned false or threw) and is cleared earlier, by `reset()`.
 */
export class PaymentCenterRenewBudget {
  private allowanceUsed = false
  private renewedThisSegment = false
  private blockedAfterFailedRenewal = false
  private lastAttemptAt = 0
  private inFlight: Promise<boolean> | null = null

  constructor(
    private readonly timers: PaymentCenterTimerPort = realPaymentCenterTimerPort,
    private readonly minIntervalMs: number = PAYMENT_CENTER_RENEW_MIN_INTERVAL_MS,
  ) {}

  /** True when a renewal attempt may start right now. */
  shouldRenew(): boolean {
    if (this.renewedThisSegment) return false
    if (this.blockedAfterFailedRenewal) return false
    if (this.allowanceUsed) return false
    if (this.inFlight) return false
    return this.timers.now() - this.lastAttemptAt >= this.minIntervalMs
  }

  /**
   * Runs the renewal single-flight: concurrent callers during an attempt
   * share its result instead of minting a second ticket. `attempt` resolves
   * true when the renewal flow completed (fresh entry mounted); false/throw
   * marks the renewal failed → hard-stopped until the next activation
   * segment or manual reload. Either way the segment's single renewal is
   * spent once the attempt settles.
   */
  run(attempt: () => Promise<boolean>): Promise<boolean> {
    if (this.inFlight) return this.inFlight
    if (!this.shouldRenew()) return Promise.resolve(false)
    this.allowanceUsed = true
    this.lastAttemptAt = this.timers.now()
    const flight = (async () => {
      let completed = false
      try {
        completed = await attempt()
      } catch {
        completed = false
      }
      // Segment bound: ONE renewal per activation segment, regardless of the
      // outcome and regardless of later `ok` probes (the handoff page never
      // carries the expired marker, so it answers `ok` while still expired).
      this.renewedThisSegment = true
      if (!completed) this.blockedAfterFailedRenewal = true
      return completed
    })()
    this.inFlight = flight
    void flight.then(() => {
      if (this.inFlight === flight) this.inFlight = null
    })
    return flight
  }

  /**
   * Refills the budget after a successful landing (`ok` probe on a real
   * payment page). The ≥3s gap clock is deliberately kept, and the segment's
   * renewal flag survives — a landing can refill the allowance but never
   * re-arm the segment's single renewal.
   */
  reset(): void {
    this.allowanceUsed = false
    this.blockedAfterFailedRenewal = false
  }

  /** Starts a new activation segment: clears `reset()` plus the segment's renewal flag. */
  beginSegment(): void {
    this.reset()
    this.renewedThisSegment = false
  }

  /**
   * Manual reload (the tab's reload control): an explicit user retry, not an
   * automatic loop — clears the allowance, the failed-renewal stop, the
   * segment's renewal flag AND the gap clock, so the next probe may renew
   * immediately.
   */
  resetAfterManualReload(): void {
    this.reset()
    this.renewedThisSegment = false
    this.lastAttemptAt = 0
  }
}
