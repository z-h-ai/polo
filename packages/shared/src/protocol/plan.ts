/**
 * POO-481 Plan protocol — the authoritative task-list (plan) state contract.
 *
 * The worker (pi-agent-server) owns the LIVE list: the model writes it through
 * the `todo` tool and the worker reports it as `polo_plan_update` events. The
 * main process keeps a persisted copy (ManagedSession.plan), feeds it back as
 * the per-turn `prompt.plan` field, and owns facts / writtenPaths plus the
 * pause / resume / cold-start transitions. Everything here is structural and
 * JSON-serializable so it can travel the worker↔main wire (plan §4) and the
 * session projection to the renderer.
 *
 * Backward compatibility: a session without plan fields is an ordinary chat
 * session. Consumers MUST treat a missing/`null` plan as "no list" and never
 * synthesize one from partial data (plan §11: no-`plan` prompts keep the
 * v0.91.0 behaviour byte-for-byte).
 */

/** The four item states (plan §1/§2). `awaiting_confirmation` is the explicit "waiting on the user" state — the runtime never nudges while one exists. */
export type PlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'awaiting_confirmation'

/**
 * One step of the list. `id` is server-assigned (`t<seq>`) and STABLE across
 * snapshots: the model references it to rename/reorder an existing step.
 * `credited` marks that the step's FIRST completion has already been counted
 * as progress (a round with at least one credit resets the no-progress
 * counter); it is never un-credited by the model moving the status back.
 */
export interface PlanItem {
  id: string
  /** 1..200 chars after trim (plan §1 tool schema). */
  content: string
  /** ≤80 chars; present-progressive label shown while in_progress. */
  activeForm?: string
  status: PlanItemStatus
  credited: boolean
}

/** Lifecycle of a plan list. Terminal for the strip: `completed` / `superseded`. */
export type PlanStatus = 'active' | 'paused' | 'stopped' | 'completed' | 'superseded'

/** Why the list paused. The user's explicit Stop wins over everything (plan §3: paused(user_stop) never auto-resumes). */
export type PlanPauseReason = 'user_stop' | 'app_quit' | 'error'

/**
 * Why a list ended as `stopped` (non-auto-continue terminals, plan §3): the
 * worker's turn terminal vocabulary minus the completed/aborted rows.
 */
export type PlanStopReason =
  | 'no_progress'
  | 'incomplete'
  | 'thinking_only'
  | 'empty_response'
  | 'stalled'
  | 'no_response'
  | 'compaction_failed'
  | 'error'

/** The bounded per-list trace rows the renderer renders as user-comprehensible lines (「自动续写 · 第 N 步完成后」). */
export type PlanTraceKind = 'continue' | 'compact' | 'nudge' | 'verify_failed'

export interface PlanTraceRow {
  kind: PlanTraceKind
  /** compact rows only: whether the compaction ran before or during a step. */
  phase?: 'pre' | 'mid'
  /** How many steps were done at the trace point. */
  done: number
  /**
   * verify_failed rows only: how many items failed THAT verification (the
   * failedIds.length at reopen time). Written since the field existed — the
   * redo round may GROW the list, which breaks the renderer's old
   * total − done estimate; rows without the field (old sessions) still fall
   * back to it.
   */
  failedCount?: number
}

/**
 * One server-captured execution fact (main-process written, reused from the
 * goal pipeline's summarize/redact helpers, plan §6). The model has no field
 * in any tool schema that writes here — these are host facts, not claims.
 */
export interface PlanFact {
  seq: number
  toolName: string
  inputSummary: string
  resultSummary?: string
  isError?: boolean
}

/**
 * The authoritative plan record. Ownership split (plan §2): the worker writes
 * items / counters / trace / status; the main process writes facts /
 * writtenPaths and the pause / resume / cold-start transitions. A worker
 * snapshot never carries main-owned data — the main process merges it onto
 * its copy (same id → keep facts/writtenPaths, replace the rest).
 */
export interface PlanRecord {
  id: string
  status: PlanStatus
  pauseReason?: PlanPauseReason
  stopReason?: PlanStopReason
  /** ≤2000 chars — the user message of the turn that created the list. */
  objective: string
  /** ≤50 items (PLAN_LIMITS.maxItems). */
  items: PlanItem[]
  /** 0..2 — consecutive self-stops without a first completion (PLAN_LIMITS.noProgressRounds). */
  noProgressRounds: number
  /** Consecutive failed verifications (PLAN_LIMITS.verifyFailures). */
  verificationFailures: number
  /** ≤40 rows, bounded (PLAN_LIMITS.trace). */
  trace: PlanTraceRow[]
  /** ≤20 paths, main-process written. */
  writtenPaths: string[]
  /** ≤40 facts, main-process written (bounded, reused goal summarization/redaction). */
  facts: PlanFact[]
  createdAt: number
  updatedAt: number
  /** Worker bumps +1 on every list change; main bumps +1 on its own transitions. */
  revision: number
  /** The turn whose request produced the latest list state. */
  turnId?: string
}

