/**
 * POO-481 unit U2 — the worker's in-memory plan (task list) store.
 *
 * ONE list per worker session: the model writes it through the `todo` tool,
 * the store keeps the authoritative live state and reports every accepted
 * change as a `polo_plan_update` event through the injected emitter (the
 * session-server wires it to the `event` envelope with the turn's
 * canonicalTurnId, plan §4). This unit is RECORD + REPORT only — the
 * continuation loop that CONSUMES the state (nudge / verify / stop) is unit
 * U3; the main process keeps its own persisted copy and merges snapshots
 * onto it (plan §2 ownership split: the worker writes items / counters /
 * trace / status, the main process writes facts / writtenPaths — so this
 * store never holds main-owned data and its snapshots always carry empty
 * facts / writtenPaths).
 */
import { applyTodoSnapshot, buildTodoToolResultText, reopenFailedPlanItems, type PlanStateInput } from './plan-state.ts';
import type { PlanItem, PlanRecord, PlanTraceRow } from '../../../shared/src/protocol/plan.ts';
import { PLAN_LIMITS } from './params.ts';

/** The objective is the user message of the turn that created the list (plan §2), bounded like the field cap. */
const OBJECTIVE_MAX_CHARS = 2000;

export interface PlanRecordUpdate {
  record: PlanRecord
  /** Set only on the apply that replaced the previous list (plan §1 supersede). */
  supersededId?: string
}

export interface PlanStoreDeps {
  now(): number
  /** The CURRENT turn's user message — read at list-creation time. */
  currentUserMessage(): string
  /** Wire: send one `polo_plan_update` event. */
  emitUpdate(update: PlanRecordUpdate): void
  debug?(message: string): void
}

/** The per-turn `prompt.plan` field (plan §4). `undefined` = the main process sent no plan → no continuation this turn. */
export interface PlanTurnInput {
  record: PlanRecord | null
  continuation: boolean
}

export interface PlanStoreApplyResult {
  ok: boolean
  /** The tool's model-facing text: the plan §1 return text or the rejection error. */
  text: string
  supersededId?: string
}

export interface WorkerPlanStore {
  /** Turn admission (plan §4): adopt the main process' `prompt.plan` record (if any) and note the continuation flag. */
  beginTurn(plan: PlanTurnInput | undefined, turnId: string): void
  /** Whether THIS turn may auto-continue from the list (plan §11: only a prompt that carried `plan.continuation` may). */
  continuationActive(): boolean
  applySnapshot(entries: readonly unknown[], turnId: string): PlanStoreApplyResult
  getRecord(): PlanRecord | null
  getSupersededId(): string | null
  /**
   * U3 surface — a worker-owned status transition (stop / complete / …),
   * recorded on the live record with its own update emission. U2 never calls
   * it (the continuation loop is U3); it exists so status transitions and
   * their emissions have exactly one shape.
   */
  setStatus(
    status: PlanRecord['status'],
    extra: { pauseReason?: PlanRecord['pauseReason']; stopReason?: PlanRecord['stopReason'] },
    turnId: string,
  ): void
  /**
   * U3 surface (plan §3 进展计数) — one autonomous-stop round accounting:
   * progress (any item's FIRST completion in the round) resets the
   * no-progress counter to 0; a no-progress round bumps it by 1 (capped at
   * PLAN_LIMITS.noProgressRounds). Returns the new count; emits an update
   * only when the value changed.
   */
  countNoProgressRound(progressed: boolean, turnId: string): number
  /**
   * U3 surface (plan §3 核验不通过) — a failed verification: the failed steps
   * reopen to pending AND lose their credit (so redoing them counts as
   * progress again), verificationFailures +1 and noProgressRounds +1 (the
   * failed round made no progress). Emits its own update.
   */
  reopenVerificationFailures(
    failedIds: readonly string[],
    turnId: string,
  ): { items: PlanItem[]; reopened: number }
  /**
   * U3 surface (plan §2 trace) — append one bounded trace row (last
   * PLAN_LIMITS.trace rows kept). No-op without a live record.
   */
  recordTrace(row: PlanTraceRow, turnId: string): void
}

