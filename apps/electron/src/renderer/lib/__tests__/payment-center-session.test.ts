/** POO-259 U5: pure payment-center session probe logic — probe script
 * classification (expired meta / test id / bare-handoff-after-landing rule),
 * the 0/300/1000ms post-stop-loading schedule, and the renewal budget
 * (single-flight, ≥3s gap, at most ONE renewal per activation segment, stop
 * after a failed renewal; an `ok` landing refills the allowance but never
 * re-arms the segment). All timer/clock behavior driven through
 * the injectable PaymentCenterTimerPort — no real timers here. */
import { describe, expect, it } from 'bun:test'
import {
  PAYMENT_CENTER_HANDOFF_PATH,
  PAYMENT_CENTER_PROBE_DELAYS_MS,
  PAYMENT_CENTER_PROBE_SCRIPT,
  PAYMENT_SESSION_ENTRY_TESTID,
  PAYMENT_SESSION_STATE_META,
  PaymentCenterProbeSchedule,
  PaymentCenterRenewBudget,
  classifyPaymentCenterProbe,
  classifyPaymentCenterProbeResult,
  isBarePaymentHandoffPath,
  parsePaymentCenterProbeSnapshot,
  type PaymentCenterTimerPort,
} from '../payment-center-session'

/** Evaluates the guest probe script against a fake document/location pair —
 * same contract as `webview.executeJavaScript(PAYMENT_CENTER_PROBE_SCRIPT)`. */
function runProbeScript(document: unknown, location: unknown): unknown {
  const fn = new Function('document', 'location', `return ${PAYMENT_CENTER_PROBE_SCRIPT}`)
  return fn(document, location)
}

function fakeDocument(opts: { metaContent?: string; entryTestId?: boolean }) {
  const meta = opts.metaContent === undefined ? null : {
    getAttribute: (name: string) => (name === 'content' ? opts.metaContent ?? null : null),
  }
  const entry = opts.entryTestId ? { nodeType: 1 } : null
  return {
    querySelector(selector: string) {
      if (selector === `meta[name="${PAYMENT_SESSION_STATE_META}"]`) return meta
      if (selector === `[data-testid="${PAYMENT_SESSION_ENTRY_TESTID}"]`) return entry
      return null
    },
  }
}

const consumptionLocation = { pathname: '/pay/ps-1/credits/consumption', hash: '' }
const handoffLocation = { pathname: PAYMENT_CENTER_HANDOFF_PATH, hash: '' }
const handoffWithTicket = { pathname: PAYMENT_CENTER_HANDOFF_PATH, hash: '#ticket=' + 'A'.repeat(43) }

/** Controllable clock + timer queue for the schedule/budget tests. */
function manualTimers(startAt = 10_000) {
  let clock = startAt
  let seq = 0
  const pending: { id: number; at: number; handler: () => void }[] = []
  const port: PaymentCenterTimerPort = {
    setTimer(handler, timeoutMs) {
      const id = ++seq
      pending.push({ id, at: clock + timeoutMs, handler })
      return id
    },
    clearTimer(handle) {
      const index = pending.findIndex((timer) => timer.id === handle)
      if (index >= 0) pending.splice(index, 1)
    },
    now: () => clock,
  }
  return {
    port,
    advance(ms: number) {
      clock += ms
      const due = pending.filter((timer) => timer.at <= clock)
      for (const timer of due) {
        const index = pending.findIndex((candidate) => candidate.id === timer.id)
        if (index >= 0) pending.splice(index, 1)
        timer.handler()
      }
    },
    pendingCount: () => pending.length,
    /** Remaining delays relative to the current clock, in scheduling order. */
    pendingDelays: () => pending.map((timer) => timer.at - clock),
  }
}

