/**
 * POO-437 — the client-timing upload sink (the per-turn `turn_timing`
 * records), deliberately independent of the client-error mirror
 * (`apps/electron/src/main/error-event-sink.ts`, POL-358 — the file whose
 * name this module previously shared, hence `timing-sink.ts`): the two
 * queues, their caps and their budgets share nothing. The error endpoint
 * groups by error signature and rate-limits per signature — the wrong home
 * for routine statistics — so timings go to their own lightweight endpoint
 * (`CLIENT_TIMINGS_PATH`, 202 `{ accepted, rejected }`).
 *
 * The product decision folds timings into the existing "错误报告" switch (no
 * new setting): while the switch is off, `recordTurnTiming` writes NOTHING to
 * the diagnostic log and queues NOTHING — the record is not even produced.
 * The mirror channel follows the same configured-ness as the error sink: it
 * is inert until `initTimingSink` runs (the Electron wiring inside
 * `initErrorReporting` injects the toggle, the read-only admin URL loader and
 * the packaged-build signal), and a dev build never sends.
 *
 * Bounds (POO-437 plan):
 * - at most 120 records per device per hour, the rest dropped;
 * - queue cap 50, oldest dropped on overflow;
 * - a 404 from the endpoint (an admin that predates it) backs off for one
 *   hour: everything queued is dropped and nothing is queued during the
 *   backoff — after it expires the next turn's record flows again;
 * - any other failure (network, timeout, 5xx) drops the batch and never
 *   retries — no retry storm, and failures are silent (no diagnostic record):
 *   timings are best-effort statistics, and the error-sink failure families
 *   must not be taught to mirror them.
 *
 * Everything here is synchronous and silent at enqueue: a send path must
 * never wait on, or fail because of, its timing record.
 */
import { AdminClient } from '../admin/client.ts'
import { CLIENT_TIMINGS_PATH, type ClientTimingRecord, type ClientTimingsReceipt } from '../admin/types.ts'
import { getAdminUrl, getErrorReportingEnabled } from '../config/storage.ts'
import { normalizeTurnTimingRecord, writeDiagEvent, type TurnTimingRecord } from './diag-log.ts'

/** Per device per hour; the rest are dropped (POO-437 plan). */
export const CLIENT_TIMINGS_MAX_PER_HOUR = 120
/** How long one hourly window lasts. */
const TIMING_HOUR_MS = 60 * 60 * 1000
/** Queue cap; the oldest record leaves first on overflow. */
export const CLIENT_TIMINGS_QUEUE_LIMIT = 50
/** A queue this long flushes at once instead of waiting for the timer. */
export const CLIENT_TIMINGS_FLUSH_AT = 10
/** How long a non-empty queue waits before flushing anyway. */
export const CLIENT_TIMINGS_FLUSH_INTERVAL_MS = 10_000
/** One admin request carries at most this many records (contract: 1..50). */
export const CLIENT_TIMINGS_MAX_PER_REQUEST = 50
/** Backoff after the endpoint answered 404 (older backend without the route). */
export const CLIENT_TIMINGS_NOT_FOUND_BACKOFF_MS = 60 * 60 * 1000
/** A background timings upload waits less than the feedback package's 30 s. */
const DEFAULT_TIMING_REQUEST_TIMEOUT_MS = 15_000

/** The "错误报告" toggle, read live at record/enqueue and flush time. */
export type IsTimingReportingEnabled = () => boolean
/** The same admin URL the one-click feedback flow resolves. */
export type ResolveTimingAdminUrl = () => string | undefined | null
/**
 * Whether this is a packaged (production) build — the same signal the error
 * sink uses (POO-343 review P3): a dev build must not send its timings to the
 * bundled production admin URL. The default answers "packaged" so unit tests
 * behave as the production wiring does; the real signal comes from
 * `initTimingSink` via the Electron wiring.
 */
export type IsTimingPackagedBuild = () => boolean
/** The POST itself; the default goes through `AdminClient.submitClientTimings`. */
export type SubmitTimingRecords = (adminUrl: string, records: readonly ClientTimingRecord[]) => Promise<ClientTimingsReceipt>

