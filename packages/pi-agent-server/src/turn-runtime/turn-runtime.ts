/**
 * POO-479 unit 3 — the worker turn runtime: ONE owner per user-visible turn.
 *
 * The engine's autonomy is pinned OFF (POO-479 unit 2), so from here on
 * "when to compact / whether to resend" is decided exactly here, in the only
 * place that sees every SDK event and can decide synchronously at agent_end.
 * The loop (plan §4 unit 3):
 *
 *   pre-send compaction (flag + threshold) → session.prompt → drain
 *   loop: judge; terminal → exit; recovering → overflow recovery; drain
 *   finalize: polo_turn_end → the ONE agent_end, exactly once
 *
 * Order contract (plan §8 最易做错 #1): every mid-turn agent_end is HELD
 * (suppressed from forwarding) and exactly ONE final agent_end is released
 * AFTER polo_turn_end. Nothing is forwarded after the terminal. On user or
 * system abort nothing is flushed — the renderer already holds the streamed
 * text. (Merged multi-segment usage arrives with unit 6's continuation
 * paths; unit 3 keeps the per-turn counters on polo_turn_end only.)
 *
 * Overflow verdict = the FINALIZED rule (POO-479 review round), via the
 * shared `isTrueOverflow` (single source of truth): the error matches the SDK
 * overflow word list AND the context occupancy is nearing the window
 * (`contextTokens > contextWindow - reserveTokens`, same formula as the
 * pre-send check). A ladder-exhausted output-limit rejection (usage NOT near
 * the window) surfaces the original error verbatim and NEVER compacts. A
 * true overflow recovers ONCE per turn: session.compact() (it reads the
 * session ENTRIES, which still hold the error) → drop the trailing error
 * assistant from the REBUILT agent state ONCE (without this the resent
 * request would carry the error message; plan §8 最易做错 #3) →
 * session.agent.continue().
 *
 * POO-479 unit 4 review: an overflow-shaped error message_end is HELD from
 * the main process until the recovery verdict is known — the SDK fires it
 * before the loop can judge — and only a SUCCESSFUL recovery discards it
 * (TC-BASE-03: the user never sees the red card for a recovered turn). Every
 * other exit releases it verbatim BEFORE polo_turn_end so the baseline error
 * presentation (and the error-path order) is unchanged.
 *
 * Judgment baseline INVARIANT (POO-479 review B1): 判定集＝本回合 user 消息
 * 之后产生的 assistant，整理重建后重锚 — the verdict set is the assistant
 * messages produced AFTER this turn's user message, anchored by an index
 * into `agent.state.messages` and RE-ANCHORED after every successful
 * compaction (pre-send, and the recovery drop). compact() rebuilds the
 * agent state from the session file, so any index recorded before it can
 * point below/above this turn's reply (long session: array shrinks below the
 * old anchor → the reply is missed → false no_response; short session: array
 * grows and a PREVIOUS turn's assistant lands above the old anchor → with a
 * failed prompt precheck it is misjudged as this turn's completion).
 *
 * Unit 3 deliberately does NOT continue truncated replies: every `length`
 * classification ends the turn as `incomplete` with the classification in
 * `polo_turn_end.reasons` (autoContinue flag preset, path arrives in unit 6/7).
 *
 * POO-480 unit 6 — the continuation path + the forwarding MERGE layer:
 * a `length` stop WITH body text recovers via
 * `session.sendCustomMessage(<hidden reminder>, { triggerTurn: true })`
 * (a `custom_message` entry, display:false — never a user message, never a
 * user bubble; plan §3), ≤ `CONTINUATION_LIMITS.textContinuations` times.
 * The main process must see ONE reply per turn, so the merge layer:
 *  - holds a run-final `length`+text assistant message_end PROACTIVELY (a
 *    continuation candidate — with autoContinue:false or an exhausted budget
 *    it is released verbatim at finalize, the unit 3 presentation unchanged),
 *  - once a continuation commits, holds every assistant message_end + turn_end
 *    of the continuation runs (their text accumulates in the merge buffer),
 *    suppresses the continuation runs' agent_start/turn_start and the reminder
 *    message events, so the adapter's `messageSubTurnId` stays ONE id across
 *    all segments (plan §8 最易做错 #2),
 *  - releases exactly ONE merged message_end at finalize — content = every
 *    segment's text concatenated (plan: 正文＝各段相加), usage via mergeUsage
 *    (input/cacheRead/cacheWrite/totalTokens from the LAST NON-ZERO segment,
 *    output summed and cost ALWAYS present — plan §7 ruling ④ + review P3-2),
 *    `sdkMessageId` from the last segment — followed by its pi_turn_anchor
 *    and the LAST held turn_end (the adapter's per-turn resets must still run
 *    before the next turn), all BEFORE polo_turn_end → agent_end (the order
 *    contract).
 *  - POO-480 review P1-1: a tool boundary inside the merge is a FLUSH point —
 *    a captured segment carrying tool calls releases the accumulated text
 *    immediately as an INTERMEDIATE message_end (stopReason 'toolUse'), so
 *    the streamed text is closed on its own sub-turn id before the tool
 *    events; the final text is still released at finalize (on the new
 *    sub-turn id — nothing dangling, nothing duplicated).
 *  - POO-480 review P1-2: a NON-overflow error during a merge never enters
 *    the buffer (a merged error message_end would make the adapter swallow
 *    the buffered text); it is held and released AFTER the merged body at
 *    finalize — the written body lands, then the red card.
 *  - POO-480 review P2-2: while auto-continue can add runs, EVERY run-final
 *    turn_end is held; only the LAST one is released, at finalize, so the
 *    recovery runs never rotate the adapter's sub-turn ids (the thinking-only
 *    / empty-retry paths included).
 *  - an abort mid-continuation flushes the merged text the same way
 *    (outcome=aborted — the baseline「停止保留已写内容」), swallowing the rest;
 *    the abort/halt bail grants the SDK one bounded grace (P3-3) so the
 *    aborted segment's partial text lands before the release.
 *
 * `polo_turn_status{phase:'continuing', reason, attempt}` goes out on the
 * FIRST continuation of the turn, whatever its kind (plan §3).
 *
 * POO-481 unit U3 — the PLAN (task list) continuation loop rides the same
 * merge machinery (plan §5): a run-final autonomous `stop` whose CURRENT list
 * predicts 催 or 核验 is HELD proactively (the hold gate, before the length
 * candidate); the completed outcome's terminal exit judges the list FIRST —
 * 催 merges the held segment into a plan-nudge continuation, 核验 keeps it
 * held through the `polo_plan_verify` wait (300s deadline, abort gives up),
 * the no-progress stop and the awaiting end finalize with the held reply
 * released. The final plan snapshot always precedes polo_turn_end. The whole
 * loop is inert without deps.plan (no `plan` field / flags off → the
 * pre-plan behaviour byte-for-byte, plan §11).
 *
 * Rollback flags (shared/src/turn-runtime-flags.ts): `overflowRecovery:false`
 * = an overflow-shaped error goes straight down the existing error path (no
 * compaction, no resend); `watchdogs:false` = no first-event / stream-idle /
 * post-compaction timers (the compaction OPERATION keeps its own
 * runCompactionWithDeadline deadline — bounded waits are not a watchdog);
 * `autoContinue:false` = unit 3 behaviour (judge + intercept + record, never
 * continue — the truncated-tool interception of unit 7 is safety behaviour
 * and NOT gated by this flag).
 */
import type { AgentSession, AgentSessionEvent } from '@mariozechner/pi-coding-agent';
import { getOverflowPatterns } from '@mariozechner/pi-ai';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { CONTINUATION_LIMITS, PLAN_LIMITS, resolveTurnRuntimeParams, type TurnRuntimeParams } from './params.ts';
import { RATE_LIMIT_ERROR_PATTERNS } from './output-limit.ts';
import {
  createTurnWatchdogs,
  isOverflowShaped,
  isTrueOverflow,
  judgeStep,
  resolveStepAction,
  reasonFor,
  type AssistantSnapshot,
  type TurnAutoCounters,
  type TurnClock,
  type TurnOutcome,
  type TurnReason,
  type TurnWatchdogs,
  type StepVerdict,
  realTurnClock,
  zeroAutoCounters,
} from './turn-state-machine.ts';
import {
  buildPlanNudgeReminder,
  buildPreDeliverFailedReminder,
  buildPlanVerifyFailedReminder,
  PLAN_SPLIT_REMINDER_TEXT,
  PLAN_VERIFY_ERROR_REMINDER_TEXT,
  TURN_REMINDER_CUSTOM_TYPE,
  TURN_REMINDER_TEXTS,
  type TurnReminderKind,
} from './reminders.ts';
import { countDone, predictPlanAction, resolveVerificationOutcome, type PlanActionPrediction } from './plan-state.ts';
import type { PlanItem, PlanRecord, PlanTraceRow } from '../../../shared/src/protocol/plan.ts';
import { hasUncompletedItems } from '../../../shared/src/protocol/plan.ts';
import type { OutputLimitPolicy } from './output-limit.ts';
import type { ToolTruncationGate } from './tool-truncation.ts';

/** Recovery kind → reminder payload (plan §3/§8): details.kind + the fixed text. The `split` kind rides the text path with the plan-split copy (POO-481 U3). */
const RECOVERY_REMINDER: Record<'text' | 'thinking' | 'empty' | 'split', { kind: TurnReminderKind; content: string }> = {
  text: { kind: 'continue', content: TURN_REMINDER_TEXTS.continue },
  thinking: { kind: 'thinking-retry', content: TURN_REMINDER_TEXTS['thinking-retry'] },
  empty: { kind: 'empty-retry', content: TURN_REMINDER_TEXTS['empty-retry'] },
  split: { kind: 'plan-split', content: PLAN_SPLIT_REMINDER_TEXT },
};
import {
  COMPACTION_LOOP_BREAKER_THRESHOLD,
  dropTrailingErrorAssistant,
  estimateContextTokensOfMessages,
  overflowProximity,
  preSendCompactionDue,
  runCompactionWithDeadline,
  type SerializedCompactions,
} from './compaction.ts';
import { createPiPromptEventDrain } from '../prompt-turn-context.ts';
import type { ReinjectExecutor } from './reinject.ts';

// ---------------------------------------------------------------------------
// mergeUsage (plan §3, restored by POO-480 unit 6 per §7 ruling ④ — unit 3
// removed it because single-segment turns have nothing to merge). One merged
// reply's usage: input / cacheRead / cacheWrite / totalTokens from the LAST
// NON-ZERO segment (the context actually billed there — a trailing aborted
// segment reports zeros and must not zero the reading), output tokens and the
// cost fields summed across every segment (each continuation request billed
// its own output).
// ---------------------------------------------------------------------------

/** Structural shape of the pi-ai assistant usage (no SDK types needed). */
export interface MergedUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
}

export function mergeUsage(usages: readonly MergedUsage[]): MergedUsage | undefined {
  if (usages.length === 0) return undefined;
  const last = usages[usages.length - 1]!;
  // POO-480 review P3-2 (unit 8 review closing): ALL FOUR context fields read
  // the LAST NON-ZERO segment. A trailing aborted/held segment reports zeros
  // across the board (nothing was billed on it) — taking `last.*` blindly
  // would zero the merged reply's context reading exactly when it matters
  // (e.g. the probe N13 shape: the first segment's cacheRead 4800 was the
  // real context, the continuation segment died on an abort before its
  // request was billed).
  // Unit 8 review P3-5, corrected in the review closing: a segment counts as
  // non-empty when ANY of input/cacheRead/cacheWrite is non-zero — NOT input
  // alone, and NOT totalTokens. In pi-ai's accounting input = prompt −
  // cacheRead − cacheWrite, so a segment fully served from cache reports
  // input 0 with cacheRead/cacheWrite carrying the real context; an
  // input-only test would skip that segment and zero the merged reading.
  // totalTokens is excluded because pi-ai computes it as
  // totalTokens = input + output + cacheRead + cacheWrite
  // (openai-completions.js:813): an output-only segment (input 0, output 3,
  // totalTokens 3) has an EMPTY context — counting it non-empty would select
  // it as the context carrier and zero the merged reading again.
  let lastNonZero = last;
  for (let index = usages.length - 1; index >= 0; index--) {
    const usage = usages[index]!;
    if (
      (usage.input ?? 0) !== 0
      || (usage.cacheRead ?? 0) !== 0
      || (usage.cacheWrite ?? 0) !== 0
    ) {
      lastNonZero = usage;
      break;
    }
  }
  const sumCost = (pick: (cost: NonNullable<MergedUsage['cost']>) => number | undefined): number | undefined => {
    let total: number | undefined;
    for (const usage of usages) {
      const value = usage.cost ? pick(usage.cost) : undefined;
      if (typeof value !== 'number') continue;
      total = (total ?? 0) + value;
    }
    return total;
  };
  return {
    input: lastNonZero.input ?? 0,
    cacheRead: lastNonZero.cacheRead ?? 0,
    cacheWrite: lastNonZero.cacheWrite ?? 0,
    totalTokens: lastNonZero.totalTokens ?? 0,
    output: usages.reduce((acc, usage) => acc + (typeof usage.output === 'number' ? usage.output : 0), 0),
    // POO-480 review P3-2: the cost structure is ALWAYS present — zero-valued
    // when the segments carry none. The main-process adapter reads
    // `lastUsage.cost.total` directly on agent_end; a merged message_end
    // without `cost` used to make that read undefined.
    cost: {
      input: sumCost(cost => cost.input) ?? 0,
      output: sumCost(cost => cost.output) ?? 0,
      cacheRead: sumCost(cost => cost.cacheRead) ?? 0,
      cacheWrite: sumCost(cost => cost.cacheWrite) ?? 0,
      total: sumCost(cost => cost.total) ?? 0,
    },
  };
}

