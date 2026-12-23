/**
 * POO-481 unit U1 — the worker plan (task list) state's PURE core.
 *
 * No SDK imports, no I/O, no clock: plain data in → plain data out, so the
 * `todo` snapshot matching rules, the rejection semantics, the supersede
 * rule, the four-state action prediction and the progress (credited)
 * counting are unit-testable without a subprocess (plan-state.test.ts). The
 * orchestration that FEEDS this module is the worker's plan store
 * (plan-store.ts, unit U2); the continuation DECISIONS that consume the
 * prediction are wired in unit U3 (plan §5).
 *
 * Rules implemented here (plan §1):
 *  - Matching: a snapshot entry with an `id` that hits an unmatched item
 *    reuses the server id; otherwise an exact trim-content match reuses it;
 *    otherwise the entry is a NEW item `t<nextSeq>`.
 *  - Rejection (list unchanged, error text to the model): schema validation
 *    failure, or the snapshot MISSING any existing item — the error lists
 *    the missing steps and the full current table. There is NO delete path;
 *    rename/reorder goes through the item's `id`.
 *  - Supersede: a snapshot that overlaps the current list NOWHERE (no id,
 *    no content hit) starts a NEW list; the old one is superseded.
 *  - Progress: a step's FIRST transition to completed sets `credited` and
 *    counts as progress; the model may move completed back — `credited`
 *    stays. Verification reopen clears status AND credited for the failed
 *    steps so redoing them can count again (plan §3).
 */
import { PLAN_LIMITS } from './params.ts';
import type { PlanItem, PlanItemStatus } from '../../../shared/src/protocol/plan.ts';
import { planItemMarker } from '../../../shared/src/protocol/plan.ts';

// The `[x] [~] [ ] [!]` marker moved to the shared protocol (POO-481 U4: the
// main process' re-injection reminder renders the same lines) — re-exported
// here so the worker's existing importers keep their import path.
export { planItemMarker };

/** One `todo` tool call entry — exactly the wire shape the model sends (plan §1). */
export interface PlanSnapshotEntry {
  id?: string;
  content: string;
  status: PlanItemStatus;
  activeForm?: string;
}

/** The worker-side list state the snapshot applies to. `nextSeq` is per list: a new list restarts at `t1`. */
export interface PlanStateInput {
  items: readonly PlanItem[];
  nextSeq: number;
}

export type ApplyTodoSnapshotResult =
  | {
      ok: true;
      /** The new full list in SNAPSHOT order (server ids preserved for matched steps). */
      items: PlanItem[];
      nextSeq: number;
      /** True when the snapshot started a NEW list replacing the old one (plan §1 supersede). */
      superseded: boolean;
      /** Steps whose `credited` flipped false→true this apply (the round's progress signal). */
      newlyCompleted: number;
      /** Rendered `[t3] [~] content` lines of the new list. */
      lines: string[];
      doneCount: number;
      totalCount: number;
    }
  | { ok: false; error: string }

const PLAN_ITEM_STATUSES: readonly PlanItemStatus[] = ['pending', 'in_progress', 'completed', 'awaiting_confirmation'];

/** The `todo` tool's model-visible description (plan §1) — verbatim, single source of truth for the tool definition. */
export const PLAN_TOOL_DESCRIPTION =
  'Create or update the task\'s step list. Send the COMPLETE list every time. '
  + 'Use it for tasks with 3 or more steps: list the steps first, set one to in_progress when you start it, '
  + 'completed as soon as it is done. '
  + 'status: pending | in_progress | completed | awaiting_confirmation '
  + '(only when a step needs the user\'s decision, approval or answer — then ask and stop). '
  + 'activeForm: optional present-progressive label for the user while in_progress, in the user\'s language, ending with … '
  + '(e.g. 正在写患者建档页…). Existing steps cannot be removed; to rename or reorder one, pass its id. Max 50 steps.'

/** One rendered line of the list body: `[t3] [~] 内容`. */
export function renderPlanItemLine(item: Pick<PlanItem, 'id' | 'content' | 'status'>): string {
  return `[${item.id}] ${planItemMarker(item.status)} ${item.content}`;
}

export function renderPlanItemLines(items: readonly PlanItem[]): string[] {
  return items.map(renderPlanItemLine);
}

export function countDone(items: readonly PlanItem[]): number {
  return items.filter(item => item.status === 'completed').length;
}

export function countRemaining(items: readonly PlanItem[]): number {
  return items.length - countDone(items);
}

function isPlanItemStatus(value: unknown): value is PlanItemStatus {
  return typeof value === 'string' && (PLAN_ITEM_STATUSES as readonly string[]).includes(value);
}