export interface TimingSinkPorts {
  isReportingEnabled: IsTimingReportingEnabled
  resolveAdminUrl: ResolveTimingAdminUrl
  isPackagedBuild: IsTimingPackagedBuild
  /** Injectable clock for the hourly window and the 404 backoff (tests). */
  now: () => number
  submitClientTimings: SubmitTimingRecords
}

const defaultPorts: TimingSinkPorts = {
  // The real gate is injected by the Electron wiring; without an injection
  // (server-core in tests) the persisted config value is the same source the
  // settings toggle writes through.
  isReportingEnabled: () => getErrorReportingEnabled(),
  resolveAdminUrl: () => getAdminUrl(),
  isPackagedBuild: () => true,
  now: () => Date.now(),
  async submitClientTimings(adminUrl, records) {
    const client = new AdminClient(adminUrl, { requestTimeoutMs: DEFAULT_TIMING_REQUEST_TIMEOUT_MS })
    return await client.submitClientTimings(records)
  },
}

/** Whether the sink was initialized by the Electron wiring. */
let timingSinkInitialized = false
let timingPorts: TimingSinkPorts = defaultPorts
/** The validated records waiting for the next flush. */
let timingQueue: TurnTimingRecord[] = []
/** Per-device hourly window: window start (ms epoch) and records seen. */
let timingHourly: { windowStart: number; count: number } = { windowStart: 0, count: 0 }
let timingFlushTimer: ReturnType<typeof setTimeout> | undefined
let timingFlushing = false
/** Until this epoch ms, a 404 answered the endpoint — queue and send nothing. */
let timingBackoffUntil = 0

/**
 * Inject the live gates. Called from `initErrorReporting` (the same place the
 * error mirror is wired), so the timings channel rides the same
 * configured-ness: without the call the sink stays inert and only the LOCAL
 * diagnostic log receives records.
 */
export function initTimingSink(overrides: Partial<TimingSinkPorts> = {}): void {
  timingPorts = { ...defaultPorts, ...overrides } as TimingSinkPorts
  timingSinkInitialized = true
}

/** Drop everything queued and disarm the timer (the toggle-off flush path). */
export function clearTimingQueue(): void {
  timingQueue = []
  if (timingFlushTimer !== undefined) {
    clearTimeout(timingFlushTimer)
    timingFlushTimer = undefined
  }
}

/** Test seam: forget the queue, the timers, the window and the backoff. */
export function resetTimingSinkForTests(initialized = false, overrides: Partial<TimingSinkPorts> = {}): void {
  clearTimingQueue()
  timingHourly = { windowStart: 0, count: 0 }
  timingFlushing = false
  timingBackoffUntil = 0
  timingSinkInitialized = initialized
  timingPorts = { ...defaultPorts, ...overrides }
}

/** Test seam: how many records are queued right now. */
export function getTimingQueueLengthForTests(): number {
  return timingQueue.length
}

/** Test seam: how many records the current hourly window has consumed. */
export function getTimingHourlyCountForTests(): number {
  return timingHourly.count
}

function normalizeTimingAdminUrl(value: string | undefined | null): string | null {
  const normalized = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  return normalized || null
}

/**
 * The ONE entry point for the send paths: gate on the switch, validate the
 * record against the numbers-and-enums whitelist, write exactly one
 * `turn_timing` diagnostic record (the local log), and queue it for upload.
 *
 * - Switch off → nothing recorded and nothing sent (the record is never
 *   produced, exactly as the product decision folds timings into the
 *   "错误报告" switch).
 * - Any field off-contract → the WHOLE record is discarded: never written,
 *   never sent, never partially.
 * - Never throws: a send path must not fail because of its timing record.
 */
export function recordTurnTiming(input: unknown): void {
  try {
    if (!timingPorts.isReportingEnabled()) return
    const record = normalizeTurnTimingRecord(input)
    if (!record) return
    writeDiagEvent({ event: 'turn_timing', ...record })
    enqueueTimingEvent(record)
  } catch {
    // Timing must never break the turn that produced it.
  }
}

/**
 * Queue one ALREADY-VALIDATED record for upload. Re-validates at the wire
 * boundary (fail closed), applies the hourly and queue caps, and stays
 * silent. Inert until `initTimingSink` ran (only the local diag log gets
 * records then), on dev builds, while the switch is off and during the 404
 * backoff.
 */