/**
 * POO-481 (plan §5) — the plan (task list) continuation surface the turn
 * runtime consumes. The session-server wires it to the worker plan store
 * (plan-store.ts) and the `polo_plan_verify` wire; the scripted-session
 * tests wire it to an in-memory store. Optional so pre-plan turns and the
 * older unit tests need nothing: every plan branch is inert without it.
 */
export interface TurnRuntimePlanDeps {
  /** Plan continuation is valid for THIS turn (plan §11: `autoContinue && planContinuation && prompt.plan.continuation`; session-server also folds in planTool). */
  continuationActive(): boolean
  /** The live worker record (or null — no list yet / cleared by the main process). */
  getRecord(): PlanRecord | null
  /** A worker-owned status transition (plan §3): emits its own `polo_plan_update`. */
  setStatus(
    status: PlanRecord['status'],
    extra: { pauseReason?: PlanRecord['pauseReason']; stopReason?: PlanRecord['stopReason'] },
    turnId: string,
  ): void
  /** One autonomous-stop round accounting (plan §3): progress resets the counter, otherwise +1. Returns the new count. */
  countNoProgressRound(progressed: boolean, turnId: string): number
  /** A failed verification (plan §3): reopen the failed items, bump both counters. */
  reopenVerificationFailures(failedIds: readonly string[], turnId: string): { items: PlanItem[]; reopened: number }
  /** Append one bounded trace row (plan §2). No-op without a live record. */
  recordTrace(row: PlanTraceRow, turnId: string): void
  /**
   * The verification wire (plan §4): emits `polo_plan_verify {requestId}` and
   * resolves with the main process' `plan_verify_response`. `replyExcerpt`
   * carries the first 2 000 chars of the HELD merged reply (plan §5 持有门:
   * the final text is not released until the verification settles, so it can
   * only reach the verifier ON the request — U5 review 必修2).
   */
  planVerify(requestId: string, replyExcerpt?: string): Promise<{ ok: boolean; verdict?: unknown; error?: string }>
  /**
   * POO-481 review (建议5): the wait ended WITHOUT a response (the 300s
   * deadline, or an abort give-up) — the wire may drop the request's resolver
   * so a late `plan_verify_response` cannot linger forever. Optional (the
   * scripted-session tests have no resolver table); session-server implements
   * it as a delete on `pendingPlanVerifies`.
   */
  planVerifyAbandoned?(requestId: string): void
  /** The finalize-time FINAL snapshot emission (plan §4: one `polo_plan_update` before `polo_turn_end`). */
  emitFinalSnapshot(turnId: string): void
}

/**
 * POO-534 (plan §3.6) — the pre-delivery check surface (出场② 的新停泊点
 * `polo_pre_deliver_verify`). Optional so every turn without the wiring (and
 * the whole feature under `TURN_RUNTIME_FLAGS.preDeliverCheck === false`)
 * keeps the pre-card behaviour byte-for-byte. The session-server wires it to
 * the worker's per-turn output tracking (够分量门槛) and the
 * `pre_deliver_verify_response` wire, exactly like `TurnRuntimePlanDeps`
 * wires the plan store and the `polo_plan_verify` wire.
 */
export interface TurnRuntimePreDeliverDeps {
  /**
   * True when THIS turn's output reaches the substantial-output threshold
   * (written/modified files ≥ DELEGATE_RUNTIME.substantialOutputMinBytes
   * bytes, or `generate_app` was called). The hold gate never parks without
   * it — small turns (问一句、改一行) keep the plain behaviour (NP-15～17).
   */
  preDeliverActive(): boolean
  /** This turn's written paths (deduped) — rides the `polo_pre_deliver_verify` request. */
  writtenPaths(): string[]
  /**
   * The verification wire (plan §3.6): emits
   * `polo_pre_deliver_verify {requestId, writtenPaths, replyExcerpt, waitMs}`
   * and resolves with the main process' `pre_deliver_verify_response`.
   * `waitMs` is the worker's OWN resolved waiting deadline
   * (`preDeliverVerifyTimeoutMs`) — the main process caps the check brain at
   * min(preDeliverCheckRunMs, waitMs − 60_000) with it.
   */
  preDeliverVerify(requestId: string, payload: { writtenPaths: string[]; replyExcerpt?: string; waitMs: number }): Promise<{ ok: boolean; verdict?: unknown; error?: string }>
  /** The wait ended WITHOUT a response (deadline / abort) — the wire may drop the request's resolver. Optional (mirrors planVerifyAbandoned). */
  preDeliverVerifyAbandoned?(requestId: string): void
}

export interface TurnRuntimeDeps {
  session: AgentSession;
  turnId: string;
  userMessage: string;
  images?: Array<{ type: 'image'; data: string; mimeType: string }>;
  /** Emit a worker→main event through the existing `event` envelope (polo_turn_status / polo_turn_end / synthetic agent_end). */
  emitEvent(event: Record<string, unknown>): void;
  /** The per-turn forwarding path (strip snapshots, anchors, prefetch). */
  forwardEvent(event: AgentSessionEvent): void;
  /** The top-level error channel (prompt_error-style failures). */
  emitError(message: string, code: string): void;
  /** Real reserveTokens from Polo's pinned settings manager (16384 default). */
  reserveTokens(): number;
  /**
   * POO-569 B4: consecutive rapid refills derived from the session branch
   * entries (compaction.ts) — consulted by the compaction-loop breaker
   * before every needed AUTO compaction. Optional so the scripted-session
   * unit tests can omit it; absent = the breaker never trips.
   */
  consecutiveRapidRefills?(): number;
  /**
   * POO-569 B1: the post-compaction reinjection executor (reinject.ts). The
   * judgment and idempotence live inside it; the runtime calls it at exactly
   * three points (turn start, pre-send compaction success, overflow-recovery
   * success) — never in the manual /compact path. Optional — absent = the
   * pre-B1 behaviour byte-for-byte (plus TURN_RUNTIME_FLAGS.postCompactionReinject).
   */
  reinject?: ReinjectExecutor;
  /** The session's compaction chain (serializes manual + runtime compactions). */
  compactionChain: SerializedCompactions;
  compactionInstructions?: string;
  /**
   * POO-480 unit 7: the session's output-limit policy — the thinking-only
   * retry's raise ladder and one-request override surface. Optional so the
   * scripted-session unit tests can omit it.
   */
  outputLimitPolicy?: OutputLimitPolicy;
  /**
   * POO-480 unit 7: the truncated-tool-call gate shared with the execution
   * chain (wrapSingleTool / proxy tools / prefetch). The runtime records the
   * truncated ids and resets it per turn.
   */
  toolTruncation?: ToolTruncationGate;
  /** POO-481 unit U3: the plan continuation surface (optional — absent = the pre-plan behaviour byte-for-byte). */
  plan?: TurnRuntimePlanDeps;
  /** POO-534: the pre-delivery check surface (optional — absent = the pre-card behaviour byte-for-byte). */
  preDeliver?: TurnRuntimePreDeliverDeps;
  params?: TurnRuntimeParams;
  clock?: TurnClock;
  debug(message: string): void;
}

export interface TurnRuntime {
  readonly turnId: string;
  /**
   * Subscription gate: true = forward, false = hold (agent_end, and an
   * overflow-shaped error message_end awaiting the recovery verdict) /
   * drop (post-terminal).
   */
  observe(event: AgentSessionEvent): boolean;
  /** Bridge surface for the output-limit streamFn hooks (watchdogs + counters). */
  onRequestIssued(): void;
  onProviderEvent(): void;
  onRequestEnd(): void;
  /**
   * POO-480 review P3-1: the explicit cap moved. `'downgrade'` = the
   * transparent ladder resend (counts toward `auto.limitDowngrades`);
   * `'raise_fallback'` = a rejected RAISE fell back to the pre-raise value —
   * the raise never took effect, so it is NOT a downgrade and must not
   * inflate the downgrade count (unit 8 aggregates retries from it).
   */
  onLimitChange(kind?: 'downgrade' | 'raise_fallback'): void;
  /** Runs the whole turn loop; resolves once the turn is finalized. */
  run(): Promise<void>;
  /**
   * Unit 7: the tool-truncation budget is exhausted (the gate fired
   * onBudgetExceeded mid-run) — halt the turn (abort + terminal incomplete),
   * the same lever a watchdog halt uses.
   */
  haltForToolTruncationBudget(): void;
  /** User/system abort: stop the SDK work and finalize exactly once. */
  requestAbort(): Promise<void>;
  /** Stop the watchdogs (turn loop exited or the server is shutting down). */
  dispose(): void;
}

