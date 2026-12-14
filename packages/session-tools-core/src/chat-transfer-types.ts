/**
 * POO-331 S3 — chat transfer result markers and the app-decision payload.
 *
 * One dependency-free module (this package must NEVER import @polo-ai/shared —
 * same discipline as question-types.ts / goal-types.ts / project-context-types.ts)
 * carrying everything the chat-side file/skill hand-off tools need:
 *
 * - `CHAT_TRANSFER_RESULT_V1`: the machine-readable marker line appended to the
 *   tool results of `install_project_skill` (and, in a later batch,
 *   `upload_project_files`) whenever the result is a STATE SNAPSHOT the app
 *   itself owns — awaiting the user, executing, or a terminal outcome reached
 *   through the app-question path. Direct tool executions (the model saw the
 *   result in-turn) carry NO marker line at all.
 * - `AppDecisionRequest`: the DATA-ONLY decision payload the tool layer hands
 *   to the host callback (`SessionToolCallbacks.onAppDecisionRequested`). The
 *   host (SessionManager) builds the persisted `QuestionRequest` around it —
 *   identity (requestId/sessionId/createdAt) is NEVER supplied by the tool
 *   layer, and a model-side `request_user_input` can never carry these fields.
 *
 * The renderer's parser (packages/ui, S5) reads the same marker constant by
 * duplicating the string — this package stays dependency-free in both
 * directions (same precedent as PC_REFS_V1).
 */

import { z } from 'zod';

// ============================================================
// Marker
// ============================================================

/** The result marker: `CHAT_TRANSFER_RESULT_V1 <JSON>` — last line of the tool result. */
export const CHAT_TRANSFER_RESULT_V1 = 'CHAT_TRANSFER_RESULT_V1';

/** The renderer parser only trusts the marker inside this tail window (D7 #2). */
export const CHAT_TRANSFER_MARKER_TAIL_WINDOW_CHARS = 10_000;

/** Hard producer budget for the marker LINE itself — items drop until it fits (D7 #2, P16). */
export const CHAT_TRANSFER_MARKER_LINE_MAX_CHARS = 8_000;

/** Whole tool result budget (D7 #2; the loop's probe cap). */
export const CHAT_TRANSFER_TOOL_RESULT_MAX_CHARS = 16_000;

// ============================================================
// Payload schema
// ============================================================

export const CHAT_TRANSFER_STATUSES = [
  'awaiting_user',
  'executing',
  'done',
  'partial',
  'failed',
  'cancelled',
  'expired',
  'interrupted',
] as const;

export type ChatTransferStatus = (typeof CHAT_TRANSFER_STATUSES)[number];

/** States after which nothing will ever change again. */
export const CHAT_TRANSFER_TERMINAL_STATUSES: ReadonlySet<ChatTransferStatus> = new Set([
  'done',
  'partial',
  'failed',
  'cancelled',
  'expired',
  'interrupted',
]);

export type ChatTransferKind = 'install' | 'upload';

/**
 * Fixed failure-reason vocabulary (接口草案: "失败原因用固定词表，界面按词表取
 * 文案"). The main process maps every execution failure onto exactly one of
 * these; raw server error innards never ride the marker (D8).
 */
export const CHAT_TRANSFER_FAILURE_REASONS = [
  'source_unreadable',
  'invalid_package',
  'payload_too_large',
  'not_authorized',
  // POO-358 (POL-379): the project's file edit policy refused the write
  // (仅管理员可编辑 + a plain member). Vocabulary is append-only.
  'no_write_permission',
  'manifest_changed',
  'slug_conflict',
  'service_unavailable',
  'executor_unavailable',
  'unknown',
] as const;

export type ChatTransferFailureReason = (typeof CHAT_TRANSFER_FAILURE_REASONS)[number];

/**
 * Map a thrown execution failure onto the fixed reason vocabulary. Coded
 * pskill errors map by their stable code; everything else fails closed to
 * `service_unavailable` — a raw server message never rides the marker (D8).
 */
export function deriveChatTransferFailureReason(error: unknown): ChatTransferFailureReason {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') {
    if (code === 'pskill_import_read_failed') return 'source_unreadable'
    if (code === 'pskill_invalid_package' || code === 'pskill_validation_error') return 'invalid_package'
    if (code === 'pskill_payload_too_large') return 'payload_too_large'
    if (code === 'pskill_decision_changed') return 'manifest_changed'
    if (code === 'pskill_draft_changed') return 'manifest_changed'
    if (code === 'pskill_not_found') return 'invalid_package'
    if (code === 'not_authorized' || code.includes('auth') || code.includes('sign')) return 'not_authorized'
    return 'service_unavailable'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/authoriz|sign[- ]?in|permission/i.test(message)) return 'not_authorized'
  return 'service_unavailable'
}

