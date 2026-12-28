/**
 * POO-479 unit 3 — worker-side explicit compaction.
 *
 * Three pieces the turn runtime and the session server share:
 *  1. The compaction CHAIN — one promise chain serializing EVERY compaction
 *     on a session (pre-send, overflow recovery, manual /compact). This
 *     replaces the deleted `waitForCompaction` polling: concurrent
 *     `session.compact()` calls were the documented AbortController race
 *     (polo-ai-oss#464), so operations now QUEUE instead of racing, and each
 *     carries its own deadline (TURN_RUNTIME.compactionDeadlineMs) instead
 *     of an unbounded wait.
 *  2. The window readings for the "何时整理" threshold — the SAME formula as
 *     the SDK's own check (`contextTokens > contextWindow - reserveTokens`,
 *     pi-coding-agent compaction.js:149-152) with the worker as the data
 *     source (plan Q3): usage from the last valid assistant message in
 *     `agent.state.messages` via the SDK's exported calculateContextTokens,
 *     window from the active model, reserveTokens from Polo's pinned
 *     settings manager (real values live there — retry-policy.ts keeps
 *     reserveTokens/keepRecentTokens).
 *  3. The overflow-recovery message surgery — drop the trailing error
 *     assistant from the REBUILT agent state ONCE, after compact()
 *     (compact() reads the session entries, where the error message stays
 *     persisted for history; without the post-compact drop the resent
 *     request would carry it — plan §8 最易做错 #3).
 */
import {
  calculateContextTokens,
  estimateTokens,
  type CompactionResult,
} from '@mariozechner/pi-coding-agent';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { isNearWindow, type TurnClock, realTurnClock } from './turn-state-machine.ts';
import { TURN_RUNTIME } from './params.ts';

/** Mirror of the SDK DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384). */
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export interface WindowReadings {
  contextTokens: number;
  contextWindow: number;
}

/**
 * Context tokens for the threshold check: SDK calculateContextTokens on the
 * last valid assistant usage, plus a chars/4 estimate for messages AFTER it
 * (the same estimateContextTokens shape the SDK's own _checkCompaction uses
 * for error messages).
 */
export function estimateContextTokensOfMessages(messages: readonly AgentMessage[]): number {
  let usageIndex = -1;
  let usageTokens = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: string; stopReason?: string; usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number } } | undefined;
    if (message?.role !== 'assistant') continue;
    if (message.stopReason === 'aborted' || message.stopReason === 'error') continue;
    if (!message.usage || typeof message.usage !== 'object') continue;
    const usage = message.usage;
    usageTokens = calculateContextTokens({
      totalTokens: usage.totalTokens ?? 0,
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
    } as Parameters<typeof calculateContextTokens>[0]);
    usageIndex = index;
    break;
  }
  if (usageIndex < 0) return 0;
  let trailingTokens = 0;
  for (let index = usageIndex + 1; index < messages.length; index++) {
    trailingTokens += estimateTokens(messages[index] as Parameters<typeof estimateTokens>[0]);
  }
  return usageTokens + trailingTokens;
}

/**
 * Whether the session's latest valid assistant usage is STALE — i.e. from
 * before the latest compaction (same staleness guard as the SDK's
 * _checkCompaction: kept pre-compaction usage reflects the old, larger
 * context and would retrigger compaction on every turn after one finished).
 */
export function hasCompactionAfterLastUsage(messages: readonly AgentMessage[]): boolean {
  let lastCompactionAt: number | undefined;
  let lastUsageAt: number | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: string; timestamp?: number } | undefined;
    if (lastCompactionAt === undefined && message?.role === 'compactionSummary') {
      lastCompactionAt = message.timestamp ?? -1;
    }
    if (lastUsageAt === undefined && message?.role === 'assistant') {
      const shaped = message as { stopReason?: string; timestamp?: number };
      if (shaped.stopReason !== 'aborted' && shaped.stopReason !== 'error') {
        lastUsageAt = shaped.timestamp ?? -1;
      }
    }
    if (lastCompactionAt !== undefined && lastUsageAt !== undefined) break;
  }
  if (lastCompactionAt === undefined || lastUsageAt === undefined) return false;
  return lastUsageAt <= lastCompactionAt;
}

/**
 * The threshold readings for one session: contextTokens from the message
 * state (0 when no valid usage exists yet — the caller decides what that
 * means for the check), contextWindow from the ACTIVE model. `undefined`
 * when there is no model or the window is unset.
 */
