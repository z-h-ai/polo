/**
 * POO-481 unit U4 — the main-process plan (task list) controller.
 *
 * The worker (pi-agent-server) owns the LIVE list; this module owns the
 * main-process PERSISTED copy (`ManagedSession.plan`) and every main-side
 * transition on it (plan §2 ownership split: the worker writes items /
 * counters / trace / status, the main process writes facts / writtenPaths
 * plus the pause / resume / cold-start transitions). It is the mirror of
 * goal-controller.ts for the plan surface:
 *
 *  - `applyPlanSnapshot` merges one worker `polo_plan_update` snapshot onto
 *    the persisted copy (whole-record replace on a different plan id; same-id
 *    merge that keeps main-owned facts / writtenPaths; the STICKY rule keeps
 *    a `paused(user_stop)` list paused even when a still-draining aborted
 *    turn reports it active again);
 *  - `resolvePlanTurn` is the user-send turn-start decision (plan §3): it
 *    produces the `ChatOptions.planTurn` payload (or nothing at all for
 *    non-eligible turns — the worker-side zero-behaviour contract, plan §11),
 *    flips `awaiting_confirmation` steps back to pending, zeroes the two
 *    counters on resumable turns and derives the reminder directive;
 *  - `buildPlanReminder` renders the per-turn `<system-reminder>` body: the
 *    POO-480 stop hand-off first, then the list, then the per-directive
 *    sentence — one combined frame;
 *  - the PlanController class applies those pure decisions onto real
 *    sessions through the same host seam GoalController uses (persist,
 *    projection publish, cold-start header write).
 *
 * Pure functions are exported for the unit tests; the class holds no plan
 * state of its own — the record lives on the managed session.
 */
import {
  hasUncompletedItems,
  isPlanTerminal,
  planItemMarker,
  type PlanFact,
  type PlanItemStatus,
  type PlanProjection,
  type PlanRecord,
} from '@polo-ai/shared/protocol'
import { LAST_SYSTEM_STOP_FOLLOWS_SENTENCE } from './last-stop-sanitize'

// ---------------------------------------------------------------------------
// Bounded collection sizes (plan §2 — mirrors PLAN_LIMITS on the worker).
// ---------------------------------------------------------------------------

export const PLAN_MAX_FACTS = 40
export const PLAN_MAX_WRITTEN_PATHS = 20

// ---------------------------------------------------------------------------
// The seven reminder directives (plan §6, verbatim sentences).
// ---------------------------------------------------------------------------

export type PlanDirective =
  | 'resume_after_user_stop'
  | 'resume_after_restart'
  | 'resume_after_error'
  | 'change_approach'
  | 'resume_after_system_stop'
  | 'awaiting_answered'

/** Plan §6 directive sentences, verbatim. The `plain` row is the no-directive fallback. */
export const PLAN_DIRECTIVE_SENTENCES: Record<PlanDirective | 'plain', string> = {
  resume_after_user_stop: 'The user had stopped this task earlier and has now chosen to continue it. Pick up from the remaining steps — do not redo completed steps.',
  resume_after_restart: 'The app was restarted while this task was running. Pick up from the remaining steps — do not redo completed steps.',
  resume_after_error: 'The previous run ended unexpectedly. Pick up from the remaining steps — do not redo completed steps.',
  change_approach: 'The previous rounds stopped because two rounds in a row made no progress. Try a different approach for the remaining steps.',
  resume_after_system_stop: 'The previous run stopped before finishing. Continue from the remaining steps and write each remaining piece in small parts.',
  awaiting_answered: 'You marked a step as awaiting the user\'s confirmation; the user has now replied. Continue from that step using their answer.',
  plain: 'Continue from the remaining steps if the message above relates to this task; do not redo completed steps.',
}

// ---------------------------------------------------------------------------
// The per-turn reminder (plan §6 回灌).
// ---------------------------------------------------------------------------

/**
 * One `<system-reminder>` frame carrying the plan re-injection: the POO-480
 * stop hand-off body FIRST (when this send also parks one), then the list
 * lines, then the per-directive sentence. `null` when there is no live list
 * with uncompleted steps — the caller then falls back to the plain stop
 * reminder. This is the SAME entry the stop reminder uses: the caller passes
 * the stop body in so the two share ONE frame (plan §6 合成一块) instead of
 * stacking two hidden blocks on one send.
 */
