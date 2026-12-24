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
 * - trigger evaluation (D5): `labelAdd` / `sessionStatus` automations whose
 *   project matches the changed session, fired from the SessionManager
 *   metadata funnel (the same diffs the workspace AutomationSystem sees);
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

export interface ProjectAutomationSchedulerDeps {
  getAdmin(): ProjectAutomationsAdmin
  /** The signed-in account id, or null when signed out (scheduler idles). */
  getAccountId(): string | null
  /** Device marker written into claims and records. */
  getDevice(): string
  /** Runs one occurrence in a project session; resolves with the session id
   * once the run session exists (turn outcome arrives via onRunSettled). */
  executeRun(input: {
    automation: ProjectAutomation
    occurrenceTs: string
    makeupOf?: string
    runId: string
  }): Promise<{ sessionId: string }>
  /** Session → project/label/status snapshot for trigger matching. */
  getSessionContext(sessionId: string): { projectId?: string; labels?: string[]; sessionStatus?: string } | null
  /** POO-499 (PA-NOTIFY): the automation→bell lane (SessionRuntimeHooks.
   *  onAutomationEvent). Fire-and-forget facts only — see the header. */
  notifyAutomationEvent(event: ProjectAutomationNotificationEvent): void
  /** Failure-retry backoff (D6). Injectable so tests can drive the retry
   * ladder in milliseconds; production defaults to 1 m / 5 m. */
  retryDelaysMs?: readonly number[]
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
}

interface CachedDefinition {
  projectId: string
  automation: ProjectAutomationWithRecords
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
  private running = false
  private runSeq = 0

  constructor(deps: ProjectAutomationSchedulerDeps) {
    this.deps = deps
  }

  /** The active retry ladder (production default 1 m / 5 m; tests inject). */
  private get retryDelays(): readonly number[] {
    return this.deps.retryDelaysMs ?? RETRY_DELAYS_MS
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
  }

  isRunning(): boolean {
    return this.running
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

  /** Manual run (编辑器「立即运行」/ 记录里的「重跑这一次」): ts = now. */
  async runNow(automationId: string): Promise<{ accepted: boolean; sessionId?: string; reason?: string }> {
    const cached = this.definitions.get(automationId)
    if (!cached) {
      await this.refreshDefinitions()
      const retry = this.definitions.get(automationId)
      if (!retry) return { accepted: false, reason: '任务不存在或不可见' }
    }
    const target = cached ?? this.definitions.get(automationId)
    if (!target) return { accepted: false, reason: '任务不存在或不可见' }
    if (!target.automation.enabled) return { accepted: false, reason: '任务已暂停' }
    const projectId = target.projectId
    const automationId2 = target.automation.id
    const occurrenceTs = new Date(Date.now()).toISOString()
    const claimed = await this.deps.getAdmin().claimProjectAutomationRun(projectId, automationId2, {
      scheduledTs: occurrenceTs,
      device: this.deps.getDevice(),
    })
    if (!claimed.claimed) return { accepted: false, reason: '任务正在另一台设备运行，或该次已有记录' }
    const runId = this.nextRunId()
    this.pending.set(runId, {
      runId,
      automationId: automationId2,
      projectId,
      occurrenceTs,
      attempt: 0,
    })
    try {
      const { sessionId } = await this.deps.executeRun({
        automation: target.automation,
        occurrenceTs,
        runId,
      })
      this.pending.set(runId, { ...(this.pending.get(runId) as PendingRun), runId })
      return { accepted: true, sessionId }
    } catch (error) {
      await this.writeFailure(projectId, automationId2, occurrenceTs, error)
      this.pending.delete(runId)
      return { accepted: true, reason: '运行失败，已记录' }
    }
  }

  /** Trigger path (D5): called from the SessionManager metadata funnel. */
  async onSessionMetadataChange(
    workspaceId: string,
    sessionId: string,
    snapshot: { labels?: string[]; sessionStatus?: string },
  ): Promise<void> {
    const accountId = this.deps.getAccountId()
    if (!accountId || !this.running) return
    if (this.definitions.size === 0) return
    const context = this.deps.getSessionContext(sessionId)
    if (!context?.projectId) return
    for (const cached of this.definitions.values()) {
      const def = cached.automation
      if (cached.projectId !== context.projectId) continue
      if (def.kind !== 'triggered' || !def.trigger || !def.enabled || def.pausedReason) continue
      if (def.createdByAccountId !== accountId) continue
      if (def.trigger.event === 'labelAdd' && def.trigger.labelId && (snapshot.labels ?? []).includes(def.trigger.labelId)) {
        await this.dispatchOccurrence(def, cached.projectId, new Date(Date.now()).toISOString(), { isManual: false })
      } else if (def.trigger.event === 'sessionStatus' && def.trigger.status && snapshot.sessionStatus === def.trigger.status) {
        await this.dispatchOccurrence(def, cached.projectId, new Date(Date.now()).toISOString(), { isManual: false })
      }
    }
  }

  /** Turn settlement (SessionManager hook): write the record for the run. */
  async onRunSettled(
    runId: string,
    outcome: { status: 'ok' | 'failed'; summary?: string; reason?: string; sessionId?: string },
  ): Promise<void> {
    const pending = this.pending.get(runId)
    if (!pending) return
    this.pending.delete(runId)
    const record: AppendAutomationRunRecordInput = {
      ts: pending.occurrenceTs,
      status: outcome.status === 'failed' ? 'failed' : 'ok',
      result: outcome.status === 'ok' ? outcome.summary : undefined,
      reason: outcome.status === 'failed' ? (outcome.reason ?? '运行失败') : undefined,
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
    this.pending.set(next.runId, next)
    try {
      await this.deps.executeRun({
        automation: cached.automation,
        occurrenceTs: pending.occurrenceTs,
        makeupOf: pending.makeupOf,
        runId: next.runId,
      })
    } catch (error) {
      await this.writeFailure(cached.projectId, cached.automation.id, pending.occurrenceTs, error)
      this.pending.delete(next.runId)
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
    const claim = await this.deps.getAdmin().claimProjectAutomationRun(projectId, def.id, {
      scheduledTs: occurrenceTs,
      device: this.deps.getDevice(),
    })
    if (!claim.claimed) {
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
    } catch (error) {
      await this.writeFailure(projectId, def.id, occurrenceTs, error, options.makeupOf)
      this.pending.delete(runId)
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