describe('payment center probe script', () => {
  it('reports expired when the session-state meta says expired', () => {
    const raw = runProbeScript(fakeDocument({ metaContent: 'expired' }), consumptionLocation)
    expect(raw).toEqual({ expired: true, path: '/pay/ps-1/credits/consumption', hash: '' })
  })

  it('reports the fallback test id as expired even without the meta', () => {
    const raw = runProbeScript(fakeDocument({ entryTestId: true }), consumptionLocation)
    expect(raw).toEqual({ expired: true, path: '/pay/ps-1/credits/consumption', hash: '' })
  })

  it('reports healthy when neither marker is present', () => {
    const raw = runProbeScript(fakeDocument({}), consumptionLocation)
    expect(raw).toEqual({ expired: false, path: '/pay/ps-1/credits/consumption', hash: '' })
  })

  it('does not treat a non-expired meta value as expired', () => {
    const raw = runProbeScript(fakeDocument({ metaContent: 'ok' }), consumptionLocation)
    expect(parsePaymentCenterProbeSnapshot(raw)?.expired).toBe(false)
  })

  it('passes the handoff path and hash through for the bare-handoff rule', () => {
    const withTicket = runProbeScript(fakeDocument({}), handoffWithTicket) as { path: string, hash: string }
    expect(withTicket.path).toBe(PAYMENT_CENTER_HANDOFF_PATH)
    expect(withTicket.hash).toBe(handoffWithTicket.hash)
  })

  it('never flags expired when the guest DOM read throws', () => {
    const throwingDocument = { querySelector: () => { throw new Error('torn down') } }
    const raw = runProbeScript(throwingDocument, consumptionLocation) as { expired: boolean }
    expect(raw.expired).toBe(false)
  })
})

describe('probe snapshot parsing and classification', () => {
  it('rejects host-untrusted shapes as unknown', () => {
    expect(parsePaymentCenterProbeSnapshot(undefined)).toBeNull()
    expect(parsePaymentCenterProbeSnapshot(null)).toBeNull()
    expect(parsePaymentCenterProbeSnapshot('expired')).toBeNull()
    expect(parsePaymentCenterProbeSnapshot({ expired: 'yes', path: '/', hash: '' })).toBeNull()
    expect(parsePaymentCenterProbeSnapshot({ expired: true, path: 7, hash: '' })).toBeNull()
    expect(classifyPaymentCenterProbeResult(undefined, false)).toBe('unknown')
    expect(classifyPaymentCenterProbeResult({ expired: true }, true)).toBe('unknown')
  })

  it('classifies the explicit markers as expired regardless of landing state', () => {
    expect(classifyPaymentCenterProbe({ expired: true, path: consumptionLocation.pathname, hash: '' }, false)).toBe('expired')
    expect(classifyPaymentCenterProbe({ expired: true, path: consumptionLocation.pathname, hash: '' }, true)).toBe('expired')
  })

  it('classifies healthy consumption pages as ok', () => {
    const snapshot = { expired: false, path: consumptionLocation.pathname, hash: '' }
    expect(classifyPaymentCenterProbe(snapshot, false)).toBe('ok')
    expect(classifyPaymentCenterProbe(snapshot, true)).toBe('ok')
  })

  it('applies the bare-handoff rule only after a successful landing', () => {
    const bare = { expired: false, path: PAYMENT_CENTER_HANDOFF_PATH, hash: '' }
    expect(classifyPaymentCenterProbe(bare, false)).toBe('ok')
    expect(classifyPaymentCenterProbe(bare, true)).toBe('expired')
    const withHash = { expired: false, path: PAYMENT_CENTER_HANDOFF_PATH, hash: handoffWithTicket.hash }
    expect(isBarePaymentHandoffPath(withHash.path, withHash.hash)).toBe(false)
    expect(classifyPaymentCenterProbe(withHash, true)).toBe('ok')
  })
})

describe('probe schedule', () => {
  it('samples three times after stop-loading at 0/300/1000ms', () => {
    const timers = manualTimers()
    let probes = 0
    const schedule = new PaymentCenterProbeSchedule(() => { probes += 1 }, timers.port)
    schedule.scheduleAfterStopLoading()
    expect(timers.pendingDelays()).toEqual([...PAYMENT_CENTER_PROBE_DELAYS_MS])
    timers.advance(1001)
    expect(probes).toBe(PAYMENT_CENTER_PROBE_DELAYS_MS.length)
    expect(timers.pendingCount()).toBe(0)
    schedule.cancel()
  })

  it('replaces pending samples when a new stop-loading arrives', () => {
    const timers = manualTimers()
    let probes = 0
    const schedule = new PaymentCenterProbeSchedule(() => { probes += 1 }, timers.port)
    schedule.scheduleAfterStopLoading()
    timers.advance(150) // first schedule partially consumed (0ms fired, 300/1000 pending)
    expect(probes).toBe(1)
    schedule.scheduleAfterStopLoading() // reload → only the fresh trio may fire
    timers.advance(1001)
    expect(probes).toBe(1 + PAYMENT_CENTER_PROBE_DELAYS_MS.length)
    expect(timers.pendingCount()).toBe(0)
    schedule.cancel()
  })

  it('cancel drops all pending samples', () => {
    const timers = manualTimers()
    let probes = 0
    const schedule = new PaymentCenterProbeSchedule(() => { probes += 1 }, timers.port)
    schedule.scheduleAfterStopLoading()
    schedule.cancel()
    timers.advance(1001)
    expect(probes).toBe(0)
    expect(timers.pendingCount()).toBe(0)
  })
})