export function buildPlanReminder(
  plan: Pick<PlanRecord, 'items'> | null | undefined,
  directive: PlanDirective | null,
  stopReminderBody?: string | null,
): string | null {
  if (!plan || plan.items.length === 0 || !hasUncompletedItems(plan.items)) return null
  const done = plan.items.filter(item => item.status === 'completed').length
  const lines: string[] = []
  if (stopReminderBody) lines.push(stopReminderBody, '')
  lines.push(`Current task list (${done} of ${plan.items.length} done):`)
  for (const item of plan.items) {
    lines.push(`- ${planItemMarker(item.status)} ${item.id}: ${item.content}`)
  }
  lines.push('', `${PLAN_DIRECTIVE_SENTENCES[directive ?? 'plain']} ${LAST_SYSTEM_STOP_FOLLOWS_SENTENCE}`)
  return `<system-reminder>${lines.join('\n')}</system-reminder>`
}

// ---------------------------------------------------------------------------
// Turn-start resolution (plan §3 用户发消息起点).
// ---------------------------------------------------------------------------

/** Which sends may carry the plan field (plan §3 合格回合 — NO edit-popover exception). */
export interface PlanTurnEligibility {
  invocationSource: string | undefined
  hidden?: boolean
  isMini?: boolean
  /** The turn got bound to the session's Goal at commit — never a plan turn. */
  goalBound: boolean
}

export interface ResolvedPlanTurn {
  /**
   * The `ChatOptions.planTurn` payload. `undefined` = do NOT send the plan
   * field at all (non-eligible turn — the worker behaves exactly like
   * v0.91.0, plan §11 zero-change contract). `record: null` = eligible but
   * no live list (none yet / completed / superseded) — a list created this
   * turn applies immediately.
   */
  planTurn?: { record: PlanRecord | null; continuation: boolean }
  /** The reminder directive sentence for THIS turn (`null` = the plain continue sentence). */
  directive: PlanDirective | null
  /** Whether the plan reminder rides this turn's effectiveMessage. */
  injectReminder: boolean
  /**
   * The next record to persist + publish when the resolution mutated the
   * list (awaiting flip / counter zeroing); `undefined` = no change.
   */
  nextRecord?: PlanRecord
}

/**
 * The prompt record (plan §4: record 不带 facts). Deep-copied and
 * facts-stripped — main-owned facts never travel to the worker.
 */
export function planPromptRecord(plan: PlanRecord | null): PlanRecord | null {
  if (!plan) return null
  return {
    ...plan,
    items: plan.items.map(item => ({ ...item })),
    trace: plan.trace.map(row => ({ ...row })),
    writtenPaths: [...plan.writtenPaths],
    facts: [],
  }
}

/** The status-derived directive for a resumable record (plan §6). */
function statusDirective(plan: PlanRecord): PlanDirective | null {
  if (plan.status === 'paused') {
    if (plan.pauseReason === 'app_quit') return 'resume_after_restart'
    if (plan.pauseReason === 'error') return 'resume_after_error'
    return null
  }
  if (plan.status === 'stopped') {
    // Review P1-a (E2b): the directive must describe the CURRENT stall. The
    // worker resets `noProgressRounds` the moment the round makes progress —
    // a record stopped(no_progress) with the counter already back at 0 made
    // progress since the stall, so the「两轮没进展，换个做法」sentence would
    // be stale (the user did reply and the model DID move). Only a record
    // still carrying the stall counter claims it.
    if (plan.stopReason === 'no_progress') return plan.noProgressRounds > 0 ? 'change_approach' : 'resume_after_system_stop'
    return 'resume_after_system_stop'
  }
  return null
}

/**
 * The pure turn-start decision (plan §3). `resumeAfterUserStop` is the
 * one-shot marker `planResume` set before its「继续」send — it turns the
 * just-activated list's directive into `resume_after_user_stop`.
 *
 * Non-eligible turns (not desktop, hidden, mini, goal-bound) get NO plan
 * field at all. Eligible turns: `paused(user_stop)` records ride with
 * `continuation: false` and NO reminder (only planResume resumes those);
 * `paused(app_quit|error)` / `stopped` / `active` records continue, with
 * the status returned to `active` (pause / stop reasons cleared — review
 * P1-a), both counters zeroed and awaiting steps flipped back to pending;
 * missing or terminal records ride as `record: null` with `continuation: true`.
 */