export function windowReadings(session: { model?: { contextWindow?: number }; agent: { state: { messages: readonly AgentMessage[] } } }): WindowReadings | undefined {
  const contextWindow = session.model?.contextWindow ?? 0;
  if (!(contextWindow > 0)) return undefined;
  return { contextTokens: estimateContextTokensOfMessages(session.agent.state.messages), contextWindow };
}

/**
 * The pre-send verdict: compaction is due when the SAME threshold formula as
 * the SDK fires AND the usage is not stale (pre-compaction usage must not
 * retrigger). Returns false whenever the readings are unknown. No valid
 * assistant usage at all (contextTokens 0 — fresh session or only errors)
 * means there is no occupancy evidence and nothing to compact: never
 * pre-compact on it (the SDK's own check bails the same way).
 */
export function preSendCompactionDue(
  session: Parameters<typeof windowReadings>[0],
  reserveTokens: number,
): boolean {
  const readings = windowReadings(session);
  if (!readings) return false;
  if (!(readings.contextTokens > 0)) return false;
  if (hasCompactionAfterLastUsage(session.agent.state.messages)) return false;
  return isNearWindow(readings.contextTokens, readings.contextWindow, reserveTokens);
}

/**
 * The finalized overflow rule's proximity half at judgment time: usage near
 * the window. Staleness guard (review ruling ②, N5 — TURN-LOCAL scope): the
 * caller reports whether THIS turn already compacted successfully; while it
 * did, the rebuilt state still carries the PRE-compaction usage — reading it
 * as current occupancy would call a small post-compaction context "near" and
 * misroute non-overflow errors into recovery, so the reading is frozen for
 * the rest of the turn. A compaction from BEFORE this turn (a manual
 * /compact, a previous turn's pre-send) no longer gates the verdict: the
 * message-timestamp heuristic used here previously also froze those turns'
 * judgments even though their stale-but-best-available usage is the only
 * occupancy evidence. When no valid usage exists the occupancy reads 0,
 * which is "near" only for a window smaller than reserveTokens.
 */
export function overflowProximity(
  session: Parameters<typeof windowReadings>[0],
  reserveTokens: number,
  compactedThisTurn: boolean,
): boolean {
  if (compactedThisTurn) return false;
  const readings = windowReadings(session);
  if (!readings) return false;
  return isNearWindow(readings.contextTokens, readings.contextWindow, reserveTokens);
}

/**
 * Drop the trailing error assistant message from agent state (the SDK
 * recovery's own move). The session entry PERSISTS — compact() reads the
 * session entries, so the drop happens AFTER compact() rebuilt agent state
 * from them (exactly once; see the module header).
 */
export function dropTrailingErrorAssistant(session: { agent: { state: { messages: AgentMessage[] } } }): boolean {
  const messages = session.agent.state.messages;
  const last = messages[messages.length - 1] as { role?: string; stopReason?: string } | undefined;
  if (last?.role !== 'assistant' || last.stopReason !== 'error') return false;
  session.agent.state.messages = messages.slice(0, -1);
  return true;
}

// ---------------------------------------------------------------------------
// POO-568 — polo.compaction-event session entries (jsonl trace, CEV-04/06)
// ---------------------------------------------------------------------------

/** Custom-entry type under which envelope / microcompact events are recorded. */
export const POLO_COMPACTION_EVENT_CUSTOM_TYPE = 'polo.compaction-event';

/** POO-568 A1: one large tool result saved to the long_responses/ envelope. */
export interface PoloEnvelopeCompactionEvent {
  kind: 'envelope';
  /** Tool that produced the result (SDK tool name). */
  toolName: string;
  /** Absolute path of the envelope file (原始绝对路径，协议数据不改写). */
  path: string;
  /** UTF-8 byte size of the saved text. */
  bytes: number;
  /** Density-aware token estimate of the saved text. */
  estTokens: number;
}

/** POO-568 A3: one pressure-triggered microcompact applied to a request. */
export interface PoloMicrocompactCompactionEvent {
  kind: 'microcompact';
  /**
   * toolCallIds NEWLY cleared by THIS event (review P1-2: an already-cleared
   * id is never re-listed — the cleared set only grows, so an unchanged set
   * emits no event at all).
   */
  clearedToolCallIds: string[];
  /** long_responses/cleared_*.txt absolute paths (原始绝对路径). */
  files: string[];
  /**
   * Estimated tokens saved, recomputed from the candidates ACTUALLY cleared
   * (writes succeeded) minus their placeholder cost — review P2-6: not the
   * planner's plan-level number, which assumes every planned candidate
   * landed.
   */
  tokensSaved: number;
}

