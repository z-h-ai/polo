import type {
  ProjectAutomation,
  ProjectAutomationWithRecords,
  AppendAutomationRunRecordInput,
} from '@polo-ai/shared/admin/project-automations-contract'
import { getRuntimeActiveProductSpaceScope } from '../runtime/product-space-executions'
import { pmListProjects, pmListProductSpacesR3 } from '../project-members/service'
import type { ProjectAutomationNotificationEvent } from '../sessions'
import type { ProjectAutomationsAdmin } from './admin-client'

/**
 * POO-496 PA-CORE-b — the project automation scheduler (plan.md D2–D6).
 *
 * Owns everything that turns a stored project automation DEFINITION into
 * actual runs on the creator's machine:
 * - definition refresh (listProjectAutomations over the signed-in account's
 *   projects, 60 s cycle);
 * - minute tick that evaluates `scheduled` tasks against the Asia/Shanghai
 *   wall clock (fixed UTC+8 — the contract stores HH:mm wall times, v1 has
 *   no per-task timezone UI);
 * - cross-start catch-up (D4): the most recent missed occurrence is claimed
 *   as a makeup run; older missed occurrences since the last record each get
 *   one `skipped` record 「电脑没开机，没做」 (capped, see MAX_SKIP_BACKFILL);
 * - the D3 run lock: every run claims its occurrence on the server first —
 *   `claimed: false` means another device holds it or the occurrence already
 *   has a record, so this machine skips without writing;
 * - trigger evaluation (D5, POO-503): `labelAdd` / `sessionStatus` automations
 *   whose project matches the session, fired by the SessionManager ONLY at the
 *   points where a session's in-memory labels/status actually CHANGE (never
 *   from the raw file-watch funnel — one atomic write fires fs.watch 2+ times,
 *   and every later header rewrite would re-fire a level-triggered match);
 *   sessions an automation initiated never serve as a trigger source;
 * - failure retries (D6): a failed run is retried twice in-process (1 m,
 *   then 5 m) with the SAME occurrence — each attempt appends its own
 *   record, and the server recomputes the consecutive-failure auto-pause on
 *   every writeback, so no client-side pause state exists here;
 * - result writeback: the SessionManager reports the settled turn outcome
 *   through `onRunSettled` (correlated by `triggeredBy.automationRunId`).
 *
 * POO-499 (PA-NOTIFY) — automation events for the bell. Run sessions are
 * HIDDEN (POO-498 S1-a), so `fireReminderEvent` never covers them; this
 * scheduler reports three non-spammy FACTS through the `onAutomationEvent`
 * runtime hook (the host owns the reminder decision, same contract as
 * session reminders):
 * - 'runFailed' — an occurrence's FINAL failure only (the settled failure
 *   after retries are exhausted, or a pre-run failure on a path that
 *   schedules no retry); retry intermediate states stay silent;
 * - 'paused' — the consecutive-failures auto-pause, once per task (deduped
 *   per process in `pausedNotified`, reset when the task is seen un-paused);
 * - 'makeup' — a catch-up makeup run starting (C1-A's 「补的是哪次」 sentence).
 * Manual runNow failures stay off this lane: the clicker is watching and the
 * host already toasts.
 */

/** Asia/Shanghai is a fixed +08:00 offset (no DST) — safe to hard-code. */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/** The tick granularity in ms (matches the workspace scheduler's minute cadence). */
const TICK_INTERVAL_MS = 60_000

/** Definition refresh cadence in ms. */
const REFRESH_INTERVAL_MS = 60_000

/** Retry backoff for a failed run attempt (D6: 1 m then 5 m, two retries). */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000]

/** POO-503 (审查 V1): how many runs may hold a slot at once on this machine.
 * Every run session is a full process tree — kickoff made same-minute tasks
 * start concurrently with no ceiling, so the local default is a hard 2. */
export const MAX_CONCURRENT_RUNS = 2

/** POO-503 (审查 V1): every STARTED run gets one watchdog. A turn that never
 * reaches the settlement hook (wedged worker, lost session) would otherwise
 * hold its slot forever and stall the scheduler. */
const RUN_WATCHDOG_MS = 4 * 60 * 60 * 1000

/** Asia/Shanghai HH:mm wall time, hour unpadded (「9:00 那次…13:05 补做」). */
function shanghaiHhMm(ms: number): string {
  const wall = localWall(ms)
  return `${wall.hour}:${String(wall.minute).padStart(2, '0')}`
}

/** One-line human message for a thrown run error (record reason + bell copy). */
function failureMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200) || '运行失败'
}

/** Occurrences older than this are treated as history, not catch-up candidates. */
const CATCHUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Hard cap on 「电脑没开机，没做」 backfill records per catch-up sweep. */
const MAX_SKIP_BACKFILL = 10

interface LocalWallParts {
  year: number
  /** 1–12 */
  month: number
  day: number
  /** ISO weekday: 1 = Monday … 7 = Sunday */
  weekday: number
  hour: number
  minute: number
}

function localWall(dateMs: number): LocalWallParts {
  const shifted = new Date(dateMs + SHANGHAI_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  }
}

function localWallToMs(parts: Omit<LocalWallParts, 'weekday'>): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0) - SHANGHAI_OFFSET_MS
}

function parseHhMm(time: string): { hour: number; minute: number } {
  const [hour, minute] = time.split(':')
  return { hour: Number(hour), minute: Number(minute) }
}