export function resolvePlanTurnState(
  plan: PlanRecord | undefined,
  eligibility: PlanTurnEligibility,
  resumeAfterUserStop: boolean,
  now: number,
): ResolvedPlanTurn {
  const eligible = eligibility.invocationSource === 'desktop'
    && eligibility.hidden !== true
    && eligibility.isMini !== true
    && eligibility.goalBound !== true
  if (!eligible) return { directive: null, injectReminder: false }
  const directiveHint: PlanDirective | null = resumeAfterUserStop ? 'resume_after_user_stop' : null
  if (!plan || isPlanTerminal(plan.status)) {
    // No live list: a list the model creates THIS turn applies at once
    // (plan §3 无清单或 completed / superseded → record:null, continuation=true).
    return { planTurn: { record: null, continuation: true }, directive: null, injectReminder: false }
  }
  if (plan.status === 'paused' && plan.pauseReason === 'user_stop') {
    // The user's own Stop wins: no resume, no re-injection — only planResume
    // continues this list (plan §3).
    return {
      planTurn: { record: planPromptRecord(plan), continuation: false },
      directive: null,
      injectReminder: false,
    }
  }
  const next: PlanRecord = { ...plan, items: [...plan.items] }
  let directive: PlanDirective | null = directiveHint
  let mutated = false
  // Review P1-a (E1/E1b/E1c): a list this turn resumes must not STAY
  // paused(app_quit|error) / stopped — the record rides the turn's plan
  // field, the worker works it, and its final snapshot merges back with the
  // old status: the next Stop would then find nothing to pause
  // (pauseForUserStop requires active — the marker degrades to
  // response_interrupted) and the directive sentences would repeat
  // resume_after_restart / change_approach forever. Same shape as
  // PlanController.resume: active, reasons cleared (plan §3 回合后 status=active).
  if (next.status !== 'active' || next.pauseReason !== undefined || next.stopReason !== undefined) {
    next.status = 'active'
    delete next.pauseReason
    delete next.stopReason
    mutated = true
  }
  if (next.items.some(item => item.status === 'awaiting_confirmation')) {
    next.items = next.items.map(item =>
      item.status === 'awaiting_confirmation' ? { ...item, status: 'pending' as PlanItemStatus } : item,
    )
    directive = 'awaiting_answered'
    mutated = true
  }
  if (next.noProgressRounds !== 0) {
    next.noProgressRounds = 0
    mutated = true
  }
  if (next.verificationFailures !== 0) {
    next.verificationFailures = 0
    mutated = true
  }
  if (directive === null) directive = statusDirective(plan)
  if (mutated) {
    next.revision = plan.revision + 1
    next.updatedAt = now
    return {
      planTurn: { record: planPromptRecord(next), continuation: true },
      directive,
      injectReminder: hasUncompletedItems(next.items),
      nextRecord: next,
    }
  }
  return {
    planTurn: { record: planPromptRecord(plan), continuation: true },
    directive,
    injectReminder: hasUncompletedItems(plan.items),
  }
}

// ---------------------------------------------------------------------------
// Worker snapshot merge (plan §6 applyPlanSnapshot).
// ---------------------------------------------------------------------------

/**
 * Merge one worker `polo_plan_update` snapshot onto the persisted copy.
 * Pure: returns the merged record (never mutates `current`).
 *
 *  - different plan id (or no current): WHOLE replace — a new list owns a
 *    fresh record (its facts / writtenPaths arrive empty; the old record's
 *    history lives in the transcript, never merged into the new list);
 *  - same id: accept the worker-owned fields (status / pause / stop reasons,
 *    items, counters, trace, bookkeeping), KEEP the main-owned facts and
 *    writtenPaths no matter what the snapshot carries;
 *  - STICKY: the current record is `paused(user_stop)` and the incoming
 *    status is NOT paused → adopt ONLY the items. A user Stop that landed
 *    while the aborted turn's final snapshots were still draining must never
 *    be un-paused by them.
 */
export function applyPlanSnapshotState(
  current: PlanRecord | undefined,
  snapshot: PlanRecord,
): PlanRecord {
  const incoming: PlanRecord = {
    ...snapshot,
    items: snapshot.items.map(item => ({ ...item })),
    trace: snapshot.trace.map(row => ({ ...row })),
    writtenPaths: [...snapshot.writtenPaths],
    facts: snapshot.facts.map(fact => ({ ...fact })),
  }
  if (!current || current.id !== incoming.id) return incoming
  const sticky = current.status === 'paused'
    && current.pauseReason === 'user_stop'
    && incoming.status !== 'paused'
  if (sticky) {
    return {
      ...current,
      items: incoming.items,
      updatedAt: incoming.updatedAt,
      turnId: incoming.turnId,
      // Review P2-6 (E6): the pause bump (revision +1 at Stop time) must not
      // be rolled back by a still-draining pre-stop snapshot whose revision
      // is older than the pause. The worker's OWN monotonicity is what the
      // next same-id merge expects, so the higher of the two wins.
      revision: Math.max(current.revision, incoming.revision),
    }
  }
  return {
    ...incoming,
    // Main-owned data survives every same-id merge.
    writtenPaths: current.writtenPaths,
    facts: current.facts,
  }
}