/** One same-name binding captured at the same-name check (D5/P3): the id +
 * revision the「替换为新版本」resolution targets — frozen at check time.
 * Declared BEFORE the payload schema (which references it). */
export const AppDecisionFileConflictSchema = z.object({
  name: z.string().min(1).max(256),
  assetId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
}).strict();

export type AppDecisionFileConflict = z.output<typeof AppDecisionFileConflictSchema>;

/** One manifest row inside the payload (`n`名称 `s`字节 `t`状态 `r`原因 `a`资产 id 与版本 `p`处理状态). */
export const ChatTransferResultRowSchema = z.object({
  n: z.string().min(1),
  s: z.number().int().nonnegative().optional(),
  t: z.string().min(1),
  r: z.string().max(64).optional(),
  a: z.string().max(256).optional(),
  /** POO-332: the published asset version — the row's jump target needs id + version. */
  av: z.number().int().min(1).optional(),
  p: z.string().max(64).optional(),
}).strict();

export type ChatTransferResultRow = z.output<typeof ChatTransferResultRowSchema>;

export const ChatTransferResultPayloadSchema = z.object({
  v: z.literal(1),
  transferId: z.string().min(1).max(128),
  kind: z.enum(['install', 'upload']),
  status: z.enum(CHAT_TRANSFER_STATUSES),
  /** The user's choice (an allowed option id) — absent until they answer. */
  choice: z.string().min(1).max(64).optional(),
  /** Install outcomes: the installed skill's display name and file count. */
  installed: z.object({
    name: z.string().min(1).max(256),
    fileCount: z.number().int().nonnegative(),
  }).strict().optional(),
  /** Awaiting/decision context for a same-name skill conflict. */
  conflict: z.object({
    existingName: z.string().min(1).max(256),
    existingVersion: z.number().int().min(1),
    canDirectEdit: z.boolean(),
    suggestedSlug: z.string().min(1).max(128).optional(),
  }).strict().optional(),
  /** Upload summary counts (skill installs leave them absent; S5/S3 keep the shape shared). */
  total: z.number().int().nonnegative().optional(),
  done: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  /** Failure reason from the FIXED vocabulary above — never a raw message. */
  reason: z.enum(CHAT_TRANSFER_FAILURE_REASONS).optional(),
  retryable: z.boolean().optional(),
  rows: z.array(ChatTransferResultRowSchema).max(200).optional(),
  /** POO-332 T3: the pending upload decision's kind and allowed options —
   * the structured awaiting shape this batch returns in place of a landed
   * question (the app-question wiring lands with the next batch). */
  decisionKind: z.enum(['upload_confirm', 'file_conflict']).optional(),
  allowedOptionIds: z.array(z.string().min(1).max(64)).max(8).optional(),
  /** The same-name bindings frozen at the same-name check (D5). */
  fileConflicts: z.array(AppDecisionFileConflictSchema).max(50).optional(),
  /** True when rows were dropped to fit the budget — the count is honest. */
  truncated: z.boolean().optional(),
}).strict();

export type ChatTransferResultPayload = z.output<typeof ChatTransferResultPayloadSchema>;

// ============================================================
// POO-332 T3 — upload row vocabulary (registry / progress events)
// ============================================================

/** Per-item states of an upload job (the registry's item state machine). */
export const CHAT_TRANSFER_UPLOAD_ROW_STATUSES = [
  'pending',
  'uploading',
  'done',
  'failed',
  'skipped',
  'cancelled',
] as const;

export type ChatTransferUploadRowStatus = (typeof CHAT_TRANSFER_UPLOAD_ROW_STATUSES)[number];

/** One non-terminal row of a `chat_transfer_progress` event (name/size/state/reason). */
export const ChatTransferProgressRowSchema = z.object({
  n: z.string().min(1),
  s: z.number().int().nonnegative().optional(),
  t: z.string().min(1),
  r: z.string().max(64).optional(),
  /** POO-332 T5: bytes already sent for an `uploading` row — the expanded
   * list's per-row percentage (absent = not yet streaming / unknown). */
  b: z.number().int().nonnegative().optional(),
}).strict();

export type ChatTransferProgressRow = z.output<typeof ChatTransferProgressRowSchema>;

/**
 * The `chat_transfer_progress` session event payload (D5/接口草案): session id,
 * job id, toolUseId, status, summary counts, at most 200 non-terminal rows,
 * terminal flag. Transient — never persisted (same discipline as
 * attachment_store_progress).
 */