/** The most recent Asia/Shanghai occurrence of the schedule at or before
 * `nowMs`, or null when the schedule produced no valid occurrence in the
 * look-back window (weekly: 8 days, monthly: 62 days). */
export function mostRecentOccurrence(schedule: ProjectAutomation['schedule'], nowMs: number): number | null {
  if (!schedule) return null
  const { hour, minute } = parseHhMm(schedule.time)
  const nowWall = localWall(nowMs)
  const workday = (weekday: number) => weekday <= 5
  const acceptable = (wd: number) => {
    if (schedule.workdayOnly && !workday(wd)) return false
    if (schedule.freq === 'weekly') return (schedule.weekdays ?? []).includes(wd)
    if (schedule.freq === 'monthly') return false // handled by monthDay scan
    return true
  }
  if (schedule.freq === 'monthly') {
    const monthDay = schedule.monthDay ?? 1
    // Walk back month-by-month up to 13 months so a month whose monthDay
    // landed on a skipped weekend (workdayOnly) still finds the previous hit.
    for (let back = 0; back < 13; back++) {
      const month = nowWall.month - back
      const year = nowWall.year - Math.floor((month - 1) / 12)
      const normalizedMonth = ((month - 1) % 12 + 12) % 12 + 1
      const daysInMonth = new Date(Date.UTC(year, normalizedMonth, 0)).getUTCDate()
      if (monthDay > daysInMonth) continue
      const ms = localWallToMs({ year, month: normalizedMonth, day: monthDay, hour, minute })
      if (ms > nowMs) continue
      const wd = localWall(ms).weekday
      if (schedule.workdayOnly && !workday(wd)) continue
      return ms
    }
    return null
  }
  // daily / weekly: walk back day by day (8 days covers a weekly span).
  for (let back = 0; back < 8; back++) {
    const dayMs = nowMs - back * 24 * 60 * 60 * 1000
    const wall = localWall(dayMs)
    if (!acceptable(wall.weekday)) continue
    const ms = localWallToMs({ year: wall.year, month: wall.month, day: wall.day, hour, minute })
    if (ms <= nowMs) return ms
  }
  return null
}

/** Occurrences of the schedule strictly inside (fromMs, toMs], oldest first. */
export function occurrencesBetween(schedule: ProjectAutomation['schedule'], fromMs: number, toMs: number): number[] {
  const out: number[] = []
  let cursor = fromMs
  // Guard: walk at most 40 steps (a monthly schedule can't produce more than
  // two occurrences in any realistic window).
  for (let guard = 0; guard < 40; guard++) {
    const occurrence = mostRecentOccurrence(schedule, toMs)
    if (occurrence === null || occurrence <= cursor) break
    out.unshift(occurrence)
    toMs = occurrence - 1
  }
  return out
}

/** POO-503 (运行契约): how one run attempt ended, as reported by the
 * SessionManager's turn settlement hook (or a pre-run failure / the kickoff
 * fallback / the watchdog). */
export interface ProjectAutomationRunOutcome {
  /** 'skipped' (审查 M5) = the turn ended without producing a result through
   * no fault of the task — the user manually stopped it. It writes a skipped
   * record with its reason, retries nothing and counts no failure. */
  status: 'ok' | 'failed' | 'skipped'
  /** The bell/record preview (≤120 code points) — records and notifications
   * keep using this. */
  summary?: string
  /** 审查 M2: the run's FULL final text (the last final assistant message,
   * uncapped up to 8000 code points) — the chat first run relays this to the
   * delegating conversation instead of the truncated preview. */
  finalText?: string
  reason?: string
  sessionId?: string
}

export interface ProjectAutomationSchedulerDeps {
  getAdmin(): ProjectAutomationsAdmin
  /** The signed-in account id, or null when signed out (scheduler idles). */
  getAccountId(): string | null
  /** Device marker written into claims and records. */
  getDevice(): string
  /** Runs one occurrence in a project session; resolves with the session id
   * once the run session exists — the SessionManager passes `kickoff: true`,
   * so this resolves BEFORE the run's first turn completes (the turn outcome
   * arrives via onRunSettled, correlated by the runId). */
  executeRun(input: {
    automation: ProjectAutomation
    occurrenceTs: string
    makeupOf?: string
    runId: string
  }): Promise<{ sessionId: string }>
  /** Session → project + source snapshot for trigger matching. A session an
   * automation initiated (`automationInitiated`, POO-503) is never a trigger
   * source — an automation's own acts must not start new runs. */
  getSessionContext(sessionId: string): { projectId?: string; automationInitiated: boolean } | null
  /** POO-499 (PA-NOTIFY): the automation→bell lane (SessionRuntimeHooks.
   *  onAutomationEvent). Fire-and-forget facts only — see the header. */
  notifyAutomationEvent(event: ProjectAutomationNotificationEvent): void
  /** Failure-retry backoff (D6). Injectable so tests can drive the retry
   * ladder in milliseconds; production defaults to 1 m / 5 m. */
  retryDelaysMs?: readonly number[]
  /** POO-503 (审查 V1): local concurrency ceiling (test injection).
   * Production default: MAX_CONCURRENT_RUNS. */
  maxConcurrentRuns?: number
  /** POO-503 (审查 V1): per-run watchdog (test injection). Production
   * default: RUN_WATCHDOG_MS (4 h). */
  runWatchdogMs?: number
  /** Turn-end outcome for a run (SessionManager settlement hook). */
  logger: {
    info(message: string, ...rest: unknown[]): void
    warn(message: string, ...rest: unknown[]): void
    error(message: string, ...rest: unknown[]): void
  }
}

