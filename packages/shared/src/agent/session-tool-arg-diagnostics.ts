/**
 * POO-361 (rule 05): bridge from the session-tools-core
 * "session tool arguments rejected" callback to the diagnostic log.
 *
 * The handler layer (arg-parse) reports every rejection through
 * `SessionToolContext.onArgsRejected`; both backends (Pi host-side execution,
 * Claude in-process MCP server) wire that callback to {@link reportSessionToolArgsRejected}
 * so the always-on diag log — and through it the feedback package's diag-tail
 * and the polo-admin client-error mirror — sees the rejection.
 *
 * Boundary: the event carries NAMES and categories only (tool name, failure
 * kind, unknown key names, validation paths, model name). It never carries a
 * parameter value; the diag log's field whitelist and value scrubbing are the
 * second line of defense behind that. Best-effort: `writeDiagEvent` already
 * no-ops while the log is disabled and drops its own failures, and this
 * helper must never throw into the tool-call path.
 */

import { writeDiagEvent } from '../diagnostics/diag-log.ts';
import type { SessionToolArgsRejectedInfo } from '@polo-ai/session-tools-core';

/**
 * `issues` entries carried per record. The readable error the model receives
 * lists every issue (rule 04); the record only needs enough to identify the
 * failure family, and the diag log truncates arrays at 20 anyway — a hard
 * cap here keeps the closure representative small under a pathological
 * schema with dozens of issues.
 */
const MAX_REPORTED_ISSUES = 5;

/**
 * Record one session-tool argument rejection. `model` is the session's
 * runtime model when the host knows it; hosts without a model accessor omit
 * it and the event carries no model field.
 */
export function reportSessionToolArgsRejected(
  info: SessionToolArgsRejectedInfo,
  opts?: { model?: string },
): void {
  const model = typeof opts?.model === 'string' ? opts.model.trim() : '';
  writeDiagEvent({
    event: 'session_tool_args_rejected',
    toolName: info.toolName,
    kind: info.kind,
    unknownKeys: info.unknownKeys,
    issues: info.issues.slice(0, MAX_REPORTED_ISSUES),
    ...(model ? { model } : {}),
  });
}
