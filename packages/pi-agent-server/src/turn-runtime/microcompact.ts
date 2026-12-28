/**
 * POO-568 A2 — pressure-triggered microcompact (自动瘦身) as PURE functions.
 *
 * Decision logic only — no I/O, no SDK calls (unit-testable; the request-time
 * wiring lives in output-limit.ts's installMicrocompactStream, POO-568 A3).
 * Semantics follow the ZCode reference (compact/microcompact.ts) adapted to
 * the Plan's locked trade-offs:
 *
 *  - Trigger: pressure ONLY (D12 原文) — the SAME threshold formula as the
 *    compaction pre-send check: `contextTokens > contextWindow −
 *    reserveTokens`. No idle trigger, no ratios.
 *  - Candidates: toolResult messages, grouped by the assistant message that
 *    precedes them (one assistant's tool results = one group). The LAST
 *    {@link MICROCOMPACT_KEEP_RECENT_GROUPS} groups stay untouched (轮次连续
 *    性不断); every earlier group is clearable.
 *  - Never cleared: error results (`isError`), results containing image
 *    blocks, results of keep-list tools (todo / SubmitPlan / request_user_input
 *    / load_tools / use_tool / goal_update / set_session_labels), results
 *    already replaced by a placeholder, and results below the per-candidate
 *    {@link MICROCOMPACT_MIN_CANDIDATE_TOKENS} floor (占位要带路径先落盘，清
 *    小结果不划算).
 *  - A clear only lands when the total estimated saving reaches
 *    {@link MICROCOMPACT_MIN_SAVINGS_TOKENS}; otherwise the request copy is
 *    left intact (nothing_to_clear / below_min_savings).
 *  - Placeholders carry the ORIGINAL absolute path of the file the wiring
 *    wrote the full text to (占位文本含原始绝对路径; A3 derives the file name
 *    deterministically from the toolCallId via {@link clearedResultFileName}
 *    so the replacement is byte-stable across requests and prompt-cache
 *    friendly).
 *
 * INVARIANT (plan §最易做错 #4): the transform only reshapes a COPY of the
 * request's message list. Session state and the caller's Context object are
 * never touched — applyMicrocompact builds a new array and copies only the
 * replaced entries.
 */
import { estimateTokens } from '@mariozechner/pi-coding-agent';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { isNearWindow } from './turn-state-machine.ts';

/** Tool results whose latest N groups are never cleared (plan D12: 最近 5 组). */
export const MICROCOMPACT_KEEP_RECENT_GROUPS = 5;

/** A clear must save at least this many estimated tokens to land. */
export const MICROCOMPACT_MIN_SAVINGS_TOKENS = 256;

/** Per-candidate floor: smaller results are not worth the placeholder+file. */
export const MICROCOMPACT_MIN_CANDIDATE_TOKENS = 1_000;

/**
 * Results of these tools carry conversation-critical state (plan/task lists,
 * user interaction, tool dispatch, goals, labels) — never candidates.
 */
export const MICROCOMPACT_KEEP_TOOL_NAMES: ReadonlySet<string> = new Set([
  'todo',
  'SubmitPlan',
  'request_user_input',
  'load_tools',
  'use_tool',
  'goal_update',
  'set_session_labels',
]);

/**
 * Prefix of the placeholder text the wiring substitutes for a cleared
 * result. Detection by this prefix makes the transform idempotent across
 * requests (an already-cleared result is never re-planned).
 */
export const MICROCOMPACT_PLACEHOLDER_PREFIX = '[Old tool result cleared';

/** long_responses/ file name for one cleared result — DETERMINISTIC from the
 *  toolCallId (plan §最易做错 #5): the placeholder is byte-stable across
 *  requests, so clearing one old group does not shift later request prefixes
 *  and the prompt cache keeps hitting. */
export function clearedResultFileName(toolCallId: string): string {
  const sanitized = toolCallId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown';
  return `cleared_${sanitized}.txt`;
}

/** The absolute-path placeholder text the model sees for a cleared result. */
export function buildClearedPlaceholder(path: string, estTokens: number): string {
  return [
    `${MICROCOMPACT_PLACEHOLDER_PREFIX} under context pressure (~${estTokens} tokens)`,
    `Full content saved to: ${path}`,
    'Use the Read tool on that path if you need the original content.',
  ].join('\n');
}

/** True when a toolResult's text IS a placeholder (already cleared). */
export function isClearedPlaceholderText(text: string): boolean {
  return text.startsWith(MICROCOMPACT_PLACEHOLDER_PREFIX);
}