interface PendingRun {
  runId: string
  automationId: string
  projectId: string
  occurrenceTs: string
  makeupOf?: string
  attempt: number
  /** POO-503: set for a manual runNow only — resolves the `settled` promise
   * handed to the caller the moment the run settles. Tick/catch-up/retry
   * runs set no resolver (nobody is awaiting them). */
  resolveSettled?: (outcome: ProjectAutomationRunOutcome) => void
}

interface CachedDefinition {
  projectId: string
  automation: ProjectAutomationWithRecords
}

/** POO-503 (审查 V1): a dispatch parked in the FIFO run-queue because every
 * slot was taken. `start` runs the unmodified claim+launch path; `cancel`
 * (runNow only) settles the caller's `settled` promise when the scheduler
 * stops before the queued run ever began. */
interface QueuedDispatch {
  start(): void
  cancel?(): void
}

export class ProjectAutomationScheduler {
  private readonly deps: ProjectAutomationSchedulerDeps
  private timer: ReturnType<typeof setInterval> | null = null
  private refreshTimer: ReturnType<typeof setInterval> | null = null
  private readonly definitions = new Map<string, CachedDefinition>()
  /** occurrence ms already seen for an automation in this process (tick dedup). */
  private readonly lastSeenOccurrence = new Map<string, number>()
  private readonly pending = new Map<string, PendingRun>()
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>()
  /** POO-499: tasks whose consecutive-failures pause already rang the bell —
   * one 'paused' event per task per process; a refreshed definition that is
   * no longer consecutiveFailures-paused (resumed / user-paused) resets it. */
  private readonly pausedNotified = new Set<string>()
  /** POO-503 (审查 V1): the local run semaphore — held slots plus the FIFO
   * wait queue (manual dispatches enter at the front). */
  private activeRuns = 0
  private readonly runQueue: QueuedDispatch[] = []
  /** POO-503 (审查 V1): one watchdog per STARTED run, keyed by runId. */
  private readonly watchdogTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** POO-503 (审查 M4): true once the FIRST refreshDefinitions() completed
   * (any result). Until then, edge transitions queue for replay instead of
   * matching against an empty cache. */
  private definitionsReady = false
  /** POO-503 (审查 M4): transitions that fired before the first refresh
   * finished — bounded (oldest dropped past 100) and replayed in order. */
  private readonly coldWindowTransitions: Array<{ sessionId: string; change: { addedLabelIds?: string[]; sessionStatus?: string } }> = []
  private running = false
  private runSeq = 0

  constructor(deps: ProjectAutomationSchedulerDeps) {
    this.deps = deps
  }

  /** The active retry ladder (production default 1 m / 5 m; tests inject). */
  private get retryDelays(): readonly number[] {
    return this.deps.retryDelaysMs ?? RETRY_DELAYS_MS
  }

  /** The active concurrency ceiling (production default MAX_CONCURRENT_RUNS;
   * tests inject). */
  private get maxRuns(): number {
    return this.deps.maxConcurrentRuns ?? MAX_CONCURRENT_RUNS
  }

  /** The active per-run watchdog (production default RUN_WATCHDOG_MS). */
  private get watchdogMs(): number {
    return this.deps.runWatchdogMs ?? RUN_WATCHDOG_MS
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.timer = setInterval(() => this.tick().catch((e) => this.deps.logger.error('[ProjectAutomations] tick failed:', e)), TICK_INTERVAL_MS)
    this.refreshTimer = setInterval(() => this.refreshDefinitions().catch((e) => this.deps.logger.warn('[ProjectAutomations] refresh failed:', e)), REFRESH_INTERVAL_MS)
    // First pass: definitions then catch-up (D4) on launch.
    void this.refreshDefinitions()
      .then(() => this.catchUp())
      .catch((e) => this.deps.logger.warn('[ProjectAutomations] startup catch-up failed:', e))
  }

  stop(): void {
    this.running = false
    if (this.timer) clearInterval(this.timer)
    if (this.refreshTimer) clearInterval(this.refreshTimer)
    this.timer = null
    this.refreshTimer = null
    for (const timer of this.retryTimers) clearTimeout(timer)
    this.retryTimers.clear()
    // POO-503 (审查 V1): the watchdogs die with the scheduler, and parked
    // dispatches are cancelled (runNow's queued callers learn their run
    // never started).
    for (const timer of this.watchdogTimers.values()) clearTimeout(timer)
    this.watchdogTimers.clear()
    const parked = this.runQueue.splice(0, this.runQueue.length)
    for (const dispatch of parked) dispatch.cancel?.()
  }

  isRunning(): boolean {
    return this.running
  }

  /** POO-503 (审查 M5): is this runId still waiting for its settlement? The
   * SessionManager's kickoff fallback checks this after the send settles to
   * detect a turn that ended WITHOUT reaching the settlement hook. */
  isRunPending(runId: string): boolean {
    return this.pending.has(runId)
  }

  /** POO-503 (审查 V1): try to take a run slot. A free slot is taken
   * synchronously and the caller proceeds exactly as before; when full, the
   * dispatch parks in the FIFO queue (manual runs enter at the FRONT) and its
   * `start` runs when a slot frees — the caller is never blocked. */
  private tryAcquireSlot(isManual: boolean, dispatch: QueuedDispatch): boolean {
    if (this.activeRuns < this.maxRuns) {
      this.activeRuns += 1
      return true
    }
    if (isManual) this.runQueue.unshift(dispatch)
    else this.runQueue.push(dispatch)
    return false
  }

