/**
 * POO-590 — session tool usage counters: exposure / load / call.
 *
 * LOCAL-ONLY event log. One JSON line per event in the session's own store
 * directory (`tool-usage.jsonl`), following the delegate-log.jsonl precedent
 * (SessionManager: async appendFile, failures swallowed). The file rides the
 * session directory the user exports/shares with their session (bundle) —
 * this is a forensic record the user takes with their own data, NOT a
 * telemetry channel.
 *
 * Hard boundary (plan §硬边界): NOTHING here may feed an outbound pathway —
 * no onArgsRejected / session_tool_args_rejected (error-reporting mirrors to
 * polo-admin), no turn_timing / timing-sink (CLIENT_TIMINGS_PATH upload), no
 * forwardDiagRecord event, no diag-log (array-field cap would truncate and
 * records carry no session ownership). Tool behavior, toggles and prompts
 * are untouched — this module only observes.
 */

import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The JSONL filename inside a session's store directory. */
export const TOOL_USAGE_LOG_FILENAME = 'tool-usage.jsonl';

export type ToolUsageKind = 'exposure' | 'load' | 'call';
export type ToolUsageOutcome = 'ok' | 'error' | 'invalid_request';
export type ToolUsageOnDemandMode = 'off' | 'native' | 'dispatcher';
export type ToolUsageBackend = 'pi' | 'claude';

/**
 * One counter event (one JSONL line — an event stream, never pre-aggregated).
 * `tool` is the BARE session-tool name (no `mcp__session__` prefix). Mode and
 * backend ride every event so the funnel stays groupable (exposure→load→call).
 */
export interface ToolUsageEvent {
  /** Epoch ms — when the event was recorded. */
  ts: number;
  kind: ToolUsageKind;
  tool: string;
  outcome: ToolUsageOutcome;
  sessionId: string;
  model: string;
  onDemandMode: ToolUsageOnDemandMode;
  backend: ToolUsageBackend;
}

/**
 * The dependency-injection seam (TU-03 fault injection): production writes
 * one JSONL line per event to the session's `tool-usage.jsonl`; tests swap
 * this for an in-memory recorder or a throwing double.
 */
export interface ToolUsageSink {
  record(event: ToolUsageEvent): void;
}

/**
 * The delegate-log.jsonl precedent: async appendFile, errors swallowed — a
 * counter failure must never break the session's main path (plan §失败语义).
 * An absent path (session without a store directory) means nowhere to
 * persist: skip silently.
 *
 * POO-590 review P2-5: a swallowed failure is no longer fully silent — the
 * caller may pass a LOCAL `onWarn` channel (the agent's onDebug → the
 * session's sessionLog, the same channel family as the delegate-log append
 * warning in SessionManager). It is invoked at most once per DISTINCT reason
 * (in-memory Set on the sink instance) so a persistently broken target
 * cannot spam the log; the state is per sink = per session. HARD BOUNDARY
 * (plan §硬边界): this channel must never be wired to diag-log or any
 * outbound pathway.
 */
export function createJsonlFileToolUsageSink(
  resolvePath: () => string | undefined,
  onWarn?: (reason: string) => void,
): ToolUsageSink {
  const warnedReasons = new Set<string>();
  return {
    record(event: ToolUsageEvent): void {
      const path = resolvePath();
      if (!path) return;
      void appendFile(path, `${JSON.stringify(event)}\n`, 'utf8').catch((error) => {
        // Swallow: local counters are best-effort by contract. Warn locally,
        // once per distinct reason (deduped on this sink instance).
        const reason = error instanceof Error ? error.message : String(error);
        if (!warnedReasons.has(reason)) {
          warnedReasons.add(reason);
          onWarn?.(reason);
        }
      });
    },
  };
}