/**
 * Per-session plan projection: what events / RPC hand to clients. `revision`
 * is MONOTONIC PER SESSION (bumped on every projection emission) and is the
 * only ordering consumers may trust — a projection with revision ≤ the
 * highest seen must be dropped, exactly like the goal projection.
 */
export interface PlanProjection {
  revision: number
  sessionId: string
  /** `null` = no live list (none yet, completed, or superseded). */
  plan: PlanRecord | null
}

/** True when the list can no longer run or be resumed (the strip stays hidden). */
export function isPlanTerminal(status: PlanStatus): boolean {
  return status === 'completed' || status === 'superseded'
}

/**
 * The `[x] [~] [ ] [!]` marker of one plan item (plan §1/§6/§8) — the single
 * source shared by the worker's tool-return text, the worker's hidden
 * reminders and the main process' re-injection reminder (POO-481 U4).
 */
export function planItemMarker(status: PlanItemStatus): string {
  switch (status) {
    case 'completed': return '[x]'
    case 'in_progress': return '[~]'
    case 'awaiting_confirmation': return '[!]'
    default: return '[ ]'
  }
}

/** Steps that are not `completed` — the strip's "remaining" count and the nudge/verify decisions all read this predicate. */
export function hasUncompletedItems(items: readonly PlanItem[]): boolean {
  return items.some(item => item.status !== 'completed')
}

// ---------------------------------------------------------------------------
// The independent verification verdict parser (plan §3/§6). U5's real query
// produces the verdict on the main process side; the WORKER applies the
// strict parse to the `plan_verify_response.verdict` to decide pass / fail /
// error, so the same rules run on both ends of the wire. Pure.
// (Moved here from the worker's plan-state.ts, POO-481 U5 — same
// planItemMarker precedent: the main process must parse with the identical
// rules and server-core cannot import pi-agent-server.)
// ---------------------------------------------------------------------------

export type PlanVerificationOutcome =
  | { kind: 'passed' }
  | { kind: 'failed'; failedIds: string[]; failed: Array<{ id: string; content: string; note?: string }> }
  | { kind: 'error' }

/**
 * Strict verdict resolution (plan §3 核验): every list id appears EXACTLY
 * once; `overall === 'passed'` AND every item passed → through. Anything
 * else is NOT through, with the failed items being the `passed: false`
 * entries — and when that set is EMPTY (structural violation, missing ids,
 * unparseable verdict, overall==='failed' with no failed entry) the outcome
 * is `error`, which the runtime treats as PASSED per the plan §3 ruling
 * (写 diag，不卡用户).
 */
export function resolveVerificationOutcome(verdict: unknown, items: readonly PlanItem[]): PlanVerificationOutcome {
  if (typeof verdict !== 'object' || verdict === null) return { kind: 'error' };
  const shaped = verdict as { overall?: unknown; items?: unknown };
  if (!Array.isArray(shaped.items)) return { kind: 'error' };
  const entries = new Map<string, { passed: boolean; note?: string }>();
  let structureOk = true;
  for (const raw of shaped.items) {
    if (typeof raw !== 'object' || raw === null) { structureOk = false; continue; }
    const entry = raw as { id?: unknown; passed?: unknown; note?: unknown };
    if (typeof entry.id !== 'string' || typeof entry.passed !== 'boolean') { structureOk = false; continue; }
    if (entries.has(entry.id)) { structureOk = false; continue; } // 恰好出现一次
    entries.set(entry.id, {
      passed: entry.passed,
      ...(typeof entry.note === 'string' && entry.note.length > 0 ? { note: entry.note } : {}),
    });
  }
  const failed = items.filter(item => entries.get(item.id)?.passed === false);
  const wellFormed = items.every(item => entries.has(item.id)) && entries.size === items.length;
  const passed = structureOk && wellFormed && shaped.overall === 'passed' && failed.length === 0;
  if (passed) return { kind: 'passed' };
  if (failed.length === 0) return { kind: 'error' }; // 不通过但没有明确失败项 → 按出错（plan §3）
  return {
    kind: 'failed',
    failedIds: failed.map(item => item.id),
    failed: failed.map(item => {
      const note = entries.get(item.id)!.note;
      return { id: item.id, content: item.content, ...(note !== undefined ? { note } : {}) };
    }),
  };
}