  /** POO-503 (审查 V1): free one run slot and hand it straight to the oldest
   * parked dispatch (from here on it HOLDS the slot and releases it when its
   * run ends). Slots are released at: any settlement (ok/failed/skipped), a
   * pre-run failure, and a rejected claim. */
  private releaseSlot(): void {
    this.activeRuns = Math.max(0, this.activeRuns - 1)
    const next = this.runQueue.shift()
    if (!next) return
    this.activeRuns += 1
    try {
      next.start()
    } catch (error) {
      this.deps.logger.error('[ProjectAutomations] queued run start failed:', error)
      this.releaseSlot()
    }
  }

  /** POO-503 (审查 V1): arm the per-run watchdog. A run still in `pending`
   * when it fires is settled failed so its slot frees and the scheduler keeps
   * moving (the settlement also resolves a waiting runNow caller). */
  private armWatchdog(runId: string): void {
    const timer = setTimeout(() => {
      this.watchdogTimers.delete(runId)
      if (this.pending.has(runId)) {
        this.deps.logger.warn(`[ProjectAutomations] run ${runId} exceeded the watchdog — settling failed`)
        void this.onRunSettled(runId, { status: 'failed', reason: '运行超时未结束' })
      }
    }, this.watchdogMs)
    this.watchdogTimers.set(runId, timer)
  }

  private clearWatchdog(runId: string): void {
    const timer = this.watchdogTimers.get(runId)
    if (timer) {
      clearTimeout(timer)
      this.watchdogTimers.delete(runId)
    }
  }

  /** The signed-in account's projects (enterprise spaces + personal), via the
   * same pm service functions the renderer's project list uses. */
  async listAccountProjectIds(): Promise<string[]> {
    const scope = getRuntimeActiveProductSpaceScope()
    if (!scope) return []
    const ids: string[] = []
    try {
      const spaces = await pmListProductSpacesR3({ accountId: scope.accountId })
      // Enterprise spaces ride the negotiated summaries (productSpaceId ↔
      // enterpriseId, one row per enterprise space).
      for (const summary of spaces.enterpriseSummaries) {
        const productSpaceId = String(summary.productSpaceId)
        const enterpriseId = String(summary.enterpriseId)
        try {
          const listed = await pmListProjects({
            accountId: scope.accountId,
            productSpaceId,
            organizationEnterpriseId: enterpriseId,
          })
          if ('projects' in listed) {
            for (const project of listed.projects) ids.push(String(project.id))
          }
        } catch (error) {
          this.deps.logger.warn(`[ProjectAutomations] list projects for space ${productSpaceId} failed:`, error)
        }
      }
      // Personal space (POO-269): a single product space, personal scope call.
      try {
        const listed = await pmListProjects({
          accountId: scope.accountId,
          productSpaceId: String(spaces.spaces.personalProductSpaceId),
        })
        if ('projects' in listed) {
          for (const project of listed.projects) ids.push(String(project.id))
        }
      } catch (error) {
        this.deps.logger.warn('[ProjectAutomations] list personal projects failed:', error)
      }
    } catch (error) {
      this.deps.logger.warn('[ProjectAutomations] list spaces failed:', error)
    }
    return [...new Set(ids)]
  }

  /** Pull definitions for every known project into the cache. */
  async refreshDefinitions(): Promise<void> {
    try {
      await this.refreshDefinitionsInner()
    } finally {
      // POO-503 (审查 M4): the FIRST refresh — however it ended — opens the
      // trigger path, and the transitions parked during the cold window are
      // replayed in order (they fired at a moment the edge detector could not
      // see them).
      if (!this.definitionsReady) {
        this.definitionsReady = true
        this.replayColdWindowTransitions()
      }
    }
  }

  private async refreshDefinitionsInner(): Promise<void> {
    const accountId = this.deps.getAccountId()
    if (!accountId) return
    const projectIds = await this.listAccountProjectIds()
    const next = new Map<string, CachedDefinition>()
    for (const projectId of projectIds) {
      try {
        const response = await this.deps.getAdmin().listProjectAutomations(projectId)
        for (const entry of response.automations) {
          next.set(entry.id, { projectId, automation: entry })
        }
      } catch (error) {
        // One unreadable project must not starve the others.
        this.deps.logger.warn(`[ProjectAutomations] list automations failed for project ${projectId}:`, error)
      }
    }
    this.definitions.clear()
    for (const [id, entry] of next) this.definitions.set(id, entry)
    // POO-499: a task that is no longer consecutiveFailures-paused may ring
    // again on its NEXT pause — drop its dedupe stamp.
    for (const id of [...this.pausedNotified]) {
      const cached = next.get(id)
      if (!cached || cached.automation.pausedReason !== 'consecutiveFailures') this.pausedNotified.delete(id)
    }
    this.deps.logger.info(`[ProjectAutomations] refreshed ${next.size} definition(s) across ${projectIds.length} project(s)`)
  }