/** Remaining (non-completed) step count — the note fields and the pause marker carry it. */
export function countRemainingPlanItems(items: readonly { status: PlanItemStatus }[]): number {
  return items.filter(item => item.status !== 'completed').length
}

/**
 * The written path of one Write/Edit tool call, for `writtenPaths` (plan §6
 * 事实采集). Mirrors goal-controller's local normalizer: MCP tools surface
 * under `mcp__<server>__<tool>`; everything is matched case-insensitively.
 */
export function extractPlanWrittenPath(toolName: string, input: unknown): string | undefined {
  const trimmed = toolName.trim().toLowerCase()
  const normalized = trimmed.startsWith('mcp__')
    ? (trimmed.split('__').pop() || trimmed)
    : trimmed
  if (normalized !== 'write' && normalized !== 'edit') return undefined
  const obj = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const path = typeof obj.file_path === 'string' ? obj.file_path : typeof obj.path === 'string' ? obj.path : undefined
  return path && path.length > 0 ? path : undefined
}

// ---------------------------------------------------------------------------
// The controller (host seam mirrors GoalController).
// ---------------------------------------------------------------------------

export interface PlanControllerHost {
  now(): number
  info(message: string, ...details: unknown[]): void
  warn(message: string, ...details: unknown[]): void
  error(message: string, ...details: unknown[]): void
  /** Debounced in-session persist (the full record, header included). */
  persistSession(sessionId: string): void
  /** Header-only cold-start write — no message hydration at boot. */
  persistPlanMetadataCold(sessionId: string, plan: PlanRecord, revision: number): Promise<void>
  /** Transport: send one `plan_projection` session event. */
  publishProjection(sessionId: string, projection: PlanProjection): void
}

export class PlanController {
  constructor(private readonly host: PlanControllerHost) {}

  // ----------------------------------------------------------
  // Projection
  // ----------------------------------------------------------

  revisionOf(managed: { planProjectionRevision?: number }): number {
    return managed.planProjectionRevision ?? 0
  }

  /** Bump the per-session monotonic revision and publish the projection. */
  publishProjection(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
  ): PlanProjection {
    managed.planProjectionRevision = this.revisionOf(managed) + 1
    const projection: PlanProjection = {
      revision: managed.planProjectionRevision,
      sessionId: managed.id,
      plan: managed.plan ?? null,
    }
    this.host.publishProjection(managed.id, projection)
    return projection
  }

  // ----------------------------------------------------------
  // Worker snapshot intake
  // ----------------------------------------------------------

  /**
   * Consume one worker `polo_plan_update` snapshot: merge onto the persisted
   * copy, persist, publish. Runs on EVERY turn kind — the copy stays in sync
   * with whatever the worker reports; the sticky rule protects a user pause.
   */
  applyPlanSnapshot(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
    snapshot: PlanRecord,
  ): PlanRecord {
    const merged = applyPlanSnapshotState(managed.plan, snapshot)
    managed.plan = merged
    this.host.persistSession(managed.id)
    this.publishProjection(managed)
    return merged
  }

  // ----------------------------------------------------------
  // Turn start
  // ----------------------------------------------------------

  /**
   * The user-send turn-start decision (plan §3). Applies the pure
   * resolution's mutations (awaiting flip, counter zeroing) onto the session,
   * persists + publishes when anything changed, and returns the resolution
   * the send path consumes (prompt payload + reminder inputs).
   */
  resolvePlanTurn(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
    eligibility: PlanTurnEligibility,
    resumeAfterUserStop: boolean,
  ): ResolvedPlanTurn {
    const resolution = resolvePlanTurnState(managed.plan, eligibility, resumeAfterUserStop, this.host.now())
    if (resolution.nextRecord) {
      managed.plan = resolution.nextRecord
      this.host.persistSession(managed.id)
      this.publishProjection(managed)
    }
    return resolution
  }