export function enqueueTimingEvent(record: TurnTimingRecord): void {
  if (!timingSinkInitialized || !timingPorts.isPackagedBuild()) return
  try {
    if (normalizeTurnTimingRecord(record) === null) return
    if (!timingPorts.isReportingEnabled()) return
    const now = timingPorts.now()
    // A 404 proved the endpoint is not there yet: nothing is queued during
    // the backoff (the queue would only age), records are dropped instead.
    if (now < timingBackoffUntil) return
    if (!timingHourly.windowStart || now - timingHourly.windowStart >= TIMING_HOUR_MS) {
      timingHourly = { windowStart: now, count: 0 }
    }
    if (timingHourly.count >= CLIENT_TIMINGS_MAX_PER_HOUR) return
    timingHourly.count += 1

    timingQueue.push(record)
    if (timingQueue.length > CLIENT_TIMINGS_QUEUE_LIMIT) timingQueue.shift()
    if (timingQueue.length >= CLIENT_TIMINGS_FLUSH_AT) void flushTimingQueue()
    else armTimingFlushTimer()
  } catch {
    // A mirror failure must never break the turn that produced the record.
  }
}

function armTimingFlushTimer(): void {
  if (timingFlushTimer !== undefined || timingQueue.length === 0) return
  timingFlushTimer = setTimeout(() => {
    timingFlushTimer = undefined
    void flushTimingQueue()
  }, CLIENT_TIMINGS_FLUSH_INTERVAL_MS)
  // A background timer must never keep the process alive past quit.
  timingFlushTimer.unref?.()
}

/**
 * Send the queued records. Never throws, never retries a refused batch: any
 * failure drops the batch. A 404 additionally backs the whole sink off for
 * one hour (older admin without the endpoint) with nothing queued meanwhile.
 * While the switch is off the queue is dropped instead of sent, matching the
 * error sink's toggle-off behavior: already-recorded-but-unsent timings never
 * leave the machine.
 */
export async function flushTimingQueue(): Promise<void> {
  if (timingFlushing || !timingSinkInitialized || !timingPorts.isPackagedBuild()) return
  timingFlushing = true
  try {
    if (!timingPorts.isReportingEnabled()) {
      clearTimingQueue()
      return
    }
    if (timingPorts.now() < timingBackoffUntil) return
    while (timingQueue.length > 0) {
      // Re-checked per batch: a switch turned off mid-flush drops what is
      // still queued instead of sending it (the same decision the error sink
      // makes for already-mirrored-but-unsent events).
      if (!timingPorts.isReportingEnabled()) {
        clearTimingQueue()
        return
      }
      const batch = timingQueue.splice(0, Math.min(CLIENT_TIMINGS_MAX_PER_REQUEST, timingQueue.length))
      let adminUrl: string | null = null
      try {
        adminUrl = normalizeTimingAdminUrl(timingPorts.resolveAdminUrl())
      } catch {
        adminUrl = null
      }
      if (adminUrl === null) {
        // Went inert (or the config cannot be read yet): the batch is dropped,
        // never retried — the next turn's record re-arms the sink.
        continue
      }
      try {
        // The 202 receipt counts records the server refused. They are lost
        // too (never retried), but not invisible: one counts-only local diag
        // record (mergeable, never retried) makes a client/admin contract
        // drift visible on the machine that produced the refused records.
        const receipt = await timingPorts.submitClientTimings(adminUrl, batch)
        if (receipt.rejected > 0) {
          writeDiagEvent({ event: 'timing_upload_rejected', accepted: receipt.accepted, rejected: receipt.rejected })
        }
      } catch (error) {
        const status = (error as { status?: unknown } | null)?.status
        if (status === 404) {
          // Older backend: drop everything queued, back off one hour, surface
          // nothing. After the backoff the next turn's record flows again.
          clearTimingQueue()
          timingBackoffUntil = timingPorts.now() + CLIENT_TIMINGS_NOT_FOUND_BACKOFF_MS
          return
        }
        // Any other failure (network, timeout, 5xx): the batch is dropped,
        // never retried, silent — no retry storm.
      }
    }
  } finally {
    timingFlushing = false
    armTimingFlushTimer()
  }
}