  /** Minute tick: due scheduled occurrences since the previous tick. */
  async tick(previousBoundaryMs?: number): Promise<void> {
    const accountId = this.deps.getAccountId()
    if (!accountId || !this.running) return
    const nowMs = Date.now()
    const boundary = previousBoundaryMs ?? nowMs - TICK_INTERVAL_MS - 5_000
    for (const cached of this.definitions.values()) {
      const def = cached.automation
      if (def.kind !== 'scheduled' || !def.schedule || !def.enabled || def.pausedReason) continue
      if (def.createdByAccountId !== accountId) continue
      const occurrences = occurrencesBetween(def.schedule, boundary, nowMs)
      for (const occurrenceMs of occurrences) {
        const seen = this.lastSeenOccurrence.get(def.id)
        if (seen !== undefined && occurrenceMs <= seen) continue
        this.lastSeenOccurrence.set(def.id, occurrenceMs)
        await this.dispatchOccurrence(def, cached.projectId, new Date(occurrenceMs).toISOString(), {
          makeupOf: undefined,
          isManual: false,
        })
      }
    }
  }

  /** D4: on launch, claim the most recent missed occurrence as a makeup run
   * and backfill skipped notes for older missed occurrences. */
  async catchUp(): Promise<void> {
    const accountId = this.deps.getAccountId()
    if (!accountId || !this.running) return
    const nowMs = Date.now()
    for (const cached of this.definitions.values()) {
      const def = cached.automation
      if (def.kind !== 'scheduled' || !def.schedule || !def.enabled || def.pausedReason) continue
      if (def.createdByAccountId !== accountId) continue
      const recent = def.recentRecords
      const latestRecordMs = recent.length > 0 ? Math.max(...recent.map((r: { ts: string }) => Date.parse(r.ts))) : 0
      const occurrence = mostRecentOccurrence(def.schedule, nowMs)
      if (occurrence === null || nowMs - occurrence > CATCHUP_MAX_AGE_MS) continue
      // The most recent occurrence that predates every record: a record at or
      // after the occurrence (ts or makeupOf) means it was already handled.
      const handled = recent.some(
        (r: { ts: string; makeupOf?: string | null }) => Date.parse(r.ts) >= occurrence || (r.makeupOf && Date.parse(r.makeupOf) >= occurrence),
      )
      if (!handled && occurrence > latestRecordMs - TICK_INTERVAL_MS) {
        await this.dispatchOccurrence(def, cached.projectId, new Date(occurrence).toISOString(), {
          makeupOf: new Date(occurrence).toISOString(),
          isManual: false,
        })
      }
      // Older missed occurrences since the latest record: skipped notes (capped).
      const missed = occurrencesBetween(
        def.schedule,
        Math.max(latestRecordMs, nowMs - CATCHUP_MAX_AGE_MS),
        occurrence - 1,
      )
      for (const [index, missedMs] of missed.slice(0, MAX_SKIP_BACKFILL).entries()) {
        const ts = new Date(missedMs).toISOString()
        const alreadyHandled = recent.some(
          (r: { ts: string; makeupOf?: string | null }) => Date.parse(r.ts) === missedMs || (r.makeupOf && Date.parse(r.makeupOf) === missedMs),
        )
        if (alreadyHandled) continue
        try {
          await this.deps.getAdmin().appendProjectAutomationRecord(cached.projectId, def.id, {
            ts,
            status: 'skipped',
            reason: `电脑没开机，${def.schedule?.time ?? ''} 那次没做`,
            device: this.deps.getDevice(),
          })
          this.deps.logger.info(`[ProjectAutomations] backfilled skipped record for ${def.id} at ${ts} (${index + 1}/${missed.length})`)
        } catch (error) {
          this.deps.logger.warn('[ProjectAutomations] skipped-record backfill failed:', error)
        }
      }
    }
  }

  /** Manual run (编辑器「立即运行」/ 记录里的「重跑这一次」/ 交办对话的第一跑):
   * ts = now. POO-503 (运行契约): this waits for the run to START only — the
   * returned `settled` promise hands the first attempt's outcome to whoever
   * wants it; onRunSettled resolves it synchronously before its writeback.
   * POO-503 (审查 V1): the run takes a concurrency slot; with every slot
   * taken it parks at the FRONT of the FIFO queue (accepted, not started —
   * `settled` still carries the outcome once it eventually runs).
   * POO-503 (审查 M3): a failure BEFORE the session exists now rides `settled`
   * back to the caller — `settled` is present whenever `accepted` is. */
  async runNow(automationId: string): Promise<{
    accepted: boolean
    sessionId?: string
    reason?: string
    settled?: Promise<ProjectAutomationRunOutcome>
  }> {
    const cached = this.definitions.get(automationId)
    if (!cached) {
      await this.refreshDefinitions()
      const retry = this.definitions.get(automationId)
      if (!retry) return { accepted: false, reason: '任务不存在或不可见' }
    }
    const target = cached ?? this.definitions.get(automationId)
    if (!target) return { accepted: false, reason: '任务不存在或不可见' }
    const runId = this.nextRunId()
    const occurrenceTs = new Date(Date.now()).toISOString()
    let resolveSettled!: (outcome: ProjectAutomationRunOutcome) => void
    const settled = new Promise<ProjectAutomationRunOutcome>((resolve) => { resolveSettled = resolve })
    const dispatch: QueuedDispatch = {
      start: () => {
        void this.startManualRun(target, runId, occurrenceTs, resolveSettled, settled)
      },
      cancel: () => {
        // The scheduler stopped before the parked run ever began.
        resolveSettled({ status: 'failed', reason: '调度器已停止，这次运行没有开始' })
      },
    }
    if (!this.tryAcquireSlot(true, dispatch)) {
      return { accepted: true, settled }
    }
    return this.startManualRun(target, runId, occurrenceTs, resolveSettled, settled)
  }

