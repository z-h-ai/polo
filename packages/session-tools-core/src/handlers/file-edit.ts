/**
 * POO-450 (U6): `edit_file_at` / `open_file_in_sidebar` handlers.
 *
 * The handler is DELIBERATELY thin (the project-context handler discipline):
 * it parses arguments, resolves the host-injected facade ONCE per call via
 * `ctx.getFileEditAt()`, and formats the model-facing summary. Every
 * judgment lives server-side behind the facade — the per-turn named-file
 * grant (realpath equality), the write-scope grant gate (ask-mode external
 * locations), the applyEdits dispatch through the ONE write pipeline, the
 * deferred (courtesy) queue and the two transient session events.
 *
 * Null/absent facade = the turn is not a file-edit turn — fail closed with
 * an explicit `blocked` status, never a fabricated success.
 *
 * Model-side result summaries stay ≤40 lines (plan decision): per-point
 * lines are capped and everything beyond collapses into a counted tail.
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
import { parseSessionToolArgs, type SessionToolArgsSchema } from '../arg-parse.ts';
import {
  EditFileAtArgsSchema,
  OpenFileInSidebarArgsSchema,
  type EditFileAtArgs,
  type FileEditAtOutcome,
  type OpenFileInSidebarArgs,
} from '../file-edit-types.ts';

/** Hard cap on the model-facing summary (plan: ≤40 lines). */
const SUMMARY_MAX_LINES = 40;
/** Per-point lines before the counted collapse. */
const SUMMARY_POINT_LINE_CAP = 12;

/**
 * POO-361: shared parse + failure path (same discipline as
 * handlers/project-context.ts — a readable [ERROR] the model can correct
 * from, never a bare `invalid arguments`).
 */
function parseToolArgs<T>(ctx: SessionToolContext, toolName: string, schema: SessionToolArgsSchema<T>, args: unknown): { ok: true; data: T } | { ok: false; response: ToolResult } {
  const parsed = parseSessionToolArgs<T>(schema, args);
  if (parsed.ok) return parsed;
  try {
    ctx.onArgsRejected?.({
      toolName,
      kind: parsed.kind,
      unknownKeys: parsed.unknownKeys,
      issues: parsed.issues,
      strippedMetadataKeys: parsed.strippedMetadataKeys,
    });
  } catch {
    // Observability must never break the tool result.
  }
  return { ok: false, response: errorResponse(`Invalid ${toolName} arguments: ${parsed.message}`) };
}

function statusLabel(status: FileEditAtOutcome['status']): string {
  switch (status) {
    case 'applied': return 'applied';
    case 'partial': return 'partial';
    case 'nothing-to-do': return 'nothing-to-do';
    case 'deferred': return 'deferred';
    case 'blocked': return 'blocked';
    case 'failed': return 'failed';
  }
}

function notDoneLabel(reason: string): string {
  switch (reason) {
    case 'anchor_not_found': return 'anchor not found';
    case 'anchor_ambiguous': return 'anchor matched more than one place';
    case 'unsupported': return 'unsupported for this format';
    case 'formula_cell': return 'formula cell (read-only by design)';
    case 'too_many_matches': return 'too many matches';
    default: return reason;
  }
}

/**
 * Build the ≤40-line model summary. First line = status + counts; then the
 * notDone reasons (the model must know what did NOT happen), then a capped
 * peek at the applied changes; a counted tail line covers the overflow.
 */
export function formatEditFileAtSummary(outcome: FileEditAtOutcome, note?: string): string {
  if (outcome.status === 'blocked') {
    const reasonText = outcome.reason === 'not_the_named_file'
      ? 'the file is not this turn\'s named file — only the file the user pointed at may be edited, and by its exact path'
      : outcome.reason === 'grant-required'
        ? 'the file is outside the session territory and this mode needs the user\'s location approval first — tell the user and wait for the approval, do not retry'
        : 'file editing is not allowed for this turn (policy)';
    return [
      `status: blocked (${outcome.reason})`,
      ...(outcome.detail ? [`detail: ${outcome.detail}`] : []),
      `what this means: ${reasonText}.`,
    ].join('\n');
  }
  if (outcome.status === 'deferred') {
    const heldByLine = outcome.heldBy ? ` (held by ${outcome.heldBy})` : '';
    return [
      `status: deferred${heldByLine}`,
      'what this means: someone else is editing the file right now. The edit is queued and will be applied automatically when they finish (retried every 60 seconds, for at most 2 hours).',
      'Do NOT retry the call and do not edit the file another way — tell the user the edit will land on its own.',
    ].join('\n');
  }
  if (outcome.status === 'failed') {
    return [
      `status: failed (${outcome.reason})`,
      ...(outcome.detail ? [`detail: ${outcome.detail}`] : []),
      'Report the failure honestly to the user; calls are NEVER retried automatically.',
    ].join('\n');
  }

  const lines: string[] = [];
  const done = outcome.changes.length;
  const notDone = outcome.notDone.length;
  const head = outcome.status === 'nothing-to-do'
    ? `status: nothing-to-do — no anchor matched, the file is unchanged`
    : `status: ${statusLabel(outcome.status)} — ${done} ${done === 1 ? 'change' : 'changes'} applied${notDone > 0 ? `, ${notDone} not done` : ''}`;
  lines.push(head);
  if (outcome.forkedPath) {
    lines.push(`forked: the original file is untouched; the changes were written to ${outcome.forkedPath} (opened in the sidebar)`);
  }

  if (notDone > 0) {
    lines.push('not done:');
    const shown = outcome.notDone.slice(0, SUMMARY_POINT_LINE_CAP);
    for (const entry of shown) {
      lines.push(`- ${entry.point ? `"${truncate(entry.point, 80)}": ` : ''}${notDoneLabel(entry.reason)}${entry.detail ? ` — ${truncate(entry.detail, 120)}` : ''}`);
    }
    if (outcome.notDone.length > shown.length) {
      lines.push(`- … ${outcome.notDone.length - shown.length} more not-done entries omitted`);
    }
  }

  if (outcome.changes.length > 0) {
    lines.push('changes:');
    const shown = outcome.changes.slice(0, SUMMARY_POINT_LINE_CAP);
    for (const change of shown) {
      const where = locateLabel(change.locate);
      lines.push(`- ${where ? `${where}: ` : ''}"${truncate(change.before, 40)}" → "${truncate(change.after, 40)}"`);
    }
    if (outcome.changes.length > shown.length) {
      lines.push(`- … ${outcome.changes.length - shown.length} more changes applied (full record kept for the user's undo list)`);
    }
  }
  if (note) {
    lines.push(`note (shown to the user verbatim): ${truncate(note, 200)}`);
  }
  if (outcome.status === 'applied' || outcome.status === 'partial') {
    lines.push('The file view in the sidebar updates on its own; do not re-read the file to check.');
  }
  return lines.slice(0, SUMMARY_MAX_LINES).join('\n');
}