interface NormalizedEntry {
  id?: string
  content: string
  status: PlanItemStatus
  activeForm?: string
}

/** Schema-level validation + normalization (trim). Returns the rejection text instead of throwing (plan §1 拒绝语义). */
function normalizeEntries(entries: readonly unknown[]): { entries: NormalizedEntry[] } | { error: string } {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { error: 'todos must be a non-empty array — send the COMPLETE list every time.' };
  }
  if (entries.length > PLAN_LIMITS.maxItems) {
    return { error: `at most ${PLAN_LIMITS.maxItems} steps are allowed (got ${entries.length}).` };
  }
  const normalized: NormalizedEntry[] = [];
  for (const [index, raw] of entries.entries()) {
    if (typeof raw !== 'object' || raw === null) {
      return { error: `step ${index + 1} must be an object with content and status.` };
    }
    const entry = raw as Record<string, unknown>;
    if (typeof entry.content !== 'string' || entry.content.trim().length < 1) {
      return { error: `step ${index + 1} needs non-empty content.` };
    }
    if (entry.content.trim().length > 200) {
      return { error: `step ${index + 1} content must be at most 200 characters.` };
    }
    if (!isPlanItemStatus(entry.status)) {
      return { error: `step ${index + 1} has an invalid status ${JSON.stringify(entry.status)} — use pending | in_progress | completed | awaiting_confirmation.` };
    }
    let activeForm: string | undefined;
    if (entry.activeForm !== undefined) {
      if (typeof entry.activeForm !== 'string') {
        return { error: `step ${index + 1} activeForm must be a string.` };
      }
      if (entry.activeForm.trim().length > 80) {
        return { error: `step ${index + 1} activeForm must be at most 80 characters.` };
      }
      activeForm = entry.activeForm.trim();
    }
    let id: string | undefined;
    if (entry.id !== undefined && entry.id !== null) {
      if (typeof entry.id !== 'string' || entry.id.length < 1) {
        return { error: `step ${index + 1} id must be a non-empty string when provided.` };
      }
      if (entry.id.length > 64) {
        return { error: `step ${index + 1} id must be at most 64 characters.` };
      }
      id = entry.id;
    }
    normalized.push({ id, content: entry.content.trim(), status: entry.status, activeForm });
  }
  return { entries: normalized };
}

/**
 * The rejection text for a snapshot that dropped existing steps (plan §1):
 * the missing steps AND the full current table, so the model can resend a
 * complete list.
 */
function buildMissingStepsError(missing: readonly PlanItem[], current: readonly PlanItem[]): string {
  const lines = [
    'Rejected — the snapshot is missing existing steps: '
      + missing.map(item => `[${item.id}] ${item.content}`).join('; ')
      + '. Existing steps cannot be removed — send the COMPLETE list every time. Current steps:',
    ...renderPlanItemLines(current),
  ];
  return lines.join('\n');
}

/**
 * Apply one `todo` snapshot to the worker list state (plan §1). The list is a
 * FULL snapshot: matched steps update in place (rename/reorder through
 * `id`), unmatched steps are new, missing steps REJECT the whole snapshot.
 */