/** POO-569 B4 review P1-5: a manual /compact COMPLETED — resets the loop breaker's streak. */
export interface PoloManualCompactionEvent {
  kind: 'manual';
}

export type PoloCompactionEventData = PoloEnvelopeCompactionEvent | PoloMicrocompactCompactionEvent | PoloManualCompactionEvent;

// ---------------------------------------------------------------------------
// POO-569 B4 — the compaction-loop breaker's entry derivation
// ---------------------------------------------------------------------------

/**
 * Consecutive rapid refills that trip the breaker: at the THIRD the next
 * needed AUTO compaction is refused and the turn ends `compaction_failed`
 * (initial compaction + two more allowed — ZCode 同语义, spec CRE-04).
 */
export const COMPACTION_LOOP_BREAKER_THRESHOLD = 3;

/**
 * A "rapid refill": fewer than this many tool-bearing assistant messages
 * between two compactions — the context came back without real work.
 */
export const RAPID_REFILL_TOOL_ASSISTANTS = 3;

/** The one entry shape the derivations need (structural — no SDK import). */
export interface DerivableSessionEntry {
  type?: unknown;
  /** Message entries: `message` carries the role + content; tool-result messages add toolCallId/isError. */
  message?: { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown };
  customType?: unknown;
  /** Custom entries (type:'custom') carry their payload under `data`. */
  data?: unknown;
}

/** Whether one session entry is an assistant message carrying a tool call. */
function isToolBearingAssistant(entry: DerivableSessionEntry): boolean {
  if (entry?.type !== 'message') return false;
  if (entry.message?.role !== 'assistant') return false;
  const content = entry.message.content;
  return Array.isArray(content) && content.some(block => (block as { type?: unknown } | null)?.type === 'toolCall');
}

/** Tool-bearing assistant count in entries[fromIndex + 1 .. toIndex] (both exclusive-inclusive as indexes). */
function toolBearingAssistantsBetween(entries: readonly DerivableSessionEntry[], fromIndex: number, toIndex: number): number {
  let count = 0;
  for (let index = fromIndex + 1; index <= toIndex; index++) {
    if (isToolBearingAssistant(entries[index]!)) count += 1;
  }
  return count;
}

/**
 * The current branch's session entries for the entry derivations. Best-effort:
 * a session without a store (ephemeral) or a failing read yields [] — the
 * derivations degrade to "no history" (breaker never trips), never throw.
 */
export function branchEntriesOf(session: { sessionManager?: { getBranch?: () => unknown[] } } | null | undefined): DerivableSessionEntry[] {
  try {
    return (session?.sessionManager?.getBranch?.() ?? []) as DerivableSessionEntry[];
  } catch {
    return [];
  }
}

/**
 * POO-569 B4 — consecutive rapid refills derived from the session BRANCH
 * entries (sessionManager.getBranch()): the append-only jsonl survives
 * compactions (the cut only reshapes model context), so the count survives
 * restarts and needs no counter state.
 *
 * Intervals, in order: session start → C1 (the INITIAL compaction — free,
 * never counted), C1 → C2, …, and the TRAILING interval Cn → end of branch
 * (the refill PENDING at judgment time — it counts, otherwise the third
 * refill could never be derivable without a fourth compaction entry:
 * 初次压缩后再允许两次，第三次快速回满后停止). Walking BACKWARD from the
 * trailing interval, the count is the run of consecutive intervals with
 * fewer than 3 tool-bearing assistants; the first real-work interval stops
 * it. Consequences:
 *  - A session with no compaction → 0 → never trips.
 *  - Real work since the last compaction → the pending refill is not rapid →
 *    0 (the streak is broken by real work).
 *  - A manual /compact writes a compaction entry like any other and is never
 *    BLOCKED by this count (only the auto paths consult it).
 *  - Review P1-5 ruling: a COMPLETED manual /compact RESETS the streak. The
 *    trip copy promises「可手动 /compact」as the way out — without the reset
 *    a small-window model that refills rapidly even after the manual compact
 *    would stay over the burned count and the promised exit would be a dead
 *    end. handleCompact appends a kind:'manual' compaction event on success;
 *    everything up to and including the LAST such event is ignored here, so
 *    the first auto compaction after a manual one is free again and each
 *    manual compaction buys a fresh bounded budget of three auto compactions.
 */
