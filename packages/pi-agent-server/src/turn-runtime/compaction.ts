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
 *     assistant (twice: before AND after compact, because compact rebuilds
 *     agent state from the session entries where the error message is
 *     persisted for history; plan §8 最易做错 #3).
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
 * The last assistant message that carries a usable usage record (error and
 * aborted messages do not — same rule as the SDK's getAssistantUsage).
 */
export function lastValidAssistantUsageMessage(messages: readonly AgentMessage[]): AgentMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: string; stopReason?: string; usage?: unknown } | undefined;
    if (message?.role !== 'assistant') continue;
    if (message.stopReason === 'aborted' || message.stopReason === 'error') continue;
    if (message.usage && typeof message.usage === 'object') return messages[index];
  }
  return undefined;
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
 * the window (no staleness guard — the errored turn's own context IS the
 * evidence). When no valid usage exists the occupancy reads 0, which is
 * "near" only for a window smaller than reserveTokens.
 */
export function overflowProximity(session: Parameters<typeof windowReadings>[0], reserveTokens: number): boolean {
  const readings = windowReadings(session);
  if (!readings) return false;
  return isNearWindow(readings.contextTokens, readings.contextWindow, reserveTokens);
}

/**
 * Drop the trailing error assistant message from agent state (the SDK
 * recovery's own move). The session entry PERSISTS — that is why the caller
 * must drop again after compact() rebuilds agent state from the session.
 */
export function dropTrailingErrorAssistant(session: { agent: { state: { messages: AgentMessage[] } } }): boolean {
  const messages = session.agent.state.messages;
  const last = messages[messages.length - 1] as { role?: string; stopReason?: string } | undefined;
  if (last?.role !== 'assistant' || last.stopReason !== 'error') return false;
  session.agent.state.messages = messages.slice(0, -1);
  return true;
}

// ---------------------------------------------------------------------------
// The compaction chain + deadline runner
// ---------------------------------------------------------------------------

export interface SerializedCompactions {
  /** Run `operation` strictly after every previously enqueued one settled. */
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** True while an operation is queued or running (diagnostics/tests). */
  busy(): boolean;
}

/** One promise chain serializing manual and runtime compactions on a session. */
export function createCompactionChain(): SerializedCompactions {
  let tail: Promise<unknown> = Promise.resolve();
  let running = 0;
  return {
    run<T>(operation: () => Promise<T>): Promise<T> {
      const result = tail.then(operation, operation);
      running += 1;
      tail = result.then(() => {
        running -= 1;
      }, () => {
        running -= 1;
      });
      return result;
    },
    busy: () => running > 0,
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