/** Next seq for `t<n>` ids: one past the highest numeric suffix in the list (main-adopted lists can start anywhere). */
function deriveNextSeq(items: readonly { id: string }[]): number {
  let max = 0;
  for (const item of items) {
    const match = /^t(\d+)$/.exec(item.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

/**
 * Trailing sequence of a plan record id in the RESTART-SAFE format
 * `plan-<base36 ms>-<n>` (plan §2, what `freshRecord` mints). Only the new
 * format is recognized — a foreign-shaped id returns null and leaves the
 * counter alone. The old worker-lifetime `plan-<n>` shape (no middle
 * segment) does not match either: with the timestamp in the id, a restarted
 * worker's counter starting back at 1 can never collide with an older
 * record, which is exactly why the format exists (main-session ruling:
 * worker-lifetime counters collided with the main process' persisted
 * plan-1/plan-2 after a restart, and turns without the plan field minted
 * ids too).
 */
function parseIdSeq(id: string): number | null {
  const match = /^plan-[a-z0-9]+-(\d+)$/.exec(id);
  return match ? Number(match[1]) : null;
}

export function createPlanStore(deps: PlanStoreDeps): WorkerPlanStore {
  let record: PlanRecord | null = null;
  /** The most recent supersede, reported once on the apply that caused it. */
  let supersededId: string | null = null;
  /** In-process plan id sequence (the trailing `-<n>` of the minted id). */
  let planSeq = 0;
  let turnContinuation = false;

  const debug = (message: string) => deps.debug?.(`[plan-store] ${message}`);

  function freshRecord(turnId: string, items: PlanRecord['items']): PlanRecord {
    planSeq += 1;
    const now = deps.now();
    return {
      // Restart-safe id (main-session ruling): `plan-<base36 ms>-<n>` — the
      // millisecond segment separates worker lifetimes (a restart's fresh
      // counter can never re-mint an older record's id), the in-process `n`
      // separates records created within the same millisecond. Length ≤32.
      id: `plan-${now.toString(36)}-${planSeq}`,
      status: 'active',
      objective: deps.currentUserMessage().slice(0, OBJECTIVE_MAX_CHARS),
      items,
      noProgressRounds: 0,
      verificationFailures: 0,
      trace: [],
      writtenPaths: [],
      facts: [],
      createdAt: now,
      updatedAt: now,
      // The creating applySnapshot bumps to 1 right after — creation IS the
      // first list change (plan §2: worker 每次改清单 +1). A list replacing
      // an adopted record continues from THAT record's revision, so the new
      // plan id's revisions never start below what the main process has
      // already seen (review P1-a: adopted revision 7 must not reset to 1).
      revision: record?.revision ?? 0,
      turnId,
    };
  }

  return {
    beginTurn(plan, turnId) {
      // No `plan` field (plan §11): the worker keeps its list for recording +
      // reporting but this turn never auto-continues.
      turnContinuation = plan?.continuation ?? false;
      if (plan !== undefined && plan.record === null) {
        // Explicit "no live list" (plan §3 resolvePlanTurn: 无清单或
        // completed / superseded → record:null). Drop the local copy so a
        // stale completed/superseded list can neither feed the continuation
        // judgement (review P1-b: completed→核验 misread) nor reject a
        // brand-new list through the missing-steps rule; `continuation`
        // stays valid — a list created in THIS turn applies at once.
        record = null;
        debug('cleared local record (main sent record:null)');
      } else if (plan?.record) {
        // Adopt the main process' persisted copy as the live state (e.g.
        // after a worker restart). The worker copy never carries main-owned
        // data — facts / writtenPaths reset to empty on this side.
        record = { ...plan.record, facts: [], writtenPaths: [] };
        // Keep the id counter AHEAD of the adopted id: a worker restarted
        // mid-list must never mint the same plan id again — a zero-overlap
        // replacement would otherwise emit id === supersededId (self-refer-
        // encing) and, on the main side, hit the same-id merge instead of
        // the supersede path (review P1-a).
        const adoptedSeq = parseIdSeq(record.id);
        if (adoptedSeq !== null && adoptedSeq > planSeq) planSeq = adoptedSeq;
        debug(`adopted plan ${record.id} (status=${record.status}, items=${record.items.length}, continuation=${turnContinuation})`);
      }
      if (record) record.turnId = turnId;
    },

    continuationActive() {
      return turnContinuation;
    },

    applySnapshot(entries, turnId) {
      const state: PlanStateInput = record
        ? { items: record.items, nextSeq: deriveNextSeq(record.items) }
        : { items: [], nextSeq: 1 };
      const result = applyTodoSnapshot(state, entries);
      if (!result.ok) {
        debug(`snapshot rejected: ${result.error.split('\n')[0]}`);
        return { ok: false, text: result.error };
      }
      const supersededNow = result.superseded;
      if (supersededNow) {
        supersededId = record?.id ?? null;
        record = freshRecord(turnId, result.items);
      } else if (record === null) {
        record = freshRecord(turnId, result.items);
      } else {
        record.items = result.items;
      }
      record.revision += 1;
      record.updatedAt = deps.now();
      record.turnId = turnId;
      const emittedSupersededId = supersededNow ? (supersededId ?? undefined) : undefined;
      debug(`applied snapshot: plan=${record.id} done=${result.doneCount}/${result.totalCount}${emittedSupersededId ? ` superseded=${emittedSupersededId}` : ''}`);
      deps.emitUpdate({ record: { ...record }, ...(emittedSupersededId ? { supersededId: emittedSupersededId } : {}) });
      return {
        ok: true,
        // 新建 = replaced list (supersede) or the very first list — both get the follow-through sentence (plan §1).
        text: buildTodoToolResultText(result.items, supersededNow || state.items.length === 0),
        ...(emittedSupersededId ? { supersededId: emittedSupersededId } : {}),
      };
    },

    getRecord() {
      return record ? { ...record } : null;
    },

    getSupersededId() {
      return supersededId;
    },

    setStatus(status, extra, turnId) {
      if (record === null) return;
      record.status = status;
      if (extra.pauseReason !== undefined) record.pauseReason = extra.pauseReason; else delete record.pauseReason;
      if (extra.stopReason !== undefined) record.stopReason = extra.stopReason; else delete record.stopReason;
      record.revision += 1;
      record.updatedAt = deps.now();
      record.turnId = turnId;
      debug(`status → ${status}`);
      deps.emitUpdate({ record: { ...record } });
    },

    countNoProgressRound(progressed, turnId) {
      if (record === null) return 0;
      const next = progressed ? 0 : Math.min(record.noProgressRounds + 1, PLAN_LIMITS.noProgressRounds);
      if (next === record.noProgressRounds) return next;
      record.noProgressRounds = next;
      record.revision += 1;
      record.updatedAt = deps.now();
      record.turnId = turnId;
      debug(`noProgressRounds → ${next}`);
      deps.emitUpdate({ record: { ...record } });
      return next;
    },

    reopenVerificationFailures(failedIds, turnId) {
      if (record === null) return { items: [], reopened: 0 };
      const { items, reopened } = reopenFailedPlanItems(record.items, new Set(failedIds));
      record.items = items;
      record.verificationFailures += 1;
      record.noProgressRounds = Math.min(record.noProgressRounds + 1, PLAN_LIMITS.noProgressRounds);
      record.revision += 1;
      record.updatedAt = deps.now();
      record.turnId = turnId;
      debug(`verification failed: reopened=${reopened}, verificationFailures=${record.verificationFailures}, noProgressRounds=${record.noProgressRounds}`);
      deps.emitUpdate({ record: { ...record } });
      return { items: [...record.items], reopened };
    },

    recordTrace(row, turnId) {
      if (record === null) return;
      record.trace = [...record.trace, row].slice(-PLAN_LIMITS.trace);
      record.revision += 1;
      record.updatedAt = deps.now();
      record.turnId = turnId;
      debug(`trace + ${row.kind}`);
      deps.emitUpdate({ record: { ...record } });
    },
  };
}