  /** The unmodified claim + launch path of a manual run (POO-503 审查 V1:
   * extracted so the queued and immediate paths share it verbatim). */
  private async startManualRun(
    target: CachedDefinition,
    runId: string,
    occurrenceTs: string,
    resolveSettled: (outcome: ProjectAutomationRunOutcome) => void,
    settled: Promise<ProjectAutomationRunOutcome>,
  ): Promise<{
    accepted: boolean
    sessionId?: string
    reason?: string
    settled?: Promise<ProjectAutomationRunOutcome>
  }> {
    const projectId = target.projectId
    const automationId2 = target.automation.id
    const claimed = await this.deps.getAdmin().claimProjectAutomationRun(projectId, automationId2, {
      scheduledTs: occurrenceTs,
      device: this.deps.getDevice(),
    })
    if (!claimed.claimed) {
      // POO-503 (审查 V1): a rejected claim frees the slot, and the awaiting
      // caller (if any) learns the run never started.
      resolveSettled({ status: 'failed', reason: '任务正在另一台设备运行，或该次已有记录' })
      this.releaseSlot()
      return { accepted: false, reason: '任务正在另一台设备运行，或该次已有记录' }
    }
    // A pause only stops the automatic schedule — 「立即运行／重跑这一次」 is an
    // explicit user intent, so a paused task still runs once on demand; its
    // paused state is left alone.
    this.pending.set(runId, {
      runId,
      automationId: automationId2,
      projectId,
      occurrenceTs,
      attempt: 0,
      resolveSettled,
    })
    try {
      const { sessionId } = await this.deps.executeRun({
        automation: target.automation,
        occurrenceTs,
        runId,
      })
      this.armWatchdog(runId)
      return { accepted: true, sessionId, settled }
    } catch (error) {
      // No session exists yet (throw sources are all pre-session), so no
      // settlement can arrive later — settle the promise here so it never
      // hangs for a holder, then record the failure.
      resolveSettled({ status: 'failed', reason: failureMessage(error) })
      await this.writeFailure(projectId, automationId2, occurrenceTs, error)
      this.pending.delete(runId)
      // POO-503 (审查 V1): a pre-run failure frees the slot.
      this.releaseSlot()
      // POO-503 (审查 M3): the pre-run failure rides `settled` too — the
      // facade maps it to an honest 「没做成」 instead of 「第一次已经在跑」.
      return { accepted: true, reason: '运行失败，已记录', settled }
    }
  }

  /** POO-503 (审查 M4): the cold window — transitions that fired before the
   * first refreshDefinitions() completed — park here (bounded at 100, oldest
   * dropped) and replay in order once the first refresh finishes. */
  private enqueueColdTransition(
    sessionId: string,
    change: { addedLabelIds?: string[]; sessionStatus?: string },
  ): void {
    this.coldWindowTransitions.push({ sessionId, change })
    if (this.coldWindowTransitions.length > 100) this.coldWindowTransitions.shift()
  }

  private replayColdWindowTransitions(): void {
    const queued = this.coldWindowTransitions.splice(0, this.coldWindowTransitions.length)
    if (queued.length === 0) return
    void (async () => {
      for (const item of queued) {
        try {
          await this.onSessionMetadataTransition(item.sessionId, item.change)
        } catch (error) {
          this.deps.logger.warn('[ProjectAutomations] cold-window trigger replay failed:', error)
        }
      }
    })()
  }

  /** Trigger path (D5): called by the SessionManager at the points where a
   * session's in-memory labels/status actually CHANGE — never from the raw
   * file-watch funnel (one atomic write fires fs.watch 2+ times, and every
   * later header rewrite would re-fire a level-triggered match). */
  async onSessionMetadataTransition(
    sessionId: string,
    change: { addedLabelIds?: string[]; sessionStatus?: string },
  ): Promise<void> {
    const accountId = this.deps.getAccountId()
    if (!accountId || !this.running) return
    // POO-503 (审查 M4): an edge trigger that fires before the definition
    // cache is warm would match nothing and — unlike the old level-triggered
    // funnel — never get a second chance. Park it for the replay.
    if (!this.definitionsReady) {
      this.enqueueColdTransition(sessionId, change)
      return
    }
    if (this.definitions.size === 0) return
    const context = this.deps.getSessionContext(sessionId)
    // POO-503: a session an automation initiated is never a trigger source —
    // the automation acting through it must not start new runs.
    if (!context?.projectId || context.automationInitiated) return
    for (const cached of this.definitions.values()) {
      const def = cached.automation
      if (cached.projectId !== context.projectId) continue
      if (def.kind !== 'triggered' || !def.trigger || !def.enabled || def.pausedReason) continue
      if (def.createdByAccountId !== accountId) continue
      const labelMatches = def.trigger.event === 'labelAdd'
        && def.trigger.labelId !== undefined
        && (change.addedLabelIds ?? []).includes(def.trigger.labelId)
      const statusMatches = change.sessionStatus !== undefined
        && def.trigger.event === 'sessionStatus'
        && def.trigger.status === change.sessionStatus
      if (labelMatches || statusMatches) {
        await this.dispatchOccurrence(def, cached.projectId, new Date(Date.now()).toISOString(), { isManual: false })
      }
    }
  }