  // ----------------------------------------------------------
  // Fact collection (plan §6 事实采集)
  // ----------------------------------------------------------

  /**
   * Merge THIS turn's collected facts + written paths into the persisted
   * record at turn end (回合末清单仍在时). Bounded; a no-op without a live
   * record or when nothing new arrived.
   */
  mergeTurnFacts(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
    facts: readonly PlanFact[],
    writtenPaths: readonly string[],
  ): void {
    const plan = managed.plan
    if (!plan) return
    const existingPaths = new Set(plan.writtenPaths)
    const newPaths = writtenPaths.filter(path => !existingPaths.has(path))
    const startSeq = plan.facts.length > 0 ? plan.facts[plan.facts.length - 1]!.seq : 0
    const newFacts = facts.map((fact, index) => ({ ...fact, seq: startSeq + index + 1 }))
    if (newFacts.length === 0 && newPaths.length === 0) return
    managed.plan = {
      ...plan,
      items: plan.items.map(item => ({ ...item })),
      trace: plan.trace.map(row => ({ ...row })),
      facts: [...plan.facts, ...newFacts].slice(-PLAN_MAX_FACTS),
      writtenPaths: [...plan.writtenPaths, ...newPaths].slice(-PLAN_MAX_WRITTEN_PATHS),
      updatedAt: this.host.now(),
    }
    this.host.persistSession(managed.id)
    this.publishProjection(managed)
  }

  // ----------------------------------------------------------
  // Main-owned transitions
  // ----------------------------------------------------------

  /**
   * The user pressed Stop on a standalone turn whose list is active with
   * uncompleted steps (plan §6 Stop): paused(user_stop), own revision bump,
   * persist + publish. The caller owns the guard and the abort ordering
   * (authoritative state BEFORE forceAbort, like the goal pause).
   */
  pauseForUserStop(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
  ): PlanRecord | undefined {
    const plan = managed.plan
    if (!plan || plan.status !== 'active') return undefined
    managed.plan = {
      ...plan,
      items: plan.items.map(item => ({ ...item })),
      trace: plan.trace.map(row => ({ ...row })),
      status: 'paused',
      pauseReason: 'user_stop',
      revision: plan.revision + 1,
      updatedAt: this.host.now(),
    }
    this.host.persistSession(managed.id)
    this.publishProjection(managed)
    return managed.plan
  }

  /**
   * The explicit resume (plan §6 planResume): active, pause/stop reasons
   * cleared, both counters zeroed, own revision bump, persist + publish.
   * The caller owns the processing guard and the「继续」send.
   */
  resume(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
  ): PlanRecord | undefined {
    const plan = managed.plan
    if (!plan || isPlanTerminal(plan.status)) return undefined
    const next: PlanRecord = {
      ...plan,
      items: plan.items.map(item => ({ ...item })),
      trace: plan.trace.map(row => ({ ...row })),
      status: 'active',
      revision: plan.revision + 1,
      updatedAt: this.host.now(),
      noProgressRounds: 0,
      verificationFailures: 0,
    }
    delete next.pauseReason
    delete next.stopReason
    managed.plan = next
    this.host.persistSession(managed.id)
    this.publishProjection(managed)
    return next
  }

  // ----------------------------------------------------------
  // Cold start (plan §6 冷启动)
  // ----------------------------------------------------------

  /**
   * A list found `active` after a restart becomes paused(app_quit) — the
   * crash-to-restart gap never reads as a running list. Header-only write
   * (no message hydration at boot), own revision advance so clients drop any
   * pre-crash projection they still hold.
   */
  async recoverOnColdStart(
    managed: { id: string; plan?: PlanRecord; planProjectionRevision?: number },
  ): Promise<void> {
    const plan = managed.plan
    if (!plan || plan.status !== 'active') return
    managed.plan = {
      ...plan,
      items: plan.items.map(item => ({ ...item })),
      trace: plan.trace.map(row => ({ ...row })),
      status: 'paused',
      pauseReason: 'app_quit',
      revision: plan.revision + 1,
      updatedAt: this.host.now(),
    }
    await this.host.persistPlanMetadataCold(managed.id, managed.plan, this.revisionOf(managed) + 1)
    managed.planProjectionRevision = this.revisionOf(managed) + 1
    this.host.publishProjection(managed.id, {
      revision: managed.planProjectionRevision,
      sessionId: managed.id,
      plan: managed.plan,
    })
    this.host.info(`[plan] cold-start recovery paused ${plan.id} (app_quit) for session ${managed.id}`)
  }
}