export const ChatTransferProgressEventSchema = z.object({
  type: z.literal('chat_transfer_progress'),
  sessionId: z.string().min(1),
  jobId: z.string().min(1),
  /** Present once a decision token was issued for this job (next batch). */
  transferId: z.string().min(1).max(128).optional(),
  toolUseId: z.string().min(1),
  status: z.enum(CHAT_TRANSFER_STATUSES),
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  /** Non-terminal or failed rows, capped at 200. */
  rows: z.array(ChatTransferProgressRowSchema).max(200).optional(),
  isTerminal: z.boolean(),
}).strict();

export type ChatTransferProgressEvent = z.output<typeof ChatTransferProgressEventSchema>;

/**
 * True when an upload row state still moves (drives which rows the progress
 * event carries — at most 200 non-terminal or failed rows ride the wire).
 */
export function isNonTerminalUploadRowStatus(status: ChatTransferUploadRowStatus): boolean {
  return status === 'pending' || status === 'uploading' || status === 'failed';
}

// ============================================================
// Builders / parser
// ============================================================

/**
 * Serialize the trailing marker line. When the line would not fit the
 * producer budget, ROWS are dropped from the tail until it fits — a shorter
 * honest line beats a cut-broken one (same discipline as buildProjectRefsLine).
 */
export function buildChatTransferMarkerLine(payload: ChatTransferResultPayload): string {
  let line = `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify(payload)}`;
  const rows = payload.rows ? [...payload.rows] : [];
  while (line.length >= CHAT_TRANSFER_MARKER_LINE_MAX_CHARS && rows.length > 0) {
    rows.pop();
    line = `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ ...payload, rows })}`;
  }
  if (line.length >= CHAT_TRANSFER_MARKER_LINE_MAX_CHARS) {
    line = `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ ...payload, rows: undefined })}`;
  }
  return line;
}

/** The full tool result for a state snapshot: one model-facing head line + the marker line. */
export function buildChatTransferToolResult(firstLine: string, payload: ChatTransferResultPayload): string {
  return `${firstLine}\n${buildChatTransferMarkerLine(payload)}`;
}

/**
 * Parse the marker out of a tool result. Only the LAST
 * {@link CHAT_TRANSFER_MARKER_TAIL_WINDOW_CHARS} characters are consulted
 * (the tail-window discipline of PC_REFS_V1), and only a line that zod-parses
 * counts — anything else returns null.
 */
export function parseChatTransferResultMarker(toolResult: string | undefined | null): ChatTransferResultPayload | null {
  if (!toolResult) return null;
  const tail = toolResult.length > CHAT_TRANSFER_MARKER_TAIL_WINDOW_CHARS
    ? toolResult.slice(-CHAT_TRANSFER_MARKER_TAIL_WINDOW_CHARS)
    : toolResult;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith(CHAT_TRANSFER_RESULT_V1)) continue;
    const parsed = ChatTransferResultPayloadSchema.safeParse(safeJsonAfter(line, CHAT_TRANSFER_RESULT_V1.length));
    if (parsed.success) return parsed.data;
  }
  return null;
}

function safeJsonAfter(line: string, prefixLength: number): unknown {
  try {
    return JSON.parse(line.slice(prefixLength).trim());
  } catch {
    return undefined;
  }
}

/** True for the two chat-side transfer tool names, including `mcp__session__` prefixed variants. */
export function isChatTransferToolName(toolName: string | undefined | null): boolean {
  if (!toolName) return false;
  return toolName.includes('install_project_skill') || toolName.includes('upload_project_files');
}

// ============================================================
// App decision payload (D13 #3 / #7 — kind + data, copy lives in the renderer)
// ============================================================

/**
 * POO-332 T3: the two upload kinds join the skill kinds. The tool layer issues
 * them DATA-ONLY; the app-question wiring (D13 landing) rides the same chain
 * the skill kinds already use. This batch returns the structured pending
 * result without landing a question — the shape is ready for it.
 */
export type AppDecisionKind = 'skill_install_confirm' | 'skill_conflict' | 'upload_confirm' | 'file_conflict';