  /** Turn settlement (SessionManager hook): write the record for the run.
   * All three statuses (ok / failed / skipped) write a record and free the
   * run's slot; only 'failed' walks the retry ladder (POO-503 审查 M5/V1:
   * a skipped run neither retries nor counts a failure). Idempotent per
   * runId: a runId no longer in `pending` settles nothing. */
  async onRunSettled(
    runId: string,
    outcome: ProjectAutomationRunOutcome,
  ): Promise<void> {
    const pending = this.pending.get(runId)
    if (!pending) return
    // POO-503: resolve the runNow caller's `settled` promise FIRST —
    // synchronously, before any await — so a caller awaiting the first
    // attempt's outcome resumes before this writeback/retry bookkeeping runs.
    pending.resolveSettled?.(outcome)
    this.pending.delete(runId)
    this.clearWatchdog(runId)
    this.releaseSlot()
    const record: AppendAutomationRunRecordInput = {
      ts: pending.occurrenceTs,
      status: outcome.status,
      result: outcome.status === 'ok' ? outcome.summary : undefined,
      reason: outcome.status === 'ok'
        ? undefined
        : outcome.reason ?? (outcome.status === 'skipped' ? '这次运行被跳过' : '运行失败'),
      sessionId: outcome.sessionId,
      makeupOf: pending.makeupOf,
      device: this.deps.getDevice(),
    }
    try {
      const response = await this.deps.getAdmin().appendProjectAutomationRecord(pending.projectId, pending.automationId, record)
      if (response.automation.pausedReason === 'consecutiveFailures') {
        this.deps.logger.warn(`[ProjectAutomations] ${pending.automationId} auto-paused after consecutive failures`)
      }
      this.notifyPauseIfNew(response.automation, pending.automationId, pending.projectId)
    } catch (error) {
      this.deps.logger.warn('[ProjectAutomations] record writeback failed:', error)
    }
    if (outcome.status === 'failed' && pending.attempt < this.retryDelays.length) {
      const delay = this.retryDelays[pending.attempt]
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer)
        void this.retryRun(pending, delay)
      }, delay)
      this.retryTimers.add(timer)
    } else if (outcome.status === 'failed') {
      // POO-499 (PA-NOTIFY-01): retries exhausted — this settled failure is
      // the occurrence's FINAL state. One bell row per occurrence; the retry
      // intermediate states above stayed silent.
      this.notifyRunFailed(pending.projectId, pending.automationId, outcome.reason ?? '运行失败', outcome.sessionId)
    }
  }

  private async retryRun(pending: PendingRun, delayMs: number): Promise<void> {
    this.deps.logger.info(`[ProjectAutomations] retrying run ${pending.runId} (attempt ${pending.attempt + 2}) after ${delayMs}ms`)
    const cached = this.definitions.get(pending.automationId)
    if (!cached) return
    const next: PendingRun = { ...pending, attempt: pending.attempt + 1, runId: this.nextRunId() }
    // POO-503 (审查 V1): a retry holds a slot like any other dispatch — with
    // every slot taken it waits in the FIFO queue.
    const dispatch: QueuedDispatch = {
      start: () => {
        void this.startRetry(next, cached, pending)
      },
    }
    if (!this.tryAcquireSlot(false, dispatch)) return
    await this.startRetry(next, cached, pending)
  }

  /** The unmodified launch path of a retry attempt (POO-503 审查 V1). */
  private async startRetry(next: PendingRun, cached: CachedDefinition, original: PendingRun): Promise<void> {
    this.pending.set(next.runId, next)
    try {
      await this.deps.executeRun({
        automation: cached.automation,
        occurrenceTs: original.occurrenceTs,
        makeupOf: original.makeupOf,
        runId: next.runId,
      })
      this.armWatchdog(next.runId)
    } catch (error) {
      await this.writeFailure(cached.projectId, cached.automation.id, original.occurrenceTs, error)
      this.pending.delete(next.runId)
      // POO-503 (审查 V1): a pre-run failure frees the slot.
      this.releaseSlot()
      if (next.attempt < this.retryDelays.length) {
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer)
          void this.retryRun(next, this.retryDelays[next.attempt])
        }, this.retryDelays[next.attempt])
        this.retryTimers.add(timer)
      } else {
        // POO-499 (PA-NOTIFY-02): the last retry died before a session could
        // exist (e.g. the policy rejection) — no session-level reminder can
        // cover it, so this final pre-run failure rings the task-named bell.
        this.notifyRunFailed(cached.projectId, cached.automation.id, failureMessage(error))
      }
    }
  }

  private async dispatchOccurrence(
    def: ProjectAutomation,
    projectId: string,
    occurrenceTs: string,
    options: { makeupOf?: string; isManual: boolean },
  ): Promise<void> {
    // POO-503 (审查 V1): every dispatch holds a concurrency slot; with every
    // slot taken the dispatch parks in the FIFO queue and the caller (tick /
    // trigger sweep) proceeds unblocked.
    const dispatch: QueuedDispatch = {
      start: () => {
        void this.startClaimedOccurrence(def, projectId, occurrenceTs, options)
      },
    }
    if (!this.tryAcquireSlot(options.isManual, dispatch)) return
    await this.startClaimedOccurrence(def, projectId, occurrenceTs, options)
  }

  /** The unmodified claim + launch path of a tick/trigger/catch-up occurrence
   * (POO-503 审查 V1). */
  private async startClaimedOccurrence(
    def: ProjectAutomation,
    projectId: string,
    occurrenceTs: string,
    options: { makeupOf?: string; isManual: boolean },
  ): Promise<void> {
    const claim = await this.deps.getAdmin().claimProjectAutomationRun(projectId, def.id, {
      scheduledTs: occurrenceTs,
      device: this.deps.getDevice(),
    })
    if (!claim.claimed) {
      // POO-503 (审查 V1): a rejected claim frees the slot.
      this.releaseSlot()
      this.deps.logger.info(`[ProjectAutomations] occurrence ${occurrenceTs} of ${def.id} not claimed (holder: ${claim.holder ?? 'existing record'})`)
      return
    }
    const runId = this.nextRunId()
    this.pending.set(runId, {
      runId,
      automationId: def.id,
      projectId,
      occurrenceTs,
      makeupOf: options.makeupOf,
      attempt: 0,
    })
    // POO-499: the catch-up makeup announces itself ONCE, at start (C1-A's
    // 「补的是哪次」) — claim-gated so a run another device took stays quiet.
    if (options.makeupOf) {
      this.deps.notifyAutomationEvent({
        kind: 'makeup',
        automationId: def.id,
        automationName: def.name,
        projectId,
        missedTime: shanghaiHhMm(Date.parse(options.makeupOf)),
        makeupTime: shanghaiHhMm(Date.now()),
      })
    }
    try {
      await this.deps.executeRun({ automation: def, occurrenceTs, makeupOf: options.makeupOf, runId })
      this.armWatchdog(runId)
    } catch (error) {
      await this.writeFailure(projectId, def.id, occurrenceTs, error, options.makeupOf)
      this.pending.delete(runId)
      // POO-503 (审查 V1): a pre-run failure frees the slot.
      this.releaseSlot()
      // POO-499 (PA-NOTIFY-02): a pre-run failure never reaches a session,
      // and this path schedules no retry — the failure is final. The task-
      // named bell row is its only channel (spec W6-b: 没做成一定告诉我).
      this.notifyRunFailed(projectId, def.id, failureMessage(error))
    }
  }

  private async writeFailure(
    projectId: string,
    automationId: string,
    occurrenceTs: string,
    error: unknown,
    makeupOf?: string,
  ): Promise<void> {
    const message = failureMessage(error)
    this.deps.logger.error(`[ProjectAutomations] run failed for ${automationId}:`, message)
    try {
      const response = await this.deps.getAdmin().appendProjectAutomationRecord(projectId, automationId, {
        ts: occurrenceTs,
        status: 'failed',
        reason: message,
        makeupOf,
        device: this.deps.getDevice(),
      })
      // POO-499: the writeback that crosses the 3-failure line rings the
      // pause bell too — including when the triggering run was manual.
      this.notifyPauseIfNew(response.automation, automationId, projectId)
    } catch (writeError) {
      this.deps.logger.warn('[ProjectAutomations] failure writeback failed:', writeError)
    }
  }

  /** POO-499: one 'paused' event per task — the first writeback that reports
   * `pausedReason: 'consecutiveFailures'` wins; duplicates (later failed
   * writebacks while already paused) stay silent. */
  private notifyPauseIfNew(
    automation: { pausedReason: string | null } | undefined,
    automationId: string,
    projectId: string,
  ): void {
    if (!automation || automation.pausedReason !== 'consecutiveFailures') return
    if (this.pausedNotified.has(automationId)) return
    this.pausedNotified.add(automationId)
    this.deps.notifyAutomationEvent({
      kind: 'paused',
      automationId,
      automationName: this.automationNameOf(automationId),
      projectId,
    })
  }

  /** POO-499: the final-failure bell row (title carries the task name). */
  private notifyRunFailed(projectId: string, automationId: string, reason: string, sessionId?: string): void {
    this.deps.notifyAutomationEvent({
      kind: 'runFailed',
      automationId,
      automationName: this.automationNameOf(automationId),
      projectId,
      reason,
      sessionId,
    })
  }

  /** The display name for notification copy; a definition that left the
   * cache mid-run degrades to the raw id. */
  private automationNameOf(automationId: string): string {
    return this.definitions.get(automationId)?.automation.name ?? automationId
  }

  private nextRunId(): string {
    this.runSeq += 1
    return `pa-run-${Date.now()}-${this.runSeq}`
  }
}

/** POO-503 (运行契约): waits for the first attempt's outcome (the chat first
 * run). Resolves with `{ timedOut: true }` after `waitMs` — the run keeps
 * going and its result then shows up in the task's run records. The timeout
 * timer is always cleared once the promise settles, and a settlement that
 * lands AFTER the timeout never surfaces as an unhandled rejection. */
export function waitForFirstRunOutcome(
  settled: Promise<ProjectAutomationRunOutcome>,
  waitMs: number,
): Promise<{ outcome?: ProjectAutomationRunOutcome; timedOut: boolean }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ timedOut: true })
      // Late settlement: the result belongs to the run records now. Swallow
      // it (including a rejection) so nothing dangles on the event loop.
      settled.catch(() => {})
    }, waitMs)
    settled.then(
      (outcome) => {
        clearTimeout(timer)
        resolve({ outcome, timedOut: false })
      },
      () => {
        clearTimeout(timer)
        // onRunSettled resolves and never rejects; a rejection would mean a
        // broken resolver — report it as a failed outcome, not a crash.
        resolve({ outcome: { status: 'failed', reason: '运行结果丢失' }, timedOut: false })
      },
    )
  })
}