describe('renewal budget', () => {
  it('allows the first renewal and spends the single allowance', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    expect(budget.shouldRenew()).toBe(true)
    let attempts = 0
    const completed = await budget.run(async () => { attempts += 1; return true })
    expect(completed).toBe(true)
    expect(attempts).toBe(1)
    expect(budget.shouldRenew()).toBe(false)
    // A later expiry in the same period cannot renew even after the attempt settled.
    timers.advance(5000)
    expect(budget.shouldRenew()).toBe(false)
    const denied = await budget.run(async () => true)
    expect(denied).toBe(false)
    expect(attempts).toBe(1)
  })

  it('is single-flight: concurrent expiries share one attempt', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    let attempts = 0
    let release!: (ok: boolean) => void
    const gate = new Promise<boolean>((resolve) => { release = resolve })
    const first = budget.run(async () => { attempts += 1; return gate })
    const second = budget.run(async () => { attempts += 1; return true })
    expect(attempts).toBe(1)
    expect(second).toBe(first)
    release(true)
    expect(await first).toBe(true)
    expect(attempts).toBe(1)
  })

  it('a completed renewal is bound to the segment: an ok refill never re-arms it', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    await budget.run(async () => true) // attempt #1 at t=10000
    // The guest really lands → budget refilled, but the segment has already
    // spent its single renewal: even ≥3s later there is no second renewal
    // (the handoff page probes `ok` while still expired — the refill must
    // not re-open the loop).
    budget.reset()
    timers.advance(3300)
    expect(budget.shouldRenew()).toBe(false)
    const denied = await budget.run(async () => true)
    expect(denied).toBe(false)
    // Only the next activation segment re-arms (the ≥3s gap clock survives).
    budget.beginSegment()
    expect(budget.shouldRenew()).toBe(true)
    expect(await budget.run(async () => true)).toBe(true)
  })

  it('stops after a renewal that leaves the session still expired', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    const completed = await budget.run(async () => false)
    expect(completed).toBe(false)
    expect(budget.shouldRenew()).toBe(false)
    timers.advance(60_000)
    expect(budget.shouldRenew()).toBe(false)
    // Only the next activation segment / manual reload refills it.
    budget.beginSegment()
    expect(budget.shouldRenew()).toBe(true)
  })

  it('stops when the renewal attempt throws, and only a manual reload re-arms', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    const completed = await budget.run(async () => { throw new Error('handoff rejected') })
    expect(completed).toBe(false)
    expect(budget.shouldRenew()).toBe(false)
    timers.advance(60_000)
    expect(budget.shouldRenew()).toBe(false)
    budget.reset() // a landing may refill the allowance, never the segment
    expect(budget.shouldRenew()).toBe(false)
    budget.resetAfterManualReload() // explicit user retry re-arms immediately
    expect(budget.shouldRenew()).toBe(true)
  })

  it('an ok refill after a failed renewal stays bound to the segment; manual reload re-arms', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    await budget.run(async () => false) // attempt failed at t=10000
    expect(budget.shouldRenew()).toBe(false)
    budget.reset() // probe ok — refills allowance + failed stop…
    timers.advance(3300)
    expect(budget.shouldRenew()).toBe(false) // …but the segment stays spent
    budget.resetAfterManualReload() // explicit user retry re-arms immediately
    expect(budget.shouldRenew()).toBe(true)
    expect(await budget.run(async () => true)).toBe(true)
  })

  it('manual reload lifts the gap so the next probe may renew immediately', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    await budget.run(async () => false) // failed renewal at t=10000 → blocked
    expect(budget.shouldRenew()).toBe(false)
    budget.resetAfterManualReload()
    expect(budget.shouldRenew()).toBe(true)
    expect(await budget.run(async () => true)).toBe(true)
  })

  it('denies renewals while the gap clock is fresh after beginSegment', async () => {
    const timers = manualTimers()
    const budget = new PaymentCenterRenewBudget(timers.port)
    await budget.run(async () => true) // t=10000
    budget.beginSegment() // immediate re-activation at t=10000
    expect(budget.shouldRenew()).toBe(false)
    timers.advance(3000)
    expect(budget.shouldRenew()).toBe(true)
  })
})