export function applyTodoSnapshot(state: PlanStateInput, entries: readonly unknown[]): ApplyTodoSnapshotResult {
  const normalized = normalizeEntries(entries);
  if ('error' in normalized) {
    return { ok: false, error: `Rejected — ${normalized.error} The list was left unchanged.` };
  }

  // Supersede check first (plan §1): a non-empty current list that the
  // snapshot does not overlap AT ALL (no id hit, no content hit) starts a
  // fresh list — the caller retires the old record as superseded.
  const current = state.items;
  const overlapsCurrent = current.length > 0 && normalized.entries.some(entry => {
    if (entry.id !== undefined && current.some(item => item.id === entry.id)) return true;
    return current.some(item => item.content === entry.content);
  });
  if (current.length > 0 && !overlapsCurrent) {
    const items: PlanItem[] = normalized.entries.map((entry, index) => ({
      id: `t${index + 1}`,
      content: entry.content,
      status: entry.status,
      credited: entry.status === 'completed',
      ...(entry.activeForm !== undefined ? { activeForm: entry.activeForm } : {}),
    }));
    return {
      ok: true,
      items,
      nextSeq: items.length + 1,
      superseded: true,
      newlyCompleted: items.filter(item => item.credited).length,
      lines: renderPlanItemLines(items),
      doneCount: countDone(items),
      totalCount: items.length,
    };
  }

  // Update path: sequential matching — id first, then exact trim content.
  const matched = new Set<number>();
  const items: PlanItem[] = [];
  let newlyCompleted = 0;
  let nextSeq = state.nextSeq;
  for (const entry of normalized.entries) {
    let sourceIndex = -1;
    if (entry.id !== undefined) {
      for (let i = 0; i < current.length; i++) {
        if (!matched.has(i) && current[i]!.id === entry.id) { sourceIndex = i; break; }
      }
    }
    if (sourceIndex === -1) {
      for (let i = 0; i < current.length; i++) {
        if (!matched.has(i) && current[i]!.content === entry.content) { sourceIndex = i; break; }
      }
    }
    if (sourceIndex === -1) {
      // New step.
      const item: PlanItem = {
        id: `t${nextSeq++}`,
        content: entry.content,
        status: entry.status,
        credited: entry.status === 'completed',
        ...(entry.activeForm !== undefined ? { activeForm: entry.activeForm } : {}),
      };
      if (item.credited) newlyCompleted += 1;
      items.push(item);
      continue;
    }
    matched.add(sourceIndex);
    const source = current[sourceIndex]!;
    // First completion credits the step (plan §3); the model moving a
    // completed step back never un-credits it.
    if (entry.status === 'completed' && !source.credited) newlyCompleted += 1;
    items.push({
      id: source.id,
      content: entry.content,
      status: entry.status,
      credited: source.credited || entry.status === 'completed',
      ...(entry.activeForm !== undefined ? { activeForm: entry.activeForm } : (source.activeForm !== undefined ? { activeForm: source.activeForm } : {})),
    });
  }

  // Rejection: the snapshot dropped existing steps (plan §1).
  const missing = current.filter((_, index) => !matched.has(index));
  if (missing.length > 0) {
    return { ok: false, error: buildMissingStepsError(missing, current) };
  }

  return {
    ok: true,
    items,
    nextSeq,
    superseded: false,
    newlyCompleted,
    lines: renderPlanItemLines(items),
    doneCount: countDone(items),
    totalCount: items.length,
  };
}

/** What the tool returns to the model after an accepted snapshot (plan §1 返回文本). */
export function buildTodoToolResultText(items: readonly PlanItem[], isNewList: boolean): string {
  const lines = [`Task list updated — ${countDone(items)} of ${items.length} done.`];
  if (isNewList) {
    lines.push('Follow-through is on: keep working until every step is completed; do not stop to ask whether to continue.');
  }
  lines.push(...renderPlanItemLines(items));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The four-state action prediction (plan §3 自主停下判定) — the runtime's
// agent_end decision reads this instead of re-inlining the table. Pure.
// ---------------------------------------------------------------------------

export type PlanActionPrediction =
  | { kind: 'awaiting' }
  | { kind: 'stop_no_progress' }
  | { kind: 'nudge' }
  | { kind: 'verify' }
  | { kind: 'complete' }

export interface PredictPlanActionOptions {
  /** `TURN_RUNTIME_FLAGS.planVerification === false` → an all-done list ends the turn directly. */
  verificationEnabled: boolean;
}

export function predictPlanAction(
  items: readonly PlanItem[],
  noProgressRounds: number,
  options: PredictPlanActionOptions,
): PlanActionPrediction {
  if (items.length === 0) return { kind: 'complete' };
  if (items.some(item => item.status === 'awaiting_confirmation')) return { kind: 'awaiting' };
  const remaining = items.filter(item => item.status !== 'completed');
  if (remaining.length > 0) {
    return noProgressRounds >= PLAN_LIMITS.noProgressRounds ? { kind: 'stop_no_progress' } : { kind: 'nudge' };
  }
  return options.verificationEnabled ? { kind: 'verify' } : { kind: 'complete' };
}

// ---------------------------------------------------------------------------
// The independent verification verdict parser (plan §3/§6). U5's real query
// produces the verdict on the main process side; the WORKER applies the
// strict parse to the `plan_verify_response.verdict` to decide pass / fail /
// error, so the same rules run on both ends of the wire. Pure.
// ---------------------------------------------------------------------------

export type PlanVerificationOutcome =
  | { kind: 'passed' }
  | { kind: 'failed'; failedIds: string[]; failed: Array<{ id: string; content: string; note?: string }> }
  | { kind: 'error' };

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

// ---------------------------------------------------------------------------
// Verification reopen (plan §3): failed steps go back to pending AND lose
// their credit, so redoing them counts as progress again. Passed steps stay
// completed and credited.
// ---------------------------------------------------------------------------

export function reopenFailedPlanItems(
  items: readonly PlanItem[],
  failedIds: ReadonlySet<string>,
): { items: PlanItem[]; reopened: number } {
  let reopened = 0;
  const next = items.map(item => {
    if (!failedIds.has(item.id) || item.status === 'pending') return item;
    reopened += 1;
    return { ...item, status: 'pending' as const, credited: false };
  });
  return { items: next, reopened };
}