function locateLabel(locate: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof locate.slideIndex === 'number') parts.push(`slide ${locate.slideIndex + 1}`);
  if (typeof locate.sheetName === 'string') parts.push(`sheet ${locate.sheetName}`);
  if (typeof locate.cell === 'string') parts.push(`cell ${locate.cell}`);
  if (typeof locate.paragraph === 'number') parts.push(`paragraph ${locate.paragraph}`);
  if (typeof locate.line === 'number') parts.push(`line ${locate.line}`);
  if (typeof locate.shapeName === 'string') parts.push(locate.shapeName);
  return parts.join(' · ');
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * edit_file_at — validate, forward to the facade, summarize. The tool's own
 * `safeMode` is 'allow' (registration-level); the AUTHORIZATION is the
 * facade's named-file grant + write-scope gate, judged server-side per call.
 */
export async function handleEditFileAt(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const parsed = parseToolArgs<EditFileAtArgs>(ctx, 'edit_file_at', EditFileAtArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  const facade = ctx.getFileEditAt?.();
  if (!facade) {
    // Fail closed: this turn was never armed as a file-edit turn (safe mode,
    // no named file, or the session layer never mounted the facade).
    return errorResponse([
      'status: blocked (policy_forbidden)',
      'what this means: file editing is not enabled for this turn. Only turns where the user pointed at a file in the sidebar can edit files, and only that exact file.',
    ].join('\n'));
  }

  let outcome: FileEditAtOutcome;
  try {
    outcome = await facade.applyEdits({
      file: parsed.data.file,
      edits: parsed.data.edits,
      scope: parsed.data.scope,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      ...(parsed.data.needsReply !== undefined ? { needsReply: parsed.data.needsReply } : {}),
      ...(parsed.data.forkOnWrite !== undefined ? { forkOnWrite: parsed.data.forkOnWrite } : {}),
      toolUseId: mintCorrelationId(),
    });
  } catch (error) {
    // The facade contract is "no throw" — an unexpected rejection still fails
    // closed with an honest report instead of a fabricated success.
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`edit_file_at failed: ${message}`);
  }
  return successResponse(formatEditFileAtSummary(outcome, parsed.data.note));
}

/**
 * open_file_in_sidebar — ask the desktop to open a file in the sidebar.
 * Read-only, no write of any kind; the facade forwards the transient
 * `open_file_in_sidebar` session event.
 */
export async function handleOpenFileInSidebar(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const parsed = parseToolArgs<OpenFileInSidebarArgs>(ctx, 'open_file_in_sidebar', OpenFileInSidebarArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  const facade = ctx.getFileEditAt?.();
  if (!facade) {
    return errorResponse('open_file_in_sidebar is not available in this session (the session layer did not mount the file-editor bridge).');
  }
  try {
    const result = await facade.openInSidebar({
      path: parsed.data.path,
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
      toolUseId: mintCorrelationId(),
    });
    if (!result.ok) {
      return errorResponse(`open_file_in_sidebar failed: ${result.error}`);
    }
    return successResponse(`Opened ${parsed.data.path}${parsed.data.title ? ` as "${parsed.data.title}"` : ''} in the sidebar.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`open_file_in_sidebar failed: ${message}`);
  }
}

let correlationSeq = 0;

/**
 * Correlation id for the result event / change-set record. The session-tool
 * execution path cannot see the backend's native tool_use id (the same
 * POO-332 D7 #5 gap the chat-transfer facade ships with), so the facade-side
 * correlation rides a minted id; the renderer keys dispatch by the event's
 * realpath (session-events.ts), which is authoritative.
 */
function mintCorrelationId(): string {
  correlationSeq = (correlationSeq + 1) % 10_000
  const random = Math.random().toString(36).slice(2, 8)
  return `fe-${Date.now().toString(36)}-${correlationSeq.toString(36)}-${random}`
}