export function createTurnRuntime(deps: TurnRuntimeDeps): TurnRuntime {
  const params = deps.params ?? resolveTurnRuntimeParams();
  const clock = deps.clock ?? realTurnClock;
  const overflowPatterns: readonly RegExp[] = getOverflowPatterns();
  const counters: TurnAutoCounters = zeroAutoCounters();
  const reasons = new Set<TurnReason>();

  // Judgment baseline (see the header INVARIANT): only assistant messages at
  // or after this index are THIS turn's. Re-anchored after every successful
  // compaction — see reanchorJudgmentBaseline().
  let judgmentBaseline = deps.session.agent.state.messages.length;

  // N5 (review ruling ②, turn-local staleness): whether THIS turn already
  // compacted successfully. It gates the overflow proximity reading for the
  // rest of the turn — a compaction BEFORE this turn (manual /compact, a
  // previous turn's pre-send) no longer freezes the verdict (see
  // overflowProximity).
  let compactedThisTurn = false;

  let finalized = false;
  let finalizedResolve: (() => void) | undefined;
  const finalizedPromise = new Promise<void>(resolve => { finalizedResolve = resolve; });
  let heldAgentEnd: AgentSessionEvent | null = null;
  /**
   * An assistant error message_end, held back from the main process until
   * finalize releases it AFTER the merged text (the red card must not swallow
   * the reply's text_complete). Two hold gates:
   *  - OVERFLOW-SHAPED (POO-479 unit 4 review): held from ANY state until
   *    this turn's recovery verdict is known. The recovery (整理 → drop →
   *    continue) only runs AFTER the SDK fired this event, so forwarding it
   *    verbatim would draw the error red card for a turn the worker is about
   *    to recover silently — the baseline surfaced it first and hid nothing
   *    (TC-BASE-03: a successful recovery is invisible to the user). Released
   *    verbatim before the terminal on every non-success exit (recovery
   *    failed, abort, watchdog halt, no-recovery verdict — the red card then
   *    lands on the baseline error path); DISCARDED forever once the recovery
   *    resend is committed (an error the resent request itself produces
   *    repopulates the slot fresh and keeps its own red card).
   *  - PLAIN (5xx/network/auth/billing) DURING A MERGE (POO-480 review P1-2):
   *    outside a merge it passes through live (the baseline error path,
   *    unchanged); inside one it must NOT go into the merge buffer — a merged
   *    message_end with stopReason 'error' makes the adapter swallow the
   *    buffered text (no text_complete → the already-written body never lands
   *    in Polo's record and the streaming message runs forever). Held here,
   *    so finalize puts out the merged body first, then the red card.
   */
  let heldError: AgentSessionEvent | null = null;
  let abortRequested = false;
  let pendingFinalOutcome: TurnOutcome | null = null;
  let promptError: string | undefined;
  /**
   * POO-479 unit 4 review (plan §7 ruling ⑦): the worker's authoritative
   * 「已开始」signal. The FIRST model request issue of THIS turn emits
   * `polo_turn_status{phase:'started'}` exactly once — continuation requests
   * (unit 6's resent/recovery requests ride the same turn) do NOT re-emit.
   * The main process permanently disarms its no-motion watchdog on it: from
   * there on, this turn's silence is owned by the worker's first-event
   * watchdog (ruling ①: no resend), and the main 30s only ever guards the
   *「prompt written → request issued」gap.
   */
  let startedSignaled = false;
  /**
   * POO-534 MS-02: how many model requests THIS turn has issued. The
   * first-event deadline keeps the flat calibrated value for the FIRST
   * request and grows with the live context for later ones (a long turn's
   * wrap-up request on a near-full transcript with max thinking could not
   * emit its first event within a flat 30s — real-machine smoke-1/smoke-2
   * evidence: killed as no_response with the deliverables already on disk).
   */
  let modelRequestsIssued = 0;
  /** Watchdog halt's secondary deadline (review I1) — cleared by finalize. */
  let haltBailHandle: unknown;

  // ---------------------------------------------------------------------------
  // POO-480 unit 6 — the forwarding MERGE layer (see the header). States:
  //  - pendingSegment: a run-final `length`+text assistant message_end held
  //    PROACTIVELY (a continuation candidate). Released verbatim-equivalent at
  //    finalize when no continuation follows; consumed into the buffer when
  //    one commits.
  //  - mergeBuffer + merging: a TEXT continuation committed — every assistant
  //    message_end of the continuation runs is captured here (text/usage/id).
  //    A captured segment carrying tool calls is a FLUSH point (P1-1): the
  //    accumulated text goes out as an intermediate message_end and the
  //    flushed segments move to flushedSegments (usage/count only).
  //  - heldTurnEnds: EVERY run-final turn_end while auto-continue may add
  //    runs (P2-2 — recovery runs and candidate runs alike); only the LAST is
  //    forwarded, at finalize, so the adapter resets exactly once per
  //    user-visible turn.
  //  - inRecovery: ANY continuation committed (text/thinking/empty) — the
  //    continuation runs' agent_start/turn_start and the reminder's custom
  //    message events are suppressed from the main process for the rest of
  //    the turn.
  // ---------------------------------------------------------------------------
  interface MergedSegment {
    text: string;
    stopReason: string;
    usage: MergedUsage | undefined;
    sdkMessageId: string | undefined;
    rawMessage: Record<string, unknown>;
  }
  let pendingSegment: { event: AgentSessionEvent; message: Record<string, unknown> } | null = null;
  let mergeBuffer: MergedSegment[] = [];
  /**
   * POO-480 review P1-1: segments already flushed at a tool boundary (their
   * text went out as an intermediate message_end; their usage/segment count
   * still belongs to the turn's final merged usage).
   */
  let flushedSegments: MergedSegment[] = [];
  let heldTurnEnds: AgentSessionEvent[] = [];
  let merging = false;
  let inRecovery = false;
  /** plan §3: `continuing` is emitted on the FIRST continuation of the turn only. */
  let continuingSignaled = false;
  /**
   * POO-480 review P3-3: resolves the abort/halt flush grace the moment an
   * assistant message_end lands in the merge buffer (the SDK's aborted
   * segment arrived) — see waitForMergedFlushGrace.
   */
  let mergedFlushWaiter: (() => void) | null = null;

  // ---------------------------------------------------------------------------
  // POO-481 unit U3 — the plan (task list) continuation loop (plan §5).
  //  - continuationsThisSegment: the PER-SEGMENT continuation budget that
  //    resolveStepAction consumes (plan Q5 按段预算). Reset at every tool
  //    boundary while the list has uncompleted items, so each part of a
  //    split-out task gets its own ≤3 continuations; counters.continuations
  //    keeps accumulating for diag. Without a live open list it never resets,
  //    which keeps the budget identical to the pre-plan turn-total.
  //  - creditedAtRoundStart: the credited-id set at the START of the current
  //    round (两次自主停下之间) — a round's progress = an item credited NOW
  //    that was not credited then (plan §3: credited false→true). Captured at
  //    turn admission and refreshed after every plan continuation commits.
  // ---------------------------------------------------------------------------
  let continuationsThisSegment = 0;
  let creditedAtRoundStart = new Set<string>();
  /** Plan verification correlation counter (`polo_plan_verify {requestId}`). */
  let planVerifySeq = 0;
  /**
   * The held reply's excerpt budget on `polo_plan_verify` — the SAME 2 000
   * chars the main process' verification material gives the reply section
   * (plan §6 材料; U5 review 必修2). One budget, TWO constants — the main
   * side owns `PLAN_VERIFY_LAST_MESSAGE_CHARS` (server-core
   * plan-verification.ts) and re-caps its copy; keep them in step.
   */
  const PLAN_VERIFY_REPLY_EXCERPT_CHARS = 2_000;
  /** Resolves the in-flight verification wait on requestAbort (plan §5 中止: 放弃等待). */
  let verifyAbortWake: (() => void) | null = null;

  // ---------------------------------------------------------------------------
  // POO-534 — the pre-delivery check (出场② 的新停泊点). State:
  //  - pendingPreDeliver: the hold gate parked THIS run's autonomous stop for
  //    the delivery check (the reply itself sits in pendingSegment — the same
  //    hold mechanics the plan gate uses: message_end held, turn_end/agent_end
  //    held, 正文增量照常转发).
  //  - preDeliverRounds: parkings judged THIS turn. 每次停泊只跑一次核对；
  //    不过 → 提醒 → 主人改 → 再次停泊再核一次；第二次仍不过 → 放行
  //    （FR-17，「最多两轮」= 两次独立的停泊，各自计时）。
  //  - preDeliverSeq: `polo_pre_deliver_verify {requestId}` correlation.
  // The hold gate is structurally mutually exclusive with the plan gate: it
  // only fires when planLoopActive() is false, so the single-slot
  // verifyAbortWake is never contended by both waits.
  // ---------------------------------------------------------------------------
  let pendingPreDeliver = false;
  let preDeliverRounds = 0;
  let preDeliverSeq = 0;
  /**
   * FR-17 的终局标记（阻塞 4）：第二轮仍不过的隐藏提醒发出后，回合**不再
   * 停泊**（不做第三次核对；建议 7 的 merge 资格入口同样被它挡住）——模型
   * 在最终回复里说明哪里没改好，回合照常完成。
   */
  let preDeliverExhausted = false;
  /** 「最多两轮」（plan §3.6 / Q5 的复核轮数口径）：每个停泊点一次核对。 */
  const PRE_DELIVER_MAX_ROUNDS = 2;
  /**
   * POO-534: the per-turn budget for the plan-verify-error self-check
   * reminders (the error path does NOT bump verificationFailures, so this
   * local counter is what keeps the loop bounded — see
   * sendPlanVerifyErrorReminder).
   */
  let planVerifyErrorReminders = 0;
  const PLAN_VERIFY_ERROR_REMINDER_LIMIT = 2;

  const debug = (message: string): void => deps.debug(`[turn ${deps.turnId}] ${message}`);

  /** Every assistant produced after this moment is THIS turn's (B1). */
  function reanchorJudgmentBaseline(): void {
    judgmentBaseline = deps.session.agent.state.messages.length;
    debug(`judgment baseline re-anchored at ${judgmentBaseline}`);
  }

  // ---------------------------------------------------------------------------
  // Plan continuation helpers (POO-481 U3).
  // ---------------------------------------------------------------------------

  /** plan §11: the plan loop runs only when every gate agrees (the deps hook folds in prompt.plan.continuation). */
  function planLoopActive(): boolean {
    return !!deps.plan
      && TURN_RUNTIME_FLAGS.autoContinue
      && TURN_RUNTIME_FLAGS.planTool
      && TURN_RUNTIME_FLAGS.planContinuation
      && deps.plan.continuationActive();
  }

  /**
   * POO-481 review P1-a: the outcomes that migrate the list to
   * `stopped(stopReason)` at finalize — the non-autonomous terminals. Exactly
   * the PlanStopReason vocabulary minus `no_progress` (that one is written by
   * the loop's own no-progress / verify-failure stops); `completed` and
   * `aborted` are excluded by plan §3 (completed is judged by
   * planCompletedExit, aborted 不动状态).
   */
  const PLAN_STOP_OUTCOMES: ReadonlySet<TurnOutcome> = new Set([
    'incomplete',
    'thinking_only',
    'empty_response',
    'stalled',
    'no_response',
    'compaction_failed',
    'error',
  ]);

  function isPlanStopOutcome(outcome: TurnOutcome): outcome is Exclude<TurnOutcome, 'completed' | 'aborted'> {
    return PLAN_STOP_OUTCOMES.has(outcome);
  }

  /** The credited-id set at the START of the current round (see creditedAtRoundStart). */
  function captureRoundStartCredited(): void {
    const items = deps.plan?.getRecord()?.items ?? [];
    creditedAtRoundStart = new Set(items.filter(item => item.credited).map(item => item.id));
  }

  /** plan §3: this round had progress = an item credited NOW that was NOT credited at the round's start. */
  function roundHadProgress(items: readonly PlanItem[]): boolean {
    return items.some(item => item.credited && !creditedAtRoundStart.has(item.id));
  }

  /** plan §2: one bounded trace row on the live record (no-op without one). */
  function recordPlanTrace(row: PlanTraceRow): void {
    // POO-481 review (建议4): gate on the plan LOOP, not just on deps.plan.
    // A prompt without the `plan` field keeps an existing/adopted list for
    // record+report (plan-store beginTurn), but THIS turn never continues
    // from it (continuationActive false → planLoopActive false). Its text
    // continuations and compactions are the pre-plan recovery machinery —
    // writing trace rows here would bump the revision and emit
    // polo_plan_update events the no-plan baseline never sent (plan §11:
    // byte-for-byte). Gated = baseline bytes unchanged.
    if (!planLoopActive()) return;
    deps.plan?.recordTrace(row, deps.turnId);
  }

  /** The done-count for a trace row, read from the live record at the trace point. */
  function planDoneNow(): number {
    return countDone(deps.plan?.getRecord()?.items ?? []);
  }

  /**
   * The merge-layer transition EVERY plan continuation commits before its
   * hidden reminder goes out (plan §5 催: pendingSegment 移入 mergeBuffer、
   * 清 heldTurnEnds、置 merging/inRecovery). The same mechanics the text
   * recovery performs, extracted so the plan nudges cannot get them wrong
   * (plan §8 最易做错: 催时务必清 heldTurnEnds 并置 inRecovery — without
   * clearing the boundaries the adapter's per-turn resets would run mid-turn,
   * without inRecovery the hidden reminder and the continuation run's
   * boundaries would reach the main process and break the ONE-turn picture).
   */
  function beginPlanMergeTransition(): void {
    if (pendingSegment) {
      captureSegment(pendingSegment.event, pendingSegment.message);
      pendingSegment = null;
    }
    heldTurnEnds = [];
    merging = true;
    inRecovery = true;
  }

  /**
   * One hidden plan reminder through sendCustomMessage (plan §8, 催不发状态
   *事件 — no status unless `signal` carries the verify-failed continuing
   * reason, which plan §4 explicitly wants). A failed send ends the turn in
   * error like the other recovery sends.
   */
  async function sendPlanReminder(content: string, kind: TurnReminderKind, signal?: { reason: TurnReason; attempt: number }): Promise<void> {
    if (checkAborted()) return;
    if (signal) deps.emitEvent({ type: 'polo_turn_status', phase: 'continuing', reason: signal.reason, attempt: signal.attempt });
    try {
      await deps.session.sendCustomMessage({
        customType: TURN_REMINDER_CUSTOM_TYPE,
        content,
        display: false,
        details: { kind },
      }, { triggerTurn: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debug(`plan reminder send failed: ${message}`);
      deps.emitError(message, 'prompt_error');
      finalize('error');
    }
  }

  /** POO-481 (plan §5): the hold-gate predicate — a 催/核验 prediction holds the run-final stop; awaiting / no-progress-stop do not. */
  function planHoldCandidate(message: Record<string, unknown>): boolean {
    if (!planLoopActive()) return false;
    if (message.stopReason !== 'stop') return false;
    if (extractMessageText(message).length === 0) return false;
    if (hasToolCallBlock(message)) return false;
    const record = deps.plan?.getRecord();
    if (!record || record.items.length === 0) return false;
    const prediction = predictPlanAction(record.items, record.noProgressRounds, { verificationEnabled: TURN_RUNTIME_FLAGS.planVerification });
    return prediction.kind === 'nudge' || prediction.kind === 'verify';
  }

  /**
   * POO-534 (plan §3.6): the pre-delivery hold-gate predicate — an
   * INDEPENDENT predicate, deliberately NOT folded into `planHoldCandidate`
   * (the card forbids changing it). Same shape as the plan gate's held-stop
   * criteria (autonomous `stop`, body text, no tool calls) plus:
   *  - `TURN_RUNTIME_FLAGS.preDeliverCheck` (rollback: the parking point
   *    never fires, behaviour byte-for-byte identical to the现状),
   *  - `!planLoopActive()` — structural mutual exclusion with the plan gate
   *    (a turn with a live list goes through `polo_plan_verify`; the
   *    single-slot `verifyAbortWake` is never contended by both waits),
   *  - the substantial-output threshold met THIS turn (deps).
   * Only the finalization boundaries are held (message_end via pendingSegment,
   * turn_end via heldTurnEnds, agent_end via heldAgentEnd) — `message_update`
   * body deltas flow through untouched (H1).
   */
  function preDeliverHoldCandidate(message: Record<string, unknown>): boolean {
    // F2'' 定位诊断（POO_TURN_RUNTIME_DEBUG 下可见）：逐条件记录未布防原因。
    const diag = (why: string) => { debug(`pre-deliver hold gate: NOT armed — ${why}`); return false; };
    if (!TURN_RUNTIME_FLAGS.preDeliverCheck) return diag('flag preDeliverCheck off');
    // 阻塞 5: the parking NEEDS the auto-continue merge machinery — without
    // it the run-final turn_end forwards BEFORE the held message_end (the
    // POO-480 P2-2 order contract breaks) and the "continuation" after the
    // check has no carrier. The parking is structurally inert without it.
    if (!TURN_RUNTIME_FLAGS.autoContinue) return diag('flag autoContinue off');
    // F2'' 收窄（真机诊断实锤）：planLoopActive() 是回合级能力旗标
    // （continuation-enabled 的提示整回合为真，与有无清单无关）——用它做
    // 互斥把**无清单回合**的交付前核对也永久排除了（safe-spruce/new-pulsar
    // /awake-sapphire 三轮全部因此未布防）。互斥的本意是「有活清单时计划门
    // 持有 stop」：收窄到存在非空清单才让位；无清单回合由出场② 停泊点接管
    // （planHoldCandidate 无清单时本就为 false，两门依旧互斥，verifyAbortWake
    // 单槽无争用）。
    if (planLoopActive() && (deps.plan?.getRecord()?.items?.length ?? 0) > 0) {
      return diag('plan loop active with a live list (plan gate owns the stop)');
    }
    if (!deps.preDeliver || !deps.preDeliver.preDeliverActive()) return diag('preDeliverActive false — substantial-output threshold not met THIS turn');
    if (pendingSegment) return diag('a pendingSegment already held');
    if (message.stopReason !== 'stop') return diag(`stopReason=${message.stopReason} (not 'stop')`);
    if (extractMessageText(message).length === 0) return diag('empty body text');
    if (hasToolCallBlock(message)) return diag('message carries tool calls');
    debug('pre-deliver hold gate: ARMED (all conditions met)');
    return true;
  }

  /**
   * U5 review 必修2: the first 2 000 chars of the reply the merge layer is
   * CURRENTLY holding (`mergeBuffer` segments + the pending segment — the
   * exact content `releaseMergedReply` will forward at finalize). The hold
   * gate keeps the final text off the wire through the whole verification
   * wait, so the main process' verifier can only see it ON the
   * `polo_plan_verify` request; a read of the transcript at that moment
   * would find the PREVIOUS turn's reply or nothing. Read-only — the
   * pending segment stays parked for the real release. Empty hold →
   * undefined (the field is omitted on the wire).
   */
  function heldReplyExcerpt(): string | undefined {
    const parts: string[] = mergeBuffer.map(segment => segment.text);
    if (pendingSegment) parts.push(extractMessageText(pendingSegment.message));
    const text = parts.join('');
    if (text.length === 0) return undefined;
    // U5 review P3 (码点安全截断, the POO-480 precedent): cut on CODE
    // POINTS — a UTF-16 slice can split a surrogate pair and end the
    // excerpt on a lone surrogate. The main process mirrors this in
    // plan-verification.ts's reply section.
    return Array.from(text).slice(0, PLAN_VERIFY_REPLY_EXCERPT_CHARS).join('');
  }

  // ---------------------------------------------------------------------------
  // Merge-layer helpers (unit 6).
  // ---------------------------------------------------------------------------

  /** Text content of a Pi assistant message — the SAME join the main-process adapter applies. */
  function extractMessageText(message: Record<string, unknown>): string {
    const content = Array.isArray(message.content) ? message.content as Array<{ type?: string; text?: unknown }> : [];
    return content
      .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
      .map(block => block.text as string)
      .join('');
  }

  function hasToolCallBlock(message: Record<string, unknown>): boolean {
    const content = Array.isArray(message.content) ? message.content as Array<{ type?: string }> : [];
    return content.some(block => block?.type === 'toolCall');
  }

  /**
   * Unit 7: the id of the LAST content block when it is a toolCall — the
   * plan Q5 truncated-call shape (`stopReason==='length'` 且最后一个内容块是
   * toolCall). Earlier tool calls of the same message are complete and
   * execute normally.
   */
  function lastToolCallId(message: Record<string, unknown>): string | undefined {
    const content = Array.isArray(message.content) ? message.content as Array<{ type?: string; id?: string }> : [];
    const last = content.at(-1);
    return last?.type === 'toolCall' ? last.id : undefined;
  }

  function captureSegment(event: AgentSessionEvent, message: Record<string, unknown>): void {
    const shaped = message as { stopReason?: string; usage?: MergedUsage; id?: string };
    mergeBuffer.push({
      text: extractMessageText(message),
      stopReason: shaped.stopReason ?? 'stop',
      usage: shaped.usage,
      sdkMessageId: shaped.id,
      rawMessage: message,
    });
  }

  /** The adapter's per-turn state must reset before the NEXT turn — forward only the LAST held turn_end. */
  function releaseHeldTurnEnds(): void {
    const last = heldTurnEnds.pop();
    heldTurnEnds = [];
    if (last) deps.forwardEvent(last);
  }

  /**
   * POO-480 review P1-1: a tool boundary INSIDE a merge is a flush point. A
   * continuation segment that carries tool calls executes them live (the
   * merge layer only holds message_end/turn_end/agent boundaries), so its
   * preceding text must not stay dangling in the old streaming sub-turn:
   * release the accumulated text NOW as an INTERMEDIATE message_end
   * (stopReason 'toolUse' — the same shape a live text+toolCall assistant
   * produces, so the adapter closes the streamed text with an
   * isIntermediate text_complete on the SAME sub-turn id) and clear the
   * buffer. The flushed segments stay counted (flushedSegments) for the
   * final release's usage/segment count; the tool calls then run, and the
   * run's remaining text is released at finalize on the new sub-turn id —
   * nothing dangling, nothing duplicated.
   */
  function flushMergedTextAtToolBoundary(): void {
    const text = mergeBuffer.map(segment => segment.text).join('');
    if (text.length === 0) return; // nothing streamed — keep the segments for the final release
    const last = mergeBuffer[mergeBuffer.length - 1]!;
    const usage = mergeUsage(mergeBuffer.map(segment => segment.usage).filter((value): value is MergedUsage => !!value));
    const message = {
      ...last.rawMessage,
      content: [{ type: 'text', text }],
      stopReason: 'toolUse',
      ...(usage ? { usage } : {}),
    };
    flushedSegments.push(...mergeBuffer);
    mergeBuffer = [];
    debug(`flushing merged text at a tool boundary: ${text.length} chars`);
    deps.forwardEvent({
      type: 'message_end',
      ...(last.sdkMessageId ? { sdkMessageId: last.sdkMessageId } : {}),
      message,
    } as unknown as AgentSessionEvent);
  }

  /**
   * Release the merged reply: ONE message_end whose text is the
   * not-yet-flushed segments' concatenation and whose usage is mergeUsage's
   * over EVERY segment (flushed + buffered), + its pi_turn_anchor (the
   * plain path emits one per assistant message_end from handleSessionEvent —
   * the runtime owns it here because these events bypass that path). All
   * BEFORE polo_turn_end (the order contract); the LAST held turn_end goes
   * out right after (finalize calls releaseHeldTurnEnds).
   */
  function releaseMergedReply(): void {
    if (pendingSegment) {
      captureSegment(pendingSegment.event, pendingSegment.message);
      pendingSegment = null;
    }
    if (mergeBuffer.length === 0) return;
    const segments = [...flushedSegments, ...mergeBuffer];
    const last = mergeBuffer[mergeBuffer.length - 1]!;
    const text = mergeBuffer.map(segment => segment.text).join('');
    const usage = mergeUsage(segments.map(segment => segment.usage).filter((value): value is MergedUsage => !!value));
    const message = {
      ...last.rawMessage,
      content: [{ type: 'text', text }],
      ...(usage ? { usage } : {}),
    };
    debug(`releasing merged reply: ${segments.length} segment(s), ${text.length} chars, stopReason=${last.stopReason}`);
    deps.forwardEvent({
      type: 'message_end',
      ...(last.sdkMessageId ? { sdkMessageId: last.sdkMessageId } : {}),
      message,
    } as unknown as AgentSessionEvent);
    // The plain path attaches the anchor right after each assistant message_end
    // (session-server handleSessionEvent). The leaf is settled — every segment
    // was appended by the SDK before the judgment drain completed.
    if (last.sdkMessageId) {
      try {
        const leaf = (deps.session as unknown as { sessionManager?: { getLeafId?: () => string | undefined } }).sessionManager?.getLeafId?.();
        if (leaf) {
          deps.forwardEvent({ type: 'pi_turn_anchor', sdkMessageId: last.sdkMessageId, sdkTurnAnchor: leaf } as unknown as AgentSessionEvent);
        }
      } catch (error) {
        debug(`pi_turn_anchor after the merged reply failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // The merged-segment count on polo_turn_end.auto (diag): only a real
    // merge (>1) reports; single-segment turns stay 0 like plain turns.
    if (segments.length > 1) counters.segments = segments.length;
    mergeBuffer = [];
    flushedSegments = [];
    merging = false;
  }

  /** plan §3: `{phase:'continuing', reason, attempt}` — first continuation of the turn only. */
  function signalContinuing(reason: TurnReason, attempt: number): void {
    if (continuingSignaled) return;
    continuingSignaled = true;
    debug(`continuing (first): reason=${reason} attempt=${attempt}`);
    deps.emitEvent({ type: 'polo_turn_status', phase: 'continuing', reason, attempt });
  }

  /**
   * One continuation step (plan §4 units 6/7 + POO-481 Q5): counter →
   * continuing status → merge-layer transition (text, and its `split`
   * variant) / raise (thinking) → the hidden reminder through
   * `sendCustomMessage({triggerTurn:true})`. The reminder request and its run
   * happen INSIDE the await; the loop then drains and re-judges. `split`
   * (POO-481, plan Q5/§5) rides the text path exactly — it OCCUPIES the 3rd
   * budget slot (counters + per-segment) and only swaps the reminder copy.
   */
  async function performRecovery(recovery: 'text' | 'thinking' | 'empty' | 'split', verdictReason: TurnReason): Promise<void> {
    // A user abort that landed during the judgment drain must not start a new
    // reminder request (same guard as runCompactionStep).
    if (checkAborted()) return;
    let attempt: number;
    if (recovery === 'text' || recovery === 'split') {
      counters.continuations += 1;
      attempt = counters.continuations;
      // POO-481 (plan §5 按段预算): the per-segment budget is consumed by
      // both kinds — the split occupies its segment's 3rd slot exactly.
      continuationsThisSegment += 1;
      // Consume the proactively held segment; from here the continuation
      // runs' assistant message_ends/turn_ends are captured for the merge.
      if (pendingSegment) {
        captureSegment(pendingSegment.event, pendingSegment.message);
        pendingSegment = null;
      }
      // The pre-continuation run boundaries are erased: the merge presents ONE
      // turn, so the adapter's per-turn resets must not run mid-merge (only
      // the LAST held turn_end is ever forwarded, at finalize).
      heldTurnEnds = [];
      merging = true;
      // POO-481 (plan §2): the trace row of an auto-continuation (split
      // rides the same kind — it IS an auto-continuation).
      recordPlanTrace({ kind: 'continue', done: planDoneNow() });
    } else if (recovery === 'thinking') {
      counters.thinkingRetries += 1;
      attempt = counters.thinkingRetries;
      applyThinkingRaise();
    } else {
      counters.emptyRetries += 1;
      attempt = counters.emptyRetries;
    }
    inRecovery = true;
    signalContinuing(verdictReason, attempt);
    try {
      await deps.session.sendCustomMessage({
        customType: TURN_REMINDER_CUSTOM_TYPE,
        content: RECOVERY_REMINDER[recovery].content,
        display: false,
        details: { kind: RECOVERY_REMINDER[recovery].kind },
      }, { triggerTurn: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debug(`continuation sendCustomMessage failed: ${message}`);
      // POO-480 review P3-4: the thinking raise is a ONE-request override set
      // before the reminder went out. The reminder failed — no continuation
      // request will consume it, and the turn ends in error here; an override
      // left pending would silently raise the NEXT turn's first request.
      deps.outputLimitPolicy?.setNextRequestMaxTokens(undefined);
      deps.emitError(message, 'prompt_error');
      finalize('error');
    }
  }

  // ---------------------------------------------------------------------------
  // POO-481 U3 — the plan verification wire (plan §5 核验截止/中止) and the
  // completed outcome's plan judgment (plan §3 自主停下判定 table).
  // ---------------------------------------------------------------------------

  /** The wait's resolution: the main process' response, the deadline, or an abort (each handled per plan §3). */
  type PlanVerifyWait =
    | { kind: 'response'; response: { ok: boolean; verdict?: unknown; error?: string } }
    | { kind: 'timeout' }
    | { kind: 'abort' };

  /**
   * Emit `polo_plan_verify` (with the held reply's excerpt, 必修2) and wait
   * for `plan_verify_response` (via the deps' resolver table) bounded by
   * planVerifyTimeoutMs (300s shipped, POLO_TURN_RUNTIME_PARAMS-overridable
   * for the wire tests), giving up immediately on requestAbort (plan §5).
   */
  function awaitPlanVerify(requestId: string, replyExcerpt?: string): Promise<PlanVerifyWait> {
    return new Promise<PlanVerifyWait>(resolve => {
      let settled = false;
      const finish = (result: PlanVerifyWait): void => {
        if (settled) return;
        settled = true;
        verifyAbortWake = null;
        clock.clearTimeout(handle);
        // POO-481 review (建议5): the wait is over WITHOUT a response — let the
        // wire drop its resolver (a late plan_verify_response must not keep the
        // entry alive until the process exits).
        if (result.kind !== 'response') deps.plan?.planVerifyAbandoned?.(requestId);
        resolve(result);
      };
      const handle = clock.setTimeout(() => finish({ kind: 'timeout' }), params.planVerifyTimeoutMs);
      verifyAbortWake = () => finish({ kind: 'abort' });
      // POO-481 review P1-b ③ (the true fallback): the only caller re-checks
      // the abort before its `verifying` emit (review P3), and no await sits
      // between the two — so under today's wiring abortRequested cannot
      // change in between. The re-check stays because awaitPlanVerify must be
      // self-contained: requestAbort fires verifyAbortWake once, at an
      // instant when it could still be null, and without this branch the
      // wait would park to the 300s deadline with nobody left to wake it —
      // the next message must not be blocked by a dead wait.
      if (abortRequested) {
        finish({ kind: 'abort' });
        return;
      }
      deps.plan!.planVerify(requestId, replyExcerpt).then(
        response => finish({ kind: 'response', response }),
        error => {
          debug(`planVerify dep rejected: ${error instanceof Error ? error.message : String(error)} — treating the wait as timed out`);
          finish({ kind: 'timeout' });
        },
      );
    });
  }

  /**
   * POO-534 (plan §3.6 出错按通过的替代): the verification could not produce
   * a verdict (timeout / abort / ok:false / unparseable). The OLD behaviour
   * finalized the list as completed (按通过处理，只写 diag); now the runtime
   * sends the FIXED `plan-verify-error` self-check reminder (hidden
   * custom_message, `display:false`) and keeps the loop going — the model
   * re-checks every step itself and only keeps the confirmed ones. NOT
   * counted into `verificationFailures` (the diag reason still rides
   * polo_turn_end.reasons). BOUNDED (see the comment in the body): an
   * ALL-DONE list predicts 'verify' forever, so the reminders are capped at
   * PLAN_VERIFY_ERROR_REMINDER_LIMIT (2) per turn; past the cap the turn
   * falls back to the old release exit. A reminder-send failure finalizes
   * 'error' inside sendPlanReminder.
   */
  async function sendPlanVerifyErrorReminder(): Promise<PlanExit> {
    // BOUND (本卡自审发现): an ALL-DONE list predicts 'verify' FOREVER
    // (predictPlanAction ignores noProgressRounds when nothing is
    // remaining), so without a per-turn bound the error→reminder→re-judge
    // cycle would never terminate when the verification keeps failing. Two
    // reminders (the same rhythm as the redo rounds), then the turn falls
    // back to the old 放行 exit — the reason stays on polo_turn_end.reasons
    // (diag), verificationFailures stays untouched.
    planVerifyErrorReminders += 1;
    if (planVerifyErrorReminders > PLAN_VERIFY_ERROR_REMINDER_LIMIT) {
      debug(`plan verify error — reminder budget exhausted (${planVerifyErrorReminders - 1} sent) — falling back to the release exit`);
      reasons.add('plan_verify_error');
      return finalizePlanCompleted();
    }
    debug('plan verify error — sending the plan-verify-error self-check reminder (no verificationFailures bump)');
    reasons.add('plan_verify_error');
    counters.planNudges += 1;
    beginPlanMergeTransition();
    // Same ordering as the nudge: the redo round's credited-set baseline is
    // captured BEFORE the reminder send (see the nudge branch).
    captureRoundStartCredited();
    await sendPlanReminder(PLAN_VERIFY_ERROR_REMINDER_TEXT, 'plan-verify-error');
    if (checkHalted()) return 'finalized';
    return 'continued';
  }

  /** The plan-completed exit's control-flow result (see planCompletedExit). */
  type PlanExit = 'passthrough' | 'finalized' | 'continued';

  function finalizePlanCompleted(): PlanExit {
    deps.plan!.setStatus('completed', {}, deps.turnId);
    finalize('completed');
    return 'finalized';
  }

  /**
   * POO-481 (plan §5 循环终态出口): the completed outcome's plan judgment.
   * Runs ONLY on a continuation-valid turn with a live list; everything else
   * passes through to the plain finalize. Order (plan §3): count the round
   * FIRST (progress resets the no-progress counter), then branch on the
   * RE-prediction — the hold gate predicted with the PRE-round counter, so
   * the exit may still land on the no-progress stop when the round itself
   * made none. Every finalize path here runs AFTER the final plan state is
   * written, and finalize releases the held reply (releaseMergedReply)
   * before polo_turn_end.
   */
  async function planCompletedExit(): Promise<PlanExit> {
    // POO-481 review P1: the no-plan gate runs FIRST. A turn without a live
    // plan loop passes through to the plain finalize EVEN when an abort
    // landed in the drain gap (after the events settled, before this
    // judgment): POO-479's terminal contract keeps such a turn 'completed'
    // (验收 2 — no-plan event sequences stay byte-identical; pinned by the
    // P1 describe in turn-runtime.plan.test.ts). Only a PLAN turn then takes
    // the abort re-check (P1-b ①): it must not enter the plan exit at all —
    // no verifying status, no polo_plan_verify, no list mutation;
    // checkAborted finalizes 'aborted' (the held reply still lands). The
    // text path performs the same re-check at the top of performRecovery.
    if (!planLoopActive()) return 'passthrough';
    if (checkAborted()) return 'finalized';
    const record = deps.plan!.getRecord();
    if (!record || record.items.length === 0) return 'passthrough';
    const progressed = roundHadProgress(record.items);
    const rounds = deps.plan!.countNoProgressRound(progressed, deps.turnId);
    const prediction = predictPlanAction(record.items, rounds, { verificationEnabled: TURN_RUNTIME_FLAGS.planVerification });
    debug(`plan exit: progressed=${progressed} rounds=${rounds} prediction=${prediction.kind}`);

    if (prediction.kind === 'stop_no_progress') {
      // plan §3: two no-progress rounds → stopped(no_progress); the turn
      // still ends completed with the reason on polo_turn_end (PLAN-05).
      debug('plan: no-progress rounds exhausted — stopping the list');
      deps.plan!.setStatus('stopped', { stopReason: 'no_progress' }, deps.turnId);
      reasons.add('plan_no_progress');
      finalize('completed');
      return 'finalized';
    }
    if (prediction.kind === 'awaiting') {
      // 预判「等你确认」: the round just ends — the awaiting step stays (the
      // main process flips it back to pending on the user's next message).
      finalize('completed');
      return 'finalized';
    }
    if (prediction.kind === 'complete') {
      // All done and verification is off (planVerification rollback): completed directly.
      return finalizePlanCompleted();
    }
    if (prediction.kind === 'nudge') {
      counters.planNudges += 1;
      recordPlanTrace({ kind: 'nudge', done: planDoneNow() });
      beginPlanMergeTransition();
      // The NEXT round starts at the reminder: capture the credited set
      // BEFORE the send — sendCustomMessage resolves with the continuation
      // run's events already in flight, so a post-send capture would swallow
      // that run's first completions into the round-start set and erase the
      // round's progress (plan §3 credited false→true).
      captureRoundStartCredited();
      await sendPlanReminder(
        buildPlanNudgeReminder(record.items.filter(item => item.status !== 'completed'), !progressed),
        'plan-nudge',
      );
      if (checkHalted()) return 'finalized';
      return 'continued';
    }

    // --- prediction.kind === 'verify': keep holding, ask the main process. ---
    // POO-481 review P3: re-check the abort BEFORE the `verifying` emit — an
    // abort that landed in the drain gap must not flash "正在核对是否都做到
    // 了…" onto a turn the user already stopped. checkAborted finalizes
    // 'aborted' (the held reply still lands).
    if (checkAborted()) return 'finalized';
    deps.emitEvent({ type: 'polo_turn_status', phase: 'verifying' });
    const requestId = `${deps.turnId}:plan-verify-${++planVerifySeq}`;
    // U5 review 必修2: the held reply has NOT been forwarded yet (the hold
    // gate keeps it parked until finalize) — attach its excerpt so the main
    // process' verifier sees THIS turn's final text, not the previous turn's.
    const replyExcerpt = heldReplyExcerpt();
    if (replyExcerpt !== undefined) debug(`plan verify: attaching the held reply excerpt (${replyExcerpt.length} chars)`);
    const wait = await awaitPlanVerify(requestId, replyExcerpt);
    // POO-481 review P1-b ② (defensive): under the current wiring nothing can
    // finalize WHILE this wait is parked — no watchdog timer is armed here
    // (the watchdogs run around model requests), and a direct abort bail
    // settles through checkAborted below. The branch stays as the cheap
    // invariant guard at the exact point the code below would first touch the
    // list: a post-terminal setStatus would violate aborted/paused 不动状态
    // and emit after the terminal, so any future wiring that lets a halt land
    // mid-wait must still exit here without touching the list.
    if (checkHalted()) return 'finalized';
    if (wait.kind === 'abort') {
      // plan §5 中止: give up the wait — the user stopped the turn.
      if (checkAborted()) return 'finalized'; // finalized 'aborted'; the held reply still lands
    }
    if (wait.kind !== 'response') {
      // POO-534 (plan §3.6): 核验出错（超时、中止后的放弃等待）不再按完成
      // 放行——发固定自查提醒（plan-verify-error），不计入 verificationFailures。
      return await sendPlanVerifyErrorReminder();
    }
    const outcome = resolveVerificationOutcome(wait.response.verdict, record.items);
    if (!wait.response.ok || outcome.kind === 'error') {
      // ok:false (a main-process failure / a skipped check answers passed —
      // see SessionManager) or a verdict that failed the strict parse — an
      // ERROR: POO-534 sends the self-check reminder instead of finalizing.
      // POO-481 review (建议1): ok:false and unparseable verdict each land
      // the same reason — the two non-timeout error paths of the three.
      debug(`plan verify error (ok=${wait.response.ok}${wait.response.error ? `, error=${wait.response.error}` : ''}${outcome.kind === 'error' ? ', unparseable verdict' : ''})`);
      return await sendPlanVerifyErrorReminder();
    }
    if (outcome.kind === 'passed') {
      return finalizePlanCompleted();
    }
    // --- NOT passed (plan §3 核验不通过): reopen the failed items, bump both
    // counters, trace verify_failed; either counter ≥2 stops the list,
    // otherwise the redo reminder keeps the loop going. The trace row carries
    // THIS verification's failed count — the redo round may grow the list
    // (same-record updates allow adding steps), so the renderer's total −
    // done estimate from the post-reopen snapshot is not authoritative.
    const { items, reopened } = deps.plan!.reopenVerificationFailures(outcome.failedIds, deps.turnId);
    recordPlanTrace({ kind: 'verify_failed', done: countDone(items), failedCount: outcome.failedIds.length });
    reasons.add('plan_verify_failed');
    debug(`plan verify failed: reopened=${reopened} failed=[${outcome.failedIds.join(', ')}]`);
    const updated = deps.plan!.getRecord();
    if ((updated?.verificationFailures ?? 0) >= PLAN_LIMITS.verifyFailures
      || (updated?.noProgressRounds ?? 0) >= PLAN_LIMITS.noProgressRounds) {
      debug('plan: verification failures exhausted — stopping the list');
      deps.plan!.setStatus('stopped', { stopReason: 'no_progress' }, deps.turnId);
      reasons.add('plan_no_progress');
      finalize('completed');
      return 'finalized';
    }
    counters.planNudges += 1;
    beginPlanMergeTransition();
    // Same ordering as the nudge: the redo round's credited-set baseline is
    // captured BEFORE the reminder send (see the nudge branch).
    captureRoundStartCredited();
    await sendPlanReminder(buildPlanVerifyFailedReminder(outcome.failed), 'plan-verify-failed', {
      reason: 'plan_verify_failed',
      attempt: updated?.verificationFailures ?? 1,
    });
    if (checkHalted()) return 'finalized';
    return 'continued';
  }

  // ---------------------------------------------------------------------------
  // POO-534 — the pre-delivery check exit (出场② 的新停泊点, plan §3.6).
  // ---------------------------------------------------------------------------

  /** The pre-delivery wait's resolution: the main process' response, the deadline, or an abort. */
  type PreDeliverVerifyWait =
    | { kind: 'response'; response: { ok: boolean; verdict?: unknown; error?: string } }
    | { kind: 'timeout' }
    | { kind: 'abort' };

  /**
   * Emit `polo_pre_deliver_verify {requestId, writtenPaths, replyExcerpt,
   * waitMs}` and wait for `pre_deliver_verify_response`, bounded by
   * `preDeliverVerifyTimeoutMs` (300s shipped; POLO_TURN_RUNTIME_PARAMS-
   * overridable). Reuses the single-slot `verifyAbortWake` — safe because the
   * hold gate only fires while the plan loop is INACTIVE, so the two waits
   * never overlap. requestAbort gives the wait up immediately (the loop's
   * checkAborted then finalizes 'aborted' with the held reply released).
   */
  function awaitPreDeliverVerify(requestId: string, payload: { writtenPaths: string[]; replyExcerpt?: string; waitMs: number }): Promise<PreDeliverVerifyWait> {
    return new Promise<PreDeliverVerifyWait>(resolve => {
      let settled = false;
      const finish = (result: PreDeliverVerifyWait): void => {
        if (settled) return;
        settled = true;
        verifyAbortWake = null;
        clock.clearTimeout(handle);
        if (result.kind !== 'response') deps.preDeliver?.preDeliverVerifyAbandoned?.(requestId);
        resolve(result);
      };
      const handle = clock.setTimeout(() => finish({ kind: 'timeout' }), params.preDeliverVerifyTimeoutMs);
      verifyAbortWake = () => finish({ kind: 'abort' });
      if (abortRequested) {
        finish({ kind: 'abort' });
        return;
      }
      deps.preDeliver!.preDeliverVerify(requestId, payload).then(
        response => finish({ kind: 'response', response }),
        error => {
          debug(`preDeliverVerify dep rejected: ${error instanceof Error ? error.message : String(error)} — treating the wait as timed out`);
          finish({ kind: 'timeout' });
        },
      );
    });
  }

  /**
   * Tolerant verdict reader for the `pre_deliver_verify_response` payload:
   * `{ overall: 'passed' | 'failed', issues?: [{kind, detail, sources?}] }`.
   * Anything else (a skipped marker rides overall:'passed' — the SessionManager
   * answers skipped checks as a pass, FR-18) reads as NOT failed → release.
   */
  // 建议 8: LENIENT on both sides now — a malformed ISSUE entry is SKIPPED
  // (never drops the whole verdict like the main process' old strict parse
  // did); `summary` rides through into the reminder. A `failed` verdict with
  // ZERO issues never happens on the wire: the main process answers ok:false
  // for it (the main side validates the invariant BEFORE responding).
  function readPreDeliverVerdict(raw: unknown): { overall: 'passed' | 'failed'; issues: Array<{ kind: 'not_done' | 'mismatch'; detail: string; sources?: string[] }>; summary?: string } | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const shaped = raw as { overall?: unknown; issues?: unknown; summary?: unknown };
    if (shaped.overall !== 'passed' && shaped.overall !== 'failed') return undefined;
    const issues: Array<{ kind: 'not_done' | 'mismatch'; detail: string; sources?: string[] }> = [];
    if (Array.isArray(shaped.issues)) {
      for (const item of shaped.issues) {
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as { kind?: unknown; detail?: unknown; sources?: unknown };
        if (entry.kind !== 'not_done' && entry.kind !== 'mismatch') continue;
        if (typeof entry.detail !== 'string' || entry.detail.length === 0) continue;
        const sources = Array.isArray(entry.sources) ? entry.sources.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
        issues.push({ kind: entry.kind, detail: entry.detail, ...(sources.length > 0 ? { sources } : {}) });
      }
    }
    return { overall: shaped.overall, issues, ...(typeof shaped.summary === 'string' && shaped.summary.length > 0 ? { summary: shaped.summary } : {}) };
  }

  /** The pre-delivery exit's control-flow result (mirrors PlanExit). */
  type PreDeliverExit = 'passthrough' | 'finalized' | 'continued';

  /**
   * The completed outcome's pre-delivery judgment — runs ONLY when the plan
   * loop passed through (no live list → the first parking point did NOT
   * cover this turn) and the hold gate parked THIS stop. 每次停泊只跑一次
   * 核对（plan §3.6 的「最多两轮」节奏）：不过 → 回主人改 → 改完再次停泊
   * 再核一次；第二次仍不过 → 放行并留痕（FR-17）。
   */
  async function preDeliverCompletedExit(): Promise<PreDeliverExit> {
    if (!TURN_RUNTIME_FLAGS.preDeliverCheck || !deps.preDeliver) return 'passthrough';
    // 建议 7 修正: a `length` 续写 merge captures the final run's message_end
    // in the merge layer, so the hold gate never evaluates it — the completed
    // exit judges the PARKING ELIGIBILITY directly from the merge state
    // (reply parked in pendingSegment OR already buffered by an active
    // merge) instead of relying on the hold gate alone. The plan gate keeps
    // priority (a live list goes through `polo_plan_verify`).
    if (!preDeliverExhausted && !planLoopActive() && !pendingPreDeliver && merging) {
      // A merged final reply nobody parked yet (the length-continuation
      // path): treat it as a FIRST parking when the threshold is met.
      if (deps.preDeliver.preDeliverActive()) {
        pendingPreDeliver = true;
        debug('pre-deliver: a merged final reply qualifies (length-continuation path) — parking for the check');
      }
    }
    if (!pendingPreDeliver) return 'passthrough';
    if (checkAborted()) return 'finalized';
    const round = ++preDeliverRounds;
    if (checkHalted()) return 'finalized';
    deps.emitEvent({ type: 'polo_turn_status', phase: 'verifying' });
    const requestId = `${deps.turnId}:pre-deliver-${++preDeliverSeq}`;
    // The held reply has NOT been forwarded yet (the hold gate keeps it
    // parked until finalize) — attach its excerpt, exactly like the plan
    // verify request does (必修2).
    const replyExcerpt = heldReplyExcerpt();
    if (replyExcerpt !== undefined) debug(`pre-deliver verify: attaching the held reply excerpt (${replyExcerpt.length} chars)`);
    const payload = {
      writtenPaths: deps.preDeliver.writtenPaths(),
      ...(replyExcerpt !== undefined ? { replyExcerpt } : {}),
      waitMs: params.preDeliverVerifyTimeoutMs,
    };
    debug(`pre-deliver verify: round ${round}, ${payload.writtenPaths.length} written path(s)`);
    const wait = await awaitPreDeliverVerify(requestId, payload);
    // Cheap invariant guard (the same shape as the plan exit's): nothing can
    // finalize while this wait is parked — no watchdog timer is armed here.
    if (checkHalted()) return 'finalized';
    if (wait.kind === 'abort') {
      if (checkAborted()) return 'finalized'; // finalized 'aborted'; the held reply still lands
    }
    if (wait.kind === 'timeout') {
      // The main process did not answer within waitMs (or the wire failed):
      // the check cannot run — release the reply and leave the trace on
      // polo_turn_end.reasons (FR-24 出场② 部分：核对脑子超时交回 timed_out
      // 落自查兜底的自查端；worker 侧不再补刀，主人照常拿到回复).
      pendingPreDeliver = false;
      debug('pre-deliver verify timed out — releasing the reply');
      reasons.add('pre_deliver_verify_timeout');
      finalize('completed');
      return 'finalized';
    }
    // (After the abort/timeout branches above, TS narrowing keeps
    // 'response' | 'abort' — read the verdict through the guard.)
    const verdict = wait.kind === 'response' ? readPreDeliverVerdict(wait.response.verdict) : undefined;
    const failed = wait.kind === 'response' && wait.response.ok && verdict?.overall === 'failed';
    if (failed && round < PRE_DELIVER_MAX_ROUNDS) {
      // 第一轮不过：隐藏提醒带两类问题回给主人改，回合继续。pendingPreDeliver
      // STAYS set — the fix run's stop is captured by the active merge (the
      // same mechanics the plan nudge uses), and its completed exit parks the
      // turn on the SECOND check (an independent parking with its own
      // deadline — plan §3.6 的「最多两轮」节奏).
      debug(`pre-deliver verify round ${round}: failed with ${verdict!.issues.length} issue(s) — sending the pre-deliver-failed reminder`);
      counters.planNudges += 1;
      beginPlanMergeTransition();
      captureRoundStartCredited();
      await sendPlanReminder(buildPreDeliverFailedReminder(verdict!.issues, verdict!.summary), 'pre-deliver-failed');
      if (checkHalted()) return 'finalized';
      return 'continued';
    }
    if (failed) {
      // 第二轮仍不过（FR-17，阻塞 4 裁决落点）：不再静默放行——发一条隐藏
      // 提醒带上**剩余问题清单**（与 plan-verify-error 同通道同形态），让
      // 模型自己在最终回复里说明哪里没改好；不做第三次核对
      // （pendingPreDeliver=false）。提醒续跑的最后一轮结束后回合照常完成。
      debug('pre-deliver verify round 2 still failed — sending the remaining-issues reminder (FR-17)');
      reasons.add('pre_deliver_check_failed');
      pendingPreDeliver = false;
      preDeliverExhausted = true;
      counters.planNudges += 1;
      beginPlanMergeTransition();
      captureRoundStartCredited();
      await sendPlanReminder(buildPreDeliverFailedReminder(verdict!.issues, verdict!.summary, true), 'pre-deliver-failed');
      if (checkHalted()) return 'finalized';
      return 'continued';
    }
    pendingPreDeliver = false;
    finalize('completed');
    return 'finalized';
  }

  /**
   * Unit 7 (thinking-only retries): the raise-ladder value for the NEXT
   * request, through the session's output-limit policy. No higher rung
   * (ladder exhausted or a rejected raise recorded its ceiling) → no
   * override: the next request runs at the current effective value with the
   * reminder alone. `outputLimit:'sdk_default'` consumes-and-discards the
   * override inside the wrapper (the documented boundary) — the reminder
   * still goes out.
   */
  function applyThinkingRaise(): void {
    const policy = deps.outputLimitPolicy;
    const model = deps.session.model;
    if (!policy || !model) return;
    const raise = policy.nextRaise(model);
    if (raise !== null) {
      policy.setNextRequestMaxTokens(raise);
      debug(`thinking-only retry: next request raised to ${raise}`);
    } else {
      debug('thinking-only retry: no higher rung (ladder/ceiling) — reminder only');
    }
  }

  // POO-479 review B2: the rollback flag removes the three WATCHDOG timers
  // (first event / stream idle / post-compaction resend start). It does NOT
  // remove the compaction operation's own runCompactionWithDeadline deadline
  // — bounded waits are an invariant, not a watchdog.
  const noopWatchdogs: TurnWatchdogs = {
    onRequestIssued() { },
    onProviderEvent() { },
    onRequestEnd() { },
    onCompactionStarted() { },
    onCompactionEnded() { },
    dispose() { },
  };
  /**
   * MS-02: the first-event deadline source. Request 1 keeps the flat
   * calibrated 30s (staging p95 855ms, ~35x margin); requests 2+ add
   * ~1ms per live context token, capped at `lateTurnFirstEventCapMs`
   * (default 120s → a 150k-token wrap-up gets 150s). The arming mechanics
   * are untouched — only the deadline value scales.
   */
  const effectiveFirstEventTimeoutMs = (): number => {
    if (modelRequestsIssued <= 1) return params.firstEventTimeoutMs;
    const contextTokens = estimateContextTokensOfMessages(deps.session.agent.state.messages);
    const extension = Math.min(Math.max(contextTokens, 0), params.lateTurnFirstEventCapMs);
    return params.firstEventTimeoutMs + extension;
  };
  const watchdogs = TURN_RUNTIME_FLAGS.watchdogs ? createTurnWatchdogs({
    onFirstEventTimeout: () => {
      // Ruling (plan §7 #1): the request WAS issued — no automatic resend;
      // end the turn as no_response (the deadline: flat for request 1,
      // context-scaled for later ones — MS-02).
      halt('no_response', `no first provider event within ${effectiveFirstEventTimeoutMs()}ms of the issued request`);
    },
    onStreamIdleTimeout: () => halt('stalled', `no stream data for ${params.streamIdleTimeoutMs}ms while a request was in flight`),
    // Ruling ③ (plan §7): this timer guards ONLY the Polo-internal gap between
    // "compaction ended" and "the resend REQUEST was issued" — once the request
    // is out, the first-event watchdog owns the silence.
    onResendStartTimeout: () => halt('no_response', `the post-compaction resend request was not issued within ${params.compactResendStartTimeoutMs}ms`),
    onCompactionDeadline: () => {
      // runCompactionWithDeadline rejects at the same moment and owns the
      // caller-visible failure; this callback only keeps the log line.
      debug('compaction deadline reached');
    },
  }, clock, params, effectiveFirstEventTimeoutMs) : noopWatchdogs;

  /**
   * POO-480 review P3-3: the abort/halt flush grace. The SDK's aborted
   * message_end carries the in-flight segment's partial text; when the
   * bounded abort/halt window fires BEFORE it lands, releasing the buffer
   * as-is would emit a merged text SHORTER than what the renderer already
   * streamed (the text_complete would erase streamed content). Keep
   * capturing (the observe gate does) and give the SDK ONE bounded grace —
   * the same drainDeadlineMs the abort window already uses — to deliver the
   * aborted segment into the buffer; the wait resolves early the moment a
   * capture lands (mergedFlushWaiter). Bounded either way: worst case the
   * pre-fix behavior (release whatever is buffered).
   */
  function waitForMergedFlushGrace(): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        mergedFlushWaiter = null;
        clock.clearTimeout(handle);
        resolve();
      };
      mergedFlushWaiter = finish;
      const handle = clock.setTimeout(finish, params.drainDeadlineMs);
    });
  }

  /** The P3-3 grace applies whenever a merge is active and the turn is not settled. */
  function awaitMergedFlushGrace(): Promise<void> | undefined {
    if (finalized || !merging) return undefined;
    return Promise.race([finalizedPromise, waitForMergedFlushGrace()]);
  }

  function halt(outcome: TurnOutcome, why: string): void {
    if (finalized || abortRequested) return;
    debug(`watchdog: ${why} → ${outcome}`);
    pendingFinalOutcome = outcome;
    void abortSession();
    // Secondary deadline (review I1): the watchdog's own session.abort() can
    // wedge — if the loop has not finalized through the abort's agent_end
    // within drainDeadlineMs, finalize DIRECTLY instead of waiting forever.
    // P3-3: with a merge active, that direct finalize first grants the
    // bounded flush grace so the aborted segment's partial text is in the
    // buffer before the release.
    clock.clearTimeout(haltBailHandle);
    haltBailHandle = clock.setTimeout(() => {
      haltBailHandle = undefined;
      if (finalized) return;
      const grace = awaitMergedFlushGrace();
      if (!grace) {
        finalize(outcome);
        return;
      }
      void grace.then(() => {
        if (!finalized) finalize(outcome);
      });
    }, params.drainDeadlineMs);
  }

  async function abortSession(): Promise<void> {
    try {
      await deps.session.abort();
    } catch (error) {
      debug(`session.abort failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function emitPoloTurnEnd(outcome: TurnOutcome): void {
    // Unit 7: the interception happens inside the execution chain (outside
    // the runtime) — the gate's own count is the source of truth for
    // polo_turn_end.auto.toolBlocks, and any block marks the turn's process
    // facts even when the FINAL judgment was an abort (the halt path ends on
    // the aborted assistant, not the truncated one).
    const blocked = deps.toolTruncation?.blockedCount() ?? 0;
    if (blocked > 0) {
      counters.toolBlocks = blocked;
      reasons.add('tool_call_truncated');
    }
    deps.emitEvent({
      type: 'polo_turn_end',
      outcome,
      auto: { ...counters },
      reasons: [...reasons],
    });
  }

  /** The single exit: merged reply → the ONE turn boundary → (+ held error) → polo_turn_end → the one final agent_end. */
  function finalize(outcome: TurnOutcome): void {
    if (finalized) return;
    // POO-480 unit 6: release the merge layer BEFORE the terminal — one
    // message_end with every segment's concatenated text (+ anchor + last
    // turn_end). This covers every exit: a completed continuation chain (the
    // merged full reply), an exhausted budget (the truncated segments so
    // far), an abort mid-continuation (停止保留已写内容 — outcome=aborted
    // arrives on polo_turn_end right after), and an error turn (the content
    // finalizes, then the red card below).
    releaseMergedReply();
    // POO-480 review P2-2: exactly ONE turn boundary per user-visible turn,
    // ALWAYS, even when releaseMergedReply had nothing buffered. While
    // auto-continue can add runs, every run-final turn_end is held (observe);
    // releasing the LAST one here keeps the adapter's per-turn resets on the
    // user-visible boundary (recovery runs must not rotate the sub-turn ids
    // mid-turn) and still resets everything before the next turn.
    releaseHeldTurnEnds();
    // A held error message_end still here at finalize time means its
    // presentation is due (see heldError): release it BEFORE polo_turn_end so
    // the main process's error presentation (red card) rides this turn's
    // baseline error path, in the same event order the pre-holding worker
    // produced — and AFTER the merged text (P1-2: the written body lands as a
    // text_complete first, then the red card). Only a SUCCESSFUL overflow
    // recovery discards the slot instead.
    const error = heldError;
    heldError = null;
    if (error) deps.forwardEvent(error);
    finalized = true;
    if (haltBailHandle !== undefined) {
      clock.clearTimeout(haltBailHandle);
      haltBailHandle = undefined;
    }
    watchdogs.dispose();
    const finalOutcome = pendingFinalOutcome ?? outcome;
    // POO-481 (plan §4): the turn's FINAL plan snapshot goes out BEFORE the
    // terminal — the main process' persisted copy is exact when polo_turn_end
    // routes the turn. Continuation turns only: without the plan loop the
    // event stream stays byte-identical (plan §11 / PLAN-02).
    if (planLoopActive()) {
      // POO-481 review P1-a: a NON-autonomous terminal (watchdog halt, budget
      // exhaustion, reminder-send failure, …) must migrate the list off
      // `active` — the loop is not coming back this turn, and a list left
      // active would look resumable to the strip while nothing will drive it.
      // plan §3 (aborted 不动状态): `aborted` and `completed` are NOT in the
      // set — completed owns its own judgment (planCompletedExit), aborted is
      // the user's stop and the main process owns the pause. The transition
      // (its own polo_plan_update) precedes the final snapshot so the
      // snapshot the main process persists last already carries `stopped`.
      const record = deps.plan?.getRecord();
      if (record && record.status === 'active'
        && hasUncompletedItems(record.items)
        && isPlanStopOutcome(finalOutcome)) {
        debug(`plan: non-autonomous terminal ${finalOutcome} — stopping the list`);
        deps.plan!.setStatus('stopped', { stopReason: finalOutcome }, deps.turnId);
      }
      deps.plan?.emitFinalSnapshot(deps.turnId);
    }
    emitPoloTurnEnd(finalOutcome);
    const held = heldAgentEnd;
    heldAgentEnd = null;
    if (held) deps.forwardEvent(held);
    else deps.emitEvent({ type: 'agent_end', messages: [] });
    finalizedResolve?.();
  }

  function checkHalted(): boolean {
    return finalized;
  }

  function checkAborted(): boolean {
    if (finalized) return true;
    if (abortRequested) {
      finalize('aborted');
      return true;
    }
    return false;
  }

  async function drainTurnEvents(): Promise<void> {
    const drain = createPiPromptEventDrain(deps.session, { deadlineMs: params.drainDeadlineMs });
    await drain();
  }

  function lastAssistantSnapshot(): AssistantSnapshot | undefined {
    const messages = deps.session.agent.state.messages;
    // B1 invariant: scan only from the judgment baseline — everything at or
    // after it was produced by THIS turn (see the header).
    for (let index = messages.length - 1; index >= judgmentBaseline; index--) {
      const message = messages[index] as { role?: string } | undefined;
      if (message?.role !== 'assistant') continue;
      const shaped = message as unknown as {
        stopReason?: string;
        errorMessage?: string;
        content?: unknown;
      };
      const content = Array.isArray(shaped.content) ? shaped.content as Array<{ type?: string; text?: unknown }> : [];
      return {
        stopReason: (shaped.stopReason as AssistantSnapshot['stopReason']) ?? 'error',
        hasText: content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0),
        hasToolCall: content.some(block => block?.type === 'toolCall'),
        hasThinking: content.some(block => block?.type === 'thinking'),
        errorMessage: shaped.errorMessage,
      };
    }
    return undefined;
  }

  /** Latest THIS-turn assistant snapshot plus its verdict (null = none yet). */
  function judgeCurrentRun(): { verdict: StepVerdict; snapshot: AssistantSnapshot } | null {
    const snapshot = lastAssistantSnapshot();
    if (!snapshot) return null;
    return { verdict: judgeStep(snapshot, overflowPatterns, RATE_LIMIT_ERROR_PATTERNS), snapshot };
  }

  async function runCompactionStep(kind: 'pre-send' | 'overflow-recovery'): Promise<boolean> {
    // User abort wins (review P3): never start a NEW summary request once the
    // turn has been asked to stop. Checked twice — here (fast path, before
    // even queueing) and inside the chain lambda below (an abort that arrives
    // while this step is queued behind a manual compaction must not start a
    // summary request once the slot opens).
    if (checkAborted()) return false;
    debug(`${kind} compaction starting`);
    watchdogs.onCompactionStarted();
    try {
      await deps.compactionChain.run(() => {
        // The chain-slot re-check (review N1): the pre-queue check above may
        // be minutes stale when a manual /compact holds the chain.
        if (checkAborted()) {
          return Promise.reject(new Error('turn aborted before the compaction request could start'));
        }
        return runCompactionWithDeadline(deps.session, {
          customInstructions: deps.compactionInstructions,
          deadlineMs: params.compactionDeadlineMs,
          clock,
          onDeadline: () => debug(`${kind} compaction exceeded its deadline`),
        });
      });
      counters.compactions += 1;
      // POO-481 (plan §2): the trace row of a compaction — 'pre' before any
      // step of the turn ran (pre-send), 'mid' during the task (overflow
      // recovery). No-op without a live record.
      recordPlanTrace({ kind: 'compact', phase: kind === 'pre-send' ? 'pre' : 'mid', done: planDoneNow() });
      // N5 (review ruling ②, turn-local scope): the rebuilt state carries the
      // PRE-compaction usage until a fresh reply lands — the overflow
      // proximity reading must not trust it for the REST of this turn.
      compactedThisTurn = true;
      // The reply that follows must START within compactResendStartTimeoutMs
      // (disarmed when the resend request is issued — see createTurnWatchdogs).
      watchdogs.onCompactionEnded(true);
      debug(`${kind} compaction finished`);
      return true;
    } catch (error) {
      watchdogs.onCompactionEnded(false);
      // Review I4 + N2: a genuine failure is recorded on polo_turn_end.reasons
      // (a failed PRE-SEND compaction still ends the turn 'completed' after the
      // reply — the reason is the only trace on the event stream), split per
      // kind (N6). A user abort — or a watchdog/timeout finalize that already
      // closed the turn mid-compaction — is NOT a compaction failure: no reason.
      if (!abortRequested && !finalized) {
        reasons.add(kind === 'pre-send' ? 'compaction_failed_presend' : 'compaction_failed_recovery');
      }
      debug(`${kind} compaction ${abortRequested || finalized ? 'dropped (turn already stopping)' : 'failed'}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  return {
    turnId: deps.turnId,

    observe(event) {
      if (finalized) return false; // 终态之后不再转发任何事件
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
        // POO-481 (plan §5 按段预算): a tool boundary while the list still has
        // uncompleted items resets the PER-SEGMENT continuation budget — each
        // part of a split-out task gets its own ≤3 continuations. Without an
        // open list (or without the plan loop) it never resets, which keeps
        // the budget identical to the pre-plan turn-total; counters.
        // continuations keeps accumulating for diag either way.
        // POO-481 review P2: the check runs on BOTH boundaries. At a `todo`
        // call's START the store still holds the PRE-call list (the snapshot
        // applies during execute) — a split→列清单 turn whose previous list
        // was empty/absent had ZERO fresh budget for the new list's first
        // segment. At tool_execution_END the accepted snapshot is visible,
        // so the new list's uncompleted items reset the budget right where
        // it becomes true.
        const items = deps.plan?.getRecord()?.items;
        if (planLoopActive() && items && hasUncompletedItems(items) && continuationsThisSegment > 0) {
          debug(`plan segment budget reset at a tool boundary (was ${continuationsThisSegment})`);
          continuationsThisSegment = 0;
        }
      }
      if (event.type === 'agent_end') {
        // Hold the latest agent_end; the loop releases exactly ONE final one
        // after polo_turn_end (order contract).
        heldAgentEnd = event;
        return false;
      }
      if (event.type === 'message_end') {
        const msg = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string } }).message;
        // POO-480 unit 7 — record the truncated tool-call id BEFORE anything
        // else consumes this event (the prefetch decision in
        // handleSessionEvent runs right after observe for the same event).
        // Safety behaviour: NOT gated by autoContinue.
        if (msg?.role === 'assistant' && msg.stopReason === 'length') {
          const truncatedId = lastToolCallId(msg as unknown as Record<string, unknown>);
          if (truncatedId) deps.toolTruncation?.recordTruncatedToolCallIds([truncatedId]);
        }
        if (msg?.role === 'assistant' && msg.stopReason === 'error') {
          if (isOverflowShaped(overflowPatterns, RATE_LIMIT_ERROR_PATTERNS, msg.errorMessage)) {
            // Awaiting the recovery verdict (see heldError) — unchanged since
            // POO-479 unit 4.
            heldError = event;
            return false;
          }
          if (merging) {
            // POO-480 review P1-2: a PLAIN error (5xx/network/auth/billing)
            // while a merge is active must NOT go into the merge buffer — a
            // merged message_end with stopReason 'error' makes the adapter
            // swallow the buffered text (no text_complete → the already-
            // written body never lands in Polo's record and the streaming
            // message runs forever). Hold it: finalize releases the merged
            // body FIRST, then this error (the red card). Outside a merge the
            // baseline live error path is unchanged below.
            heldError = event;
            return false;
          }
        }
        // POO-480 unit 6 — the merge layer (see the header for the states).
        if (msg?.role === 'assistant') {
          if (merging) {
            captureSegment(event, msg as Record<string, unknown>);
            // P3-3: a capture during the abort/halt flush grace resolves the
            // wait early (the SDK's aborted segment landed).
            mergedFlushWaiter?.();
            // P1-1: a tool boundary inside the merge is a flush point — the
            // accumulated text must not stay dangling in the old streaming
            // sub-turn once the tool events start flowing.
            if (hasToolCallBlock(msg as Record<string, unknown>)) flushMergedTextAtToolBoundary();
            return false;
          }
          // POO-481 (plan §5 持有门, BEFORE the length candidate): a run-final
          // autonomous stop (`stop`, body, no tools) on a continuation-valid
          // turn whose CURRENT list predicts 催 or 核验 is held — the terminal
          // exit either merges it into the next run (催) or releases it
          // verbatim-equivalent at finalize (核验 / the no-progress stop).
          // Predictions of 等你确认 or 无进展停 never hold (plan §3): the
          // message flows through live, exactly the pre-plan behaviour.
          if (planHoldCandidate(msg as unknown as Record<string, unknown>)) {
            pendingSegment = { event, message: msg as unknown as Record<string, unknown> };
            debug('plan hold gate: holding the autonomous stop as a pending segment');
            return false;
          }
          // POO-534 (plan §3.6): the pre-delivery hold gate — same held-stop
          // mechanics, an independent predicate (never changes
          // planHoldCandidate), mutually exclusive with the plan gate.
          if (preDeliverHoldCandidate(msg as unknown as Record<string, unknown>)) {
            pendingSegment = { event, message: msg as unknown as Record<string, unknown> };
            pendingPreDeliver = true;
            debug('pre-deliver hold gate: holding the autonomous stop for the delivery check');
            return false;
          }
          if (TURN_RUNTIME_FLAGS.autoContinue
            && msg.stopReason === 'length') {
            const shaped = msg as unknown as Record<string, unknown>;
            // A run-final `length` reply WITH body text and NO tool calls: the
            // continuation candidate. Held proactively — a continuation that
            // commits consumes it into the merge buffer, a turn that ends
            // here releases it (verbatim-equivalent) at finalize.
            if (extractMessageText(shaped).length > 0 && !hasToolCallBlock(shaped)) {
              pendingSegment = { event, message: shaped };
              return false;
            }
          }
        } else if (inRecovery && msg?.role === 'custom') {
          // The hidden reminder's message events never reach the main process
          // (it persists as a display:false custom_message entry SDK-side).
          return false;
        }
      }
      if (inRecovery
        && (event.type === 'agent_start' || event.type === 'turn_start'
          || (event.type === 'message_start'
            && (event as { message?: { role?: string } }).message?.role === 'custom'))) {
        // Continuation runs are not new turns: suppress their lifecycle
        // boundaries and the reminder's message_start so the main process
        // sees ONE turn (plan §4 unit 6). The reminder's message_end custom
        // branch is handled above.
        return false;
      }
      if (TURN_RUNTIME_FLAGS.autoContinue && event.type === 'turn_end') {
        // POO-480 review P2-2: EVERY run-final turn boundary is held while
        // auto-continue may add runs — the recovery runs' boundaries (text
        // merge, thinking-only, empty-retry) and the candidate's boundary
        // alike. Only the LAST one is forwarded, at finalize: the adapter's
        // per-turn resets must run before the NEXT turn but never mid-turn
        // (a mid-turn reset rotates the adapter's currentTurnId/sub-turn ids
        // and left the recovery reply on a bogus `unknown__m0` id). The
        // rollback flag keeps the unit 3 live flow (turn_ends pass through).
        heldTurnEnds.push(event);
        return false;
      }
      return true;
    },

    onRequestIssued() {
      // Ruling ⑦ (see startedSignaled above): exactly one `started` per turn,
      // on the first request issue — before any provider event can stream.
      if (!startedSignaled) {
        startedSignaled = true;
        deps.emitEvent({ type: 'polo_turn_status', phase: 'started' });
      }
      // MS-02: the ordinal feeds the first-event deadline provider (request 1
      // flat 30s; later ones context-scaled — see effectiveFirstEventTimeoutMs).
      modelRequestsIssued += 1;
      watchdogs.onRequestIssued();
    },
    onProviderEvent() { watchdogs.onProviderEvent(); },
    onRequestEnd() { watchdogs.onRequestEnd(); },
    onLimitChange(kind) {
      // POO-480 review P3-1: `auto.limitDowngrades` counts TRUE downgrades
      // only. A rejected raise's fallback ('raise_fallback') means the raised
      // value never took effect — counting it as a downgrade would overstate
      // the ladder resends (unit 8 aggregates retries from this counter on
      // the NEW definition: limitDowngrades = true downgrades only).
      if (kind === 'downgrade') counters.limitDowngrades += 1;
    },

    async run() {
      try {
        // Unit 7: a fresh gate state for this turn (stale ids from an earlier
        // turn or a previous session must never intercept).
        deps.toolTruncation?.beginTurn();
        // POO-481 (plan §3): the round starts at turn admission — an adopted
        // record's already-credited items must NOT count as this round's
        // progress; only credits earned during the round do.
        captureRoundStartCredited();
        // POO-569 B1: the turn-start reinjection — a compaction since the last
        // injection (a manual /compact included) puts the restored context
        // back BEFORE the pre-send judgment reads the occupancy (the injected
        // bytes are part of what it must judge). Never a manual-compact
        // completion path — this runs inside THIS turn's loop, serialized.
        if (TURN_RUNTIME_FLAGS.postCompactionReinject && deps.reinject) {
          const injected = await deps.reinject.maybeReinject();
          if (checkHalted()) return;
          if (injected) debug('context restored at turn start');
        }
        // --- pre-send compaction (flag + threshold; failure → send anyway) ---
        if (TURN_RUNTIME_FLAGS.preSendCompaction
          && preSendCompactionDue(deps.session, deps.reserveTokens())) {
          // POO-569 B4: the compaction-loop breaker — a THIRD consecutive
          // rapid refill refuses the compaction and ENDS THE TURN here (plan
          // 最易做错 #6: not a skip-and-send; the message never leaves, the
          // outcome is compaction_failed and the reason drives the
          //「可手动 /compact 或新开会话」copy).
          if (TURN_RUNTIME_FLAGS.compactionLoopBreaker
            && (deps.consecutiveRapidRefills?.() ?? 0) >= COMPACTION_LOOP_BREAKER_THRESHOLD) {
            reasons.add('compaction_loop_breaker');
            debug('compaction loop breaker tripped at pre-send — ending the turn without compacting');
            finalize('compaction_failed');
            return;
          }
          debug('context nearing the window — compacting before send');
          const ok = await runCompactionStep('pre-send');
          if (checkHalted()) return;
          if (!ok) {
            if (checkAborted()) return;
            // Plan Q3: a failed PRE-SEND compaction never ends the turn —
            // record (polo_turn_end.reasons, review I4) and send anyway.
            // `compaction_failed` as an OUTCOME is reserved for a failed
            // RECOVERY compaction on a true overflow.
          } else if (checkAborted()) {
            return;
          } else {
            // B1 re-anchor #1: compact() rebuilt agent.state.messages from
            // the session entries — the old index no longer points past this
            // turn's user message. Everything from HERE on is this turn's.
            reanchorJudgmentBaseline();
            // POO-569 B1: the compaction is the newest entry → due; put the
            // restored context back before the model request goes out.
            if (TURN_RUNTIME_FLAGS.postCompactionReinject && deps.reinject) {
              const injected = await deps.reinject.maybeReinject();
              if (checkHalted()) return;
              if (checkAborted()) return;
              if (injected) debug('context restored after the pre-send compaction');
            }
          }
        }

        // --- the ONE user prompt of this turn ---
        try {
          await deps.session.prompt(deps.userMessage, {
            images: deps.images && deps.images.length > 0 ? deps.images : undefined,
            streamingBehavior: 'followUp',
          });
        } catch (error) {
          promptError = error instanceof Error ? error.message : String(error);
          debug(`session.prompt failed: ${promptError}`);
        }
        if (checkHalted()) return;

        // --- loop: drain → judge → (recovering) → drain — the user message
        // is NEVER re-sent here; recovery continues the transcript in-place:
        // overflow via agent.continue() (unit 3), truncated replies via the
        // hidden-reminder sendCustomMessage path (POO-480 units 6/7). ---
        for (;;) {
          await drainTurnEvents();
          if (checkHalted()) return;

          const judged = judgeCurrentRun();
          debug(`verdict: ${judged?.verdict.kind ?? 'none'}${promptError ? ' (prompt failed)' : ''}`);

          if (!judged) {
            if (promptError) deps.emitError(promptError, 'prompt_error');
            finalize(pendingFinalOutcome ?? (promptError ? 'error' : 'no_response'));
            return;
          }

          const { verdict, snapshot } = judged;
          const reason = reasonFor(verdict);
          if (reason) reasons.add(reason);

          if (TURN_RUNTIME_FLAGS.overflowRecovery
            && verdict.kind === 'overflow_error'
            && counters.overflowResends < CONTINUATION_LIMITS.overflowRecoveries
            // Single source of truth for the finalized rule (review P3):
            // word-list match (already established by the verdict) AND the
            // window proximity from the message state.
            && isTrueOverflow(overflowPatterns, RATE_LIMIT_ERROR_PATTERNS, snapshot.errorMessage, overflowProximity(deps.session, deps.reserveTokens(), compactedThisTurn))) {
            // POO-569 B4: the breaker gates the RECOVERY compaction too — the
            // held overflow error still releases verbatim through finalize
            // (the red card lands) and the turn ends compaction_failed with
            // the breaker reason. Budget NOT spent: no recovery was attempted.
            if (TURN_RUNTIME_FLAGS.compactionLoopBreaker
              && (deps.consecutiveRapidRefills?.() ?? 0) >= COMPACTION_LOOP_BREAKER_THRESHOLD) {
              reasons.add('compaction_loop_breaker');
              debug('compaction loop breaker tripped at overflow recovery — ending the turn without compacting');
              finalize('compaction_failed');
              return;
            }
            // --- recovering: true overflow (word list AND near the window) ---
            counters.overflowResends += 1;
            const compacted = await runCompactionStep('overflow-recovery');
            if (checkHalted()) return;
            if (!compacted) {
              if (checkAborted()) return;
              // 真超窗且恢复整理失败 → compaction_failed (plan Q3).
              finalize('compaction_failed');
              return;
            }
            if (checkAborted()) return;
            // Drop the trailing error assistant from the REBUILT agent state
            // (compact() read the session entries, where the error message is
            // persisted for history — without this the resent request would
            // carry it; plan §8 最易做错 #3).
            dropTrailingErrorAssistant(deps.session);
            // B1 re-anchor #2: the drop itself shortens the rebuilt array, so
            // the resent reply must be scanned from HERE (the old anchor would
            // sit above it and the recovery's outcome would be misjudged).
            reanchorJudgmentBaseline();
            // POO-569 B1: restore the context BEFORE the recovery resend.
            if (TURN_RUNTIME_FLAGS.postCompactionReinject && deps.reinject) {
              const injected = await deps.reinject.maybeReinject();
              if (checkHalted()) return;
              if (checkAborted()) return;
              if (injected) debug('context restored after the recovery compaction');
            }
            // The recovery resend is COMMITTED: the ORIGINAL overflow error
            // never surfaces now — a successful recovery is invisible to the
            // user (TC-BASE-03). Discard it HERE (not after the await): an
            // error the resent request itself produces fires DURING
            // continue(), repopulates the hold slot fresh, and must survive
            // to finalize for its own red card.
            heldError = null;
            try {
              await deps.session.agent.continue();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              debug(`recovery continue failed: ${message}`);
              // Unit 5 review (P3): the ORIGINAL held error died at the
              // discard above (the resend was committed), and a continue()
              // that throws usually never produced a fresh error event to
              // repopulate the slot — finalize alone would end this turn
              // SILENTLY (outcome on polo_turn_end only, no error on the
              // wire). Surface it on the error channel like the outer
              // `turn loop failed` handler, then finalize. (If a fresh error
              // event DID arrive mid-continue, it repopulates the slot and
              // finalize still releases it — both signals describe the same
              // failure.)
              deps.emitError(message, 'prompt_error');
              finalize('error');
              return;
            }
            continue; // drain + judge the resent run
          }

          if (verdict.kind === 'overflow_error') {
            // The finalized rule said NO recovery: the flag is off (rollback
            // B2), the budget is spent, or the usage reading is not near the
            // window — the original error surfaces verbatim, no compaction.
            debug('overflow-shaped error without recovery (flag/budget/proximity) — surfacing as a plain error');
          }

          // --- POO-480 units 6/7: the continuation table (plan §3 每步判定).
          // The overflow rows above already ran; everything else resolves
          // here — recover (reminder/raise/merge) or the terminal. ---
          const step = resolveStepAction(verdict, {
            autoContinue: TURN_RUNTIME_FLAGS.autoContinue,
            // POO-481 (plan §5 按段预算): the budget resolveStepAction consumes
            // is PER-SEGMENT (reset at tool boundaries on an open list);
            // counters.continuations stays the cumulative diag counter.
            continuations: continuationsThisSegment,
            thinkingRetries: counters.thinkingRetries,
            emptyRetries: counters.emptyRetries,
            // POO-481 (plan Q5/§5): the LAST budgeted text continuation of the
            // segment becomes the split-to-list reminder. Gated to the plan
            // continuation loop — goal / no-plan turns keep the plain
            // continuation (plan §11).
            splitToList: planLoopActive() && TURN_RUNTIME_FLAGS.splitToList,
          });
          if (step.kind === 'recover') {
            // POO-481 (plan Q5/§5): a `split` recovery rides the TEXT merge
            // path (占第 3 次名额, same reminder mechanics) — performRecovery
            // swaps only the reminder copy and the details.kind.
            await performRecovery(step.recovery, reason ?? 'output_limit_text');
            if (checkHalted()) return; // the recovery itself failed and finalized
            continue; // drain + judge the continuation run
          }
          if (step.outcome === 'completed') {
            // POO-481 (plan §5 循环终态出口): the plan judgment runs BEFORE
            // the plain finalize — 催/核验 branches merge-or-ask, the rest
            // finalize right here with the plan state written first.
            const planExit = await planCompletedExit();
            if (planExit === 'finalized') return;
            if (planExit === 'continued') continue; // drain + judge the continuation run
            // POO-534 (plan §3.6): the pre-delivery judgment — reached only
            // when the plan loop passed through (the plan verify parking did
            // NOT cover this turn) and the hold gate parked this stop.
            const preDeliverExit = await preDeliverCompletedExit();
            if (preDeliverExit === 'finalized') return;
            if (preDeliverExit === 'continued') continue; // drain + judge the fix run
          }
          finalize(step.outcome);
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debug(`turn loop failed: ${message}`);
        // A watchdog/abort finalize may already have closed the turn while an
        // in-flight step rejected — the terminal stays theirs (review P3).
        if (finalized) return;
        deps.emitError(message, 'prompt_error');
        finalize('error');
      }
    },

    haltForToolTruncationBudget() {
      halt('incomplete', 'the truncated tool-call block budget was exceeded (unit 7)');
    },

    async requestAbort() {
      if (finalized) return;
      abortRequested = true;
      // POO-481 (plan §5 中止): a parked plan-verification wait gives up
      // immediately — the pending response no longer matters once the user
      // stopped; the loop's checkAborted finalizes 'aborted' (the held reply
      // still lands through releaseMergedReply).
      verifyAbortWake?.();
      // Review I1 — the bound starts BEFORE session.abort() and races the
      // WHOLE abort path: the loop normally finalizes on the abort's
      // agent_end (held → judged → finalized), but a wedged session.abort()
      // must not hang the abort RPC either. On timeout this function
      // finalizes 'aborted' DIRECTLY; an abort that settles later is
      // harmless (post-terminal events are dropped by the observe gate), so
      // it is deliberately not awaited past the race.
      // P3-3 (review closing): with a merge active the worst-case finalization
      // is TWO windows — this race's bail (drainDeadlineMs) PLUS the flush
      // grace below (drainDeadlineMs) = 2×drainDeadlineMs, 20s at the shipped
      // defaults — still bounded either way: worst case the buffered text is
      // released as-is after the grace.
      let wake: (() => void) | undefined;
      const timeoutGate = new Promise<void>(resolve => { wake = resolve; });
      const timeoutHandle = clock.setTimeout(() => wake?.(), params.drainDeadlineMs);
      const aborting = abortSession();
      try {
        await Promise.race([finalizedPromise, timeoutGate]);
      } finally {
        clock.clearTimeout(timeoutHandle);
      }
      // POO-480 review P3-3: the bail fired before the turn settled. With a
      // merge active, the in-flight segment's partial text is still only in
      // the renderer — grant the bounded flush grace so the SDK's aborted
      // message_end lands in the buffer before the one-shot release.
      if (!finalized) {
        const grace = awaitMergedFlushGrace();
        if (grace) await grace;
      }
      if (!finalized) finalize('aborted');
      void aborting;
    },

    dispose() {
      watchdogs.dispose();
    },
  };
}