/** The allowed option ids per kind (D13 #7). */
export const APP_DECISION_SKILL_CONFIRM_OPTIONS = ['install', 'cancel'] as const;
export const APP_DECISION_SKILL_CONFLICT_OPTIONS = ['overwrite', 'rename', 'cancel'] as const;
/** POO-332 (D13 #7): confirm-upload question — upload now, or not yet. */
export const APP_DECISION_UPLOAD_CONFIRM_OPTIONS = ['upload', 'cancel'] as const;
/** Same-name file, exactly ONE conflict (D13 #7). */
export const APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS = ['replace', 'create', 'cancel'] as const;
/** Same-name files, TWO OR MORE conflicts (D13 #7). */
export const APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS = ['replace_all', 'create_all', 'ignore'] as const;

/**
 * Manifest summary — counts and names only, never paths the user did not
 * supply and never content. POO-332: `file_batch` joins `skill_package`
 * (strictly additive; `name` stays required — a batch fills it with its
 * first file name, `sampleNames` carries up to 8 for the question form).
 */
export const AppDecisionManifestSummarySchema = z.object({
  kind: z.enum(['skill_package', 'file_batch']),
  /** Skill packages: the package name. File batches: the first file name. */
  name: z.string().min(1).max(256),
  fileCount: z.number().int().min(1),
  totalBytes: z.number().int().min(0),
  /** File batches: up to 8 sample names for the question form. */
  sampleNames: z.array(z.string().min(1).max(256)).max(8).optional(),
}).strict();

export type AppDecisionManifestSummary = z.output<typeof AppDecisionManifestSummarySchema>;

/** One follow-up input spec. `rename` ≤ 256 chars (contract name cap), `note` ≤ 500 chars. */
export const AppDecisionFollowUpSpecSchema = z.object({
  required: z.boolean(),
  maxChars: z.number().int().min(1).max(4096),
}).strict();

export type AppDecisionFollowUpSpec = z.output<typeof AppDecisionFollowUpSpecSchema>;

/** Per-option follow-up specs. `rename` = new display name; `note` = overwrite change note. */
export const AppDecisionFollowUpSpecsSchema = z.object({
  rename: AppDecisionFollowUpSpecSchema.optional(),
  note: AppDecisionFollowUpSpecSchema.optional(),
}).strict();

export type AppDecisionFollowUpSpecs = z.output<typeof AppDecisionFollowUpSpecsSchema>;

export const APP_DECISION_RENAME_MAX_CHARS = 256;
export const APP_DECISION_NOTE_MAX_CHARS = 500;

/**
 * The appDecision fields of a persisted QuestionRequest (dto.ts). ONLY the
 * main process writes this object: the tool layer hands it to the host
 * callback and the host stamps Polo-side identity around it. A model-side
 * `request_user_input` question NEVER carries it (guarded by tests).
 */
export const AppDecisionRequestSchema = z.object({
  appDecisionVersion: z.literal(1),
  kind: z.enum(['skill_install_confirm', 'skill_conflict', 'upload_confirm', 'file_conflict']),
  /** Opaque decision token id — the model/renderer never sees anything else about the token. */
  transferId: z.string().min(1).max(128),
  projectName: z.string().min(1).max(256),
  manifest: AppDecisionManifestSummarySchema,
  allowedOptionIds: z.array(z.string().min(1).max(64)).min(1).max(8),
  canDirectEdit: z.boolean().optional(),
  existingSkillName: z.string().min(1).max(256).optional(),
  existingSkillVersion: z.number().int().min(1).optional(),
  suggestedSlug: z.string().min(1).max(128).optional(),
  /** POO-332 (file_conflict): the same-name bindings frozen at check time. */
  conflicts: z.array(AppDecisionFileConflictSchema).max(50).optional(),
  followUp: AppDecisionFollowUpSpecsSchema.optional(),
}).strict();

export type AppDecisionRequest = z.output<typeof AppDecisionRequestSchema>;

/** Follow-up text validation for one answer (rename new name / overwrite change note). */
export function validateAppDecisionFollowUpText(
  decision: AppDecisionRequest,
  choice: string,
  text: string | undefined,
): string | null {
  const specs = decision.followUp ?? {};
  if (choice === 'rename') {
    const spec = specs.rename;
    if (!spec) return null;
    const trimmed = text?.trim() ?? '';
    if (spec.required && trimmed.length === 0) return 'rename_text_required';
    if (trimmed.length > spec.maxChars) return `rename_text_too_long:${spec.maxChars}`;
    return null;
  }
  if (choice === 'overwrite') {
    const spec = specs.note;
    const noteRequired = spec?.required ?? (decision.canDirectEdit === false);
    const trimmed = text?.trim() ?? '';
    if (noteRequired && trimmed.length === 0) return 'note_required';
    if (spec && trimmed.length > spec.maxChars) return `note_too_long:${spec.maxChars}`;
    return null;
  }
  return null;
}