/** Flat text of a toolResult content array (text blocks joined; images ignored). */
export function toolResultText(content: readonly unknown[]): string {
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      text += (block as { text?: unknown }).text ?? '';
    }
  }
  return text;
}

/** The SDK estimateTokens takes ONE message — sum over the request copy. */
export function estimateRequestTokens(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateTokens(message);
  }
  return total;
}

/** Pressure readings for the trigger check (the caller resolves them). */
export interface MicrocompactPressureReadings {
  contextTokens: number;
  contextWindow: number;
  reserveTokens: number;
}

/**
 * The trigger: pressure ONLY, the SAME formula as the compaction pre-send
 * check. Zero occupancy (no valid usage evidence) never triggers.
 */
export function microcompactDue(readings: MicrocompactPressureReadings | undefined): boolean {
  if (!readings) return false;
  if (!(readings.contextTokens > 0)) return false;
  if (!(readings.contextWindow > 0)) return false;
  return isNearWindow(readings.contextTokens, readings.contextWindow, readings.reserveTokens);
}

// ---------------------------------------------------------------------------
// Candidate planning
// ---------------------------------------------------------------------------

interface ToolResultCandidate {
  index: number;
  toolCallId: string;
  toolName: string;
  estTokens: number;
}

/** One result the plan clears (index into the request's message array). */
export interface MicrocompactClearedCandidate {
  index: number;
  toolCallId: string;
  toolName: string;
  estTokens: number;
}

export type MicrocompactDecision =
  | 'not_triggered'
  | 'no_candidates'
  | 'nothing_to_clear'
  | 'below_min_savings'
  | 'applied';

/**
 * Calibration overrides. Production wiring passes nothing (the shipped
 * constants above are the values); tests and future calibration can tighten
 * the boundaries without touching the defaults.
 */
export interface MicrocompactConfig {
  keepRecentGroups?: number;
  minCandidateTokens?: number;
  minSavingsTokens?: number;
}

export interface MicrocompactPlan {
  decision: MicrocompactDecision;
  /** When decision === 'applied': the results to clear, oldest group first. */
  candidates: MicrocompactClearedCandidate[];
  /** Estimated tokens of the request messages before the clear. */
  tokensBefore: number;
  /** Estimated saving (>= min savings when applied). */
  tokensSaved?: number;
}

/**
 * Collect the clearable toolResult candidates as GROUPS (one group per
 * preceding assistant message; toolResults before any assistant form
 * standalone groups). Never candidates: keep-list tools, error results,
 * image content, envelope-marked results (details.poloEnvelope), already-
 * cleared placeholders, below-floor sizes.
 */
function collectCandidateGroups(
  messages: readonly AgentMessage[],
  minCandidateTokens: number,
): ToolResultCandidate[][] {
  const groups: ToolResultCandidate[][] = [];
  let currentGroup: ToolResultCandidate[] | undefined;

  const flushCurrentGroup = (): void => {
    if (currentGroup && currentGroup.length > 0) groups.push(currentGroup);
    currentGroup = undefined;
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index] as { role?: string } | undefined;
    if (message?.role === 'assistant') {
      // One assistant's tool results = one group.
      flushCurrentGroup();
      currentGroup = [];
      continue;
    }
    if (message?.role !== 'toolResult') continue;

    const toolResult = message as unknown as {
      role: 'toolResult';
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      details?: unknown;
      content?: readonly unknown[];
    };
    if (!toolResult.toolCallId || !toolResult.toolName) continue;
    if (MICROCOMPACT_KEEP_TOOL_NAMES.has(toolResult.toolName)) continue;
    if (toolResult.isError === true) continue;
    // POO-568 review P2-5: an envelope-marked result's full text already
    // lives in long_responses/ behind details.poloEnvelope — clearing it
    // again would stack a placeholder on an envelope and double-book its id.
    // Explicit exclusion, not just the token floor.
    const details = toolResult.details as { poloEnvelope?: unknown } | null | undefined;
    if (details && typeof details === 'object' && details.poloEnvelope !== undefined) continue;
    const content = toolResult.content ?? [];
    const hasImage = content.some(
      block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'image',
    );
    if (hasImage) continue;
    const text = toolResultText(content);
    if (isClearedPlaceholderText(text)) continue;
    const estTokens = estimateTokens(toolResult as unknown as AgentMessage);
    if (estTokens < minCandidateTokens) continue;

    const candidate: ToolResultCandidate = { index, toolCallId: toolResult.toolCallId, toolName: toolResult.toolName, estTokens };
    if (!currentGroup) {
      // Defensive: toolResults without a preceding assistant (restored
      // / trimmed histories) form standalone groups instead of being lost.
      groups.push([candidate]);
      continue;
    }
    currentGroup.push(candidate);
  }
  flushCurrentGroup();
  return groups;
}