export function consecutiveRapidRefills(entries: readonly DerivableSessionEntry[]): number {
  // The manual-reset boundary (review P1-5): the LAST kind:'manual'
  // compaction event. Everything before it is forgiven — only compaction
  // entries AFTER it join the streak derivation.
  let lastManual = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type === 'custom' && entry.customType === POLO_COMPACTION_EVENT_CUSTOM_TYPE) {
      if ((entry.data as { kind?: unknown } | undefined)?.kind === 'manual') lastManual = index;
    }
  }
  const compactionIndexes: number[] = [];
  for (let index = lastManual + 1; index < entries.length; index++) {
    if (entries[index]?.type === 'compaction') compactionIndexes.push(index);
  }
  if (compactionIndexes.length === 0) return 0;
  const lastCompaction = compactionIndexes[compactionIndexes.length - 1]!;
  // The pending refill first: real work since the last compaction → not a
  // rapid chain, stop at 0.
  if (toolBearingAssistantsBetween(entries, lastCompaction, entries.length - 1) >= RAPID_REFILL_TOOL_ASSISTANTS) {
    return 0;
  }
  let count = 1;
  // Recorded compaction-to-compaction intervals, newest first. The FIRST
  // interval in this window (the manual reset — or the session start — up to
  // C1) is deliberately skipped: the first compaction after a reset is the
  // free one (初次压缩后再允许两次).
  for (let c = compactionIndexes.length - 1; c >= 1; c--) {
    const from = compactionIndexes[c - 1]!;
    const to = compactionIndexes[c]!;
    if (toolBearingAssistantsBetween(entries, from, to) < RAPID_REFILL_TOOL_ASSISTANTS) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

type CompactionEventSession = {
  sessionManager: { appendCustomEntry(customType: string, data?: unknown): string };
};

/**
 * Append one compaction-event custom entry to the session jsonl. Best-effort
 * observability: a missing session (ephemeral session without a store) or a
 * failing write must never break the tool path — swallowed silently.
 */
export function appendCompactionEvent(
  session: CompactionEventSession | null | undefined,
  event: PoloCompactionEventData,
): void {
  if (!session) return;
  try {
    session.sessionManager.appendCustomEntry(POLO_COMPACTION_EVENT_CUSTOM_TYPE, event);
  } catch {
    // Observability must never break the tool path or the request.
  }
}

// ---------------------------------------------------------------------------
// The compaction chain + deadline runner
// ---------------------------------------------------------------------------

export interface SerializedCompactions {
  /** Run `operation` strictly after every previously enqueued one settled. */
  run<T>(operation: () => Promise<T>): Promise<T>;
}

/** One promise chain serializing manual and runtime compactions on a session. */
export function createCompactionChain(): SerializedCompactions {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(operation: () => Promise<T>): Promise<T> {
      const result = tail.then(operation, operation);
      tail = result.then(() => { }, () => { });
      return result;
    },
  };
}

export interface CompactionRunOptions {
  customInstructions?: string;
  deadlineMs?: number;
  clock?: TurnClock;
  /** Called when the deadline aborts the compaction (caller records it). */
  onDeadline?: () => void;
}

/**
 * One explicit compaction with a deadline (TURN_RUNTIME.compactionDeadlineMs
 * by default). On deadline the SDK compaction is aborted (its own
 * AbortController — the same lever /compact has always had) and the promise
 * rejects; the chain stays intact for the next operation.
 */
export async function runCompactionWithDeadline(
  session: { compact(customInstructions?: string): Promise<CompactionResult>; abortCompaction(): void },
  options: CompactionRunOptions = {},
): Promise<CompactionResult> {
  const deadlineMs = options.deadlineMs ?? TURN_RUNTIME.compactionDeadlineMs;
  const clock = options.clock ?? realTurnClock;
  let deadlineHandle: unknown;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    deadlineHandle = clock.setTimeout(() => {
      timedOut = true;
      reject(new Error(`Compaction exceeded its ${Math.round(deadlineMs / 1000)}s deadline`));
    }, deadlineMs);
  });
  try {
    return await Promise.race([
      session.compact(options.customInstructions),
      deadline,
    ]);
  } catch (error) {
    if (timedOut) {
      options.onDeadline?.();
      // Cancel the SDK-side compaction so its summary request stops too.
      try { session.abortCompaction(); } catch { /* already gone */ }
    }
    throw error;
  } finally {
    clock.clearTimeout(deadlineHandle);
  }
}