/**
 * Plan the clear for ONE request's message copy. Pure: reads the messages,
 * returns which entries to replace — the caller decides the placeholders
 * (it owns the paths) and applies them via applyMicrocompact.
 */
export function planMicrocompact(
  messages: readonly AgentMessage[],
  readings: MicrocompactPressureReadings | undefined,
  config: MicrocompactConfig = {},
): MicrocompactPlan {
  if (!microcompactDue(readings)) {
    return { decision: 'not_triggered', candidates: [], tokensBefore: 0 };
  }

  const keepRecentGroups = config.keepRecentGroups ?? MICROCOMPACT_KEEP_RECENT_GROUPS;
  const minCandidateTokens = config.minCandidateTokens ?? MICROCOMPACT_MIN_CANDIDATE_TOKENS;
  const minSavingsTokens = config.minSavingsTokens ?? MICROCOMPACT_MIN_SAVINGS_TOKENS;

  const tokensBefore = estimateRequestTokens(messages);
  const groups = collectCandidateGroups(messages, minCandidateTokens);
  if (groups.length === 0) {
    return { decision: 'no_candidates', candidates: [], tokensBefore };
  }

  const clearGroupCount = groups.length - keepRecentGroups;
  if (clearGroupCount <= 0) {
    return { decision: 'nothing_to_clear', candidates: [], tokensBefore };
  }

  const toClear = groups.slice(0, clearGroupCount).flat();
  // The placeholder cost is estimated with the deterministic file name as the
  // path surrogate — the wiring writes exactly that name, so the estimate is
  // within a few tokens of the real placeholder (paths differ only by the
  // session-directory prefix, constant across the session's requests).
  // estimateTokens only reads message shapes: a string-content user message
  // is the chars/4 estimator for plain text.
  const placeholderCost = toClear.reduce(
    (sum, candidate) => sum + estimateTokens({
      role: 'user',
      content: buildClearedPlaceholder(clearedResultFileName(candidate.toolCallId), candidate.estTokens),
      timestamp: 0,
    } as AgentMessage),
    0,
  );
  const tokensSaved = Math.max(0, toClear.reduce((sum, candidate) => sum + candidate.estTokens, 0) - placeholderCost);
  if (tokensSaved < minSavingsTokens) {
    return { decision: 'below_min_savings', candidates: [], tokensBefore, tokensSaved };
  }

  return {
    decision: 'applied',
    candidates: toClear.map(({ index, toolCallId, toolName, estTokens }) => ({ index, toolCallId, toolName, estTokens })),
    tokensBefore,
    tokensSaved,
  };
}

// ---------------------------------------------------------------------------
// Application (request copy transform)
// ---------------------------------------------------------------------------

export interface MicrocompactReplacement {
  index: number;
  /** Absolute path the full text was written to (original path, never rewritten). */
  path: string;
}

/**
 * Apply the plan to a COPY of the request's messages: every replaced entry
 * becomes a fresh ToolResultMessage carrying the placeholder text; all other
 * entries keep their object identity (prefix stability → prompt cache). The
 * input array and the session state are NEVER mutated (plan invariant #4).
 * Returns the new message array plus the cleared ids for the jsonl event.
 */
export function applyMicrocompact(
  messages: readonly AgentMessage[],
  replacements: readonly MicrocompactReplacement[],
): { messages: AgentMessage[]; clearedToolCallIds: string[] } {
  if (replacements.length === 0) {
    return { messages: [...messages], clearedToolCallIds: [] };
  }
  const byIndex = new Map<number, MicrocompactReplacement>(replacements.map(r => [r.index, r]));
  const clearedToolCallIds: string[] = [];
  const next = [...messages];
  for (const [index, replacement] of byIndex) {
    const original = next[index] as unknown as
      | { role: 'toolResult'; toolCallId?: string; toolName?: string; isError?: boolean; timestamp?: number; content?: readonly unknown[] }
      | undefined;
    if (!original || original.role !== 'toolResult') continue;
    const estTokens = estimateTokens(original as unknown as AgentMessage);
    const placeholder = buildClearedPlaceholder(replacement.path, estTokens);
    next[index] = {
      role: 'toolResult',
      toolCallId: original.toolCallId ?? '',
      toolName: original.toolName ?? '',
      content: [{ type: 'text', text: placeholder }],
      isError: false,
      timestamp: original.timestamp ?? 0,
    } as unknown as AgentMessage;
    if (original.toolCallId) clearedToolCallIds.push(original.toolCallId);
  }
  return { messages: next, clearedToolCallIds };
}
