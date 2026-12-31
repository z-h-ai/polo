/**
 * One-click feedback package (POO-222 K3 · POO-226).
 *
 * The wire contract of polo-admin `POST /api/support/reports` (POL-294) and
 * the client-side assembly of the package. Pure functions with no Node
 * built-ins: the main process builds the package for the preview, the
 * renderer shows exactly that object, and the same object is submitted.
 *
 * Redaction is the client's job — the server stores attachments as written
 * (OBS-LOG-03). Every text that leaves this machine goes through
 * `sanitize.ts`; NUL and lone surrogates are dropped because the server
 * refuses them with 400; and the server's ceilings are enforced here so a
 * refusal is explained to the user instead of discovered as a failed request.
 */
import { z } from 'zod';
import { redactDiagText, redactUserText } from '../diagnostics/sanitize.ts';
import { CLIENT_ERRORS_PATH } from '../admin/types.ts';
import type { AdminErrorCode, SupportReportRateLimitWindow } from '../admin/types.ts';
import type { DiagAppInfo } from '../diagnostics/diag-log.ts';
import type { RecentAdminFailure } from '../diagnostics/recent-failures.ts';
import type { CredentialStoreStatus } from '../credentials/backends/types.ts';
import { buildDelegateRecordsAttachment as buildDelegateRecordsNdjson } from '../agent/delegate/log.ts';

export const SUPPORT_REPORT_PATH = '/api/support/reports';

// Ceilings of the polo-admin route (POL-294 `support-reports/service.ts`).
export const SUPPORT_REPORT_MAX_BODY_BYTES = 512 * 1024;
export const SUPPORT_REPORT_ATTACHMENTS_MAX_BYTES = 256 * 1024;
export const SUPPORT_REPORT_MESSAGE_MAX_LENGTH = 4000;
export const SUPPORT_REPORT_MAX_ATTACHMENTS = 4;
export const SUPPORT_REPORT_ATTACHMENT_NAME_MAX_LENGTH = 128;
export const SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH = 64;
export const SUPPORT_REPORT_REQUEST_ID_MAX_LENGTH = 128;

/** Text only — no CSV (spreadsheet formula injection) and no binary. */
export const SUPPORT_REPORT_ATTACHMENT_CONTENT_TYPES = [
  'text/plain',
  'text/markdown',
  'application/json',
  'application/x-ndjson',
] as const;
export type SupportReportAttachmentContentType = (typeof SUPPORT_REPORT_ATTACHMENT_CONTENT_TYPES)[number];

export const SUPPORT_REPORT_CATEGORY_VALUES = ['bug', 'feature', 'other'] as const;
export type SupportReportCategory = (typeof SUPPORT_REPORT_CATEGORY_VALUES)[number];

export interface SupportReportAttachment {
  name: string;
  contentType: SupportReportAttachmentContentType;
  content: string;
}

/** Exactly what goes on the wire. The server schema is strict: no other key. */
export interface SupportReportPayload {
  category: SupportReportCategory;
  message: string;
  attachments: SupportReportAttachment[];
  clientVersion?: string;
  clientPlatform?: string;
  lastFailedRequestId?: string;
}

export interface SupportReportReceipt {
  /** `FB-XXXX-XXXX`; the alphabet omits I/L/O/0/1 so it survives being read aloud. */
  reportNumber: string;
  /** ISO-8601 UTC. */
  receivedAt: string;
}

const REPORT_NUMBER_PATTERN = /^FB-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
export const SUPPORT_REPORT_RECEIPT_SCHEMA = z
  .object({
    reportNumber: z.string().regex(REPORT_NUMBER_PATTERN),
    receivedAt: z.string().min(1),
  })
  .passthrough();

export const SUPPORT_REPORT_ATTACHMENT_SCHEMA = z
  .object({
    name: z.string().trim().min(1).max(SUPPORT_REPORT_ATTACHMENT_NAME_MAX_LENGTH),
    contentType: z.enum(SUPPORT_REPORT_ATTACHMENT_CONTENT_TYPES),
    content: z.string(),
  })
  .strict();

/** Mirrors the server's strict object so a local refusal names the same rule. */
export const SUPPORT_REPORT_PAYLOAD_SCHEMA = z
  .object({
    category: z.enum(SUPPORT_REPORT_CATEGORY_VALUES),
    message: z.string().trim().min(1).max(SUPPORT_REPORT_MESSAGE_MAX_LENGTH),
    attachments: z.array(SUPPORT_REPORT_ATTACHMENT_SCHEMA).max(SUPPORT_REPORT_MAX_ATTACHMENTS),
    clientVersion: z.string().trim().max(SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH).optional(),
    clientPlatform: z.string().trim().max(SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH).optional(),
    lastFailedRequestId: z.string().trim().max(SUPPORT_REPORT_REQUEST_ID_MAX_LENGTH).optional(),
  })
  .strict();

export const SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME = 'diag-tail.ndjson';
export const SUPPORT_REPORT_RECENT_FAILURES_ATTACHMENT_NAME = 'recent-failures.json';

/**
 * The server refuses an empty message, but the client's description is
 * optional (OBS-FB-02): an untouched description travels as this literal,
 * which the dialog says before the user sends.
 */
export const SUPPORT_REPORT_EMPTY_MESSAGE = '(no description)';

/**
 * Per-attachment ceilings that keep the pair under the server's 256 KB total
 * whatever the log or the ring holds: the newest lines win, older ones drop.
 */
export const SUPPORT_REPORT_DIAG_TAIL_MAX_LINES = 400;
export const SUPPORT_REPORT_DIAG_TAIL_MAX_BYTES = 160 * 1024;
export const SUPPORT_REPORT_RECENT_FAILURES_MAX_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

const NUL_PATTERN = /\u0000/g;
const LONE_HIGH_SURROGATE_PATTERN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g;
const LONE_LOW_SURROGATE_PATTERN = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The server rejects NUL and lone UTF-16 surrogates (Postgres text/jsonb
 * cannot store them). NUL goes; a lone surrogate becomes U+FFFD so the
 * surrounding text stays readable.
 */
export function normalizeSupportReportText(value: string): string {
  return value
    .replace(NUL_PATTERN, '')
    .replace(LONE_HIGH_SURROGATE_PATTERN, '\uFFFD')
    .replace(LONE_LOW_SURROGATE_PATTERN, '\uFFFD');
}

/**
 * Cut at `max` UTF-16 code units without splitting a surrogate pair: the
 * other half would be a lone surrogate, which the server rejects. Used after
 * redaction, because a replacement is longer than what it replaces
 * (`13812345678` → `[REDACTED_PHONE]`) and can push a text that fitted over
 * the ceiling.
 */
function truncateCodePoints(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? cut.slice(0, -1) : cut;
}

function clampField(value: string | undefined, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeSupportReportText(truncateCodePoints(redactUserText(value).trim(), max));
  return normalized.length > 0 ? normalized : undefined;
}

export type SupportReportParseFailure =
  | 'invalid_shape'
  | 'message_empty'
  | 'attachments_too_large'
  | 'body_too_large';

export type SupportReportParseResult =
  | { ok: true; payload: SupportReportPayload; issues: never[] }
  | { ok: false; issues: string[]; failure: SupportReportParseFailure };

function attachmentsBytes(attachments: readonly SupportReportAttachment[]): number {
  return attachments.reduce((sum, attachment) => sum + utf8ByteLength(attachment.content), 0);
}

/**
 * Validate and normalize what the renderer hands back. This is the trust
 * boundary for the submission: the object is checked against the server's
 * shape, every text is redacted again (idempotent — the preview already did
 * it, but the renderer could have changed it) and the size ceilings are
 * applied before anything reaches the network.
 */
export function parseSupportReportPayload(raw: unknown): SupportReportParseResult {
  const parsed = SUPPORT_REPORT_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      failure: 'invalid_shape',
      issues: parsed.error.issues.map(issue => issue.path.join('.') || '(root)'),
    };
  }
  const value = parsed.data;
  // Truncate before the cleanup: redaction can grow the text past the
  // ceiling, and cutting a grown text must not leave half a surrogate pair.
  const message = normalizeSupportReportText(truncateCodePoints(redactUserText(value.message).trim(), SUPPORT_REPORT_MESSAGE_MAX_LENGTH));
  if (message.length === 0) {
    return { ok: false, failure: 'message_empty', issues: ['message'] };
  }
  const attachments: SupportReportAttachment[] = value.attachments.map(attachment => ({
    name: normalizeSupportReportText(attachment.name).trim().slice(0, SUPPORT_REPORT_ATTACHMENT_NAME_MAX_LENGTH),
    contentType: attachment.contentType,
    content: normalizeSupportReportText(redactDiagText(attachment.content)),
  }));
  if (attachments.some(attachment => attachment.name.length === 0)) {
    return { ok: false, failure: 'invalid_shape', issues: ['attachments.name'] };
  }
  if (attachmentsBytes(attachments) > SUPPORT_REPORT_ATTACHMENTS_MAX_BYTES) {
    return { ok: false, failure: 'attachments_too_large', issues: ['attachments'] };
  }
  const clientVersion = clampField(value.clientVersion, SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH);
  const clientPlatform = clampField(value.clientPlatform, SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH);
  const lastFailedRequestId = clampField(value.lastFailedRequestId, SUPPORT_REPORT_REQUEST_ID_MAX_LENGTH);
  const payload: SupportReportPayload = {
    category: value.category,
    message,
    attachments,
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(clientPlatform !== undefined ? { clientPlatform } : {}),
    ...(lastFailedRequestId !== undefined ? { lastFailedRequestId } : {}),
  };
  if (utf8ByteLength(JSON.stringify(payload)) > SUPPORT_REPORT_MAX_BODY_BYTES) {
    return { ok: false, failure: 'body_too_large', issues: ['(root)'] };
  }
  return { ok: true, payload, issues: [] };
}

/**
 * The diagnostic log tail as one NDJSON attachment, oldest line first. The
 * writer already scrubbed every field; redacting again costs nothing and
 * makes this layer safe on its own. Lines that do not fit the byte budget
 * are dropped from the oldest, so the tail around the problem survives.
 * `null` when there is nothing to attach.
 */
export function buildDiagTailAttachment(
  lines: readonly string[],
  options: { maxLines?: number; maxBytes?: number } = {},
): SupportReportAttachment | null {
  const maxLines = options.maxLines ?? SUPPORT_REPORT_DIAG_TAIL_MAX_LINES;
  const maxBytes = options.maxBytes ?? SUPPORT_REPORT_DIAG_TAIL_MAX_BYTES;
  const kept: string[] = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0 && kept.length < maxLines; index -= 1) {
    const line = normalizeSupportReportText(redactDiagText(lines[index] ?? ''));
    const lineBytes = utf8ByteLength(line) + 1;
    if (bytes + lineBytes > maxBytes) break;
    kept.unshift(line);
    bytes += lineBytes;
  }
  if (kept.length === 0) return null;
  return {
    name: SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME,
    contentType: 'application/x-ndjson',
    content: `${kept.join('\n')}\n`,
  };
}

/**
 * The recent-failure ring as one JSON attachment, oldest first. Structured
 * metadata only (method, route template, status, code, request id) — the
 * ring never holds bodies. Oldest entries drop until the budget is met.
 */
export function buildRecentFailuresAttachment(
  failures: readonly RecentAdminFailure[],
  maxBytes = SUPPORT_REPORT_RECENT_FAILURES_MAX_BYTES,
): SupportReportAttachment | null {
  if (failures.length === 0) return null;
  const redacted = failures.map(entry => ({
    at: entry.at,
    method: redactDiagText(entry.method),
    pathTemplate: redactDiagText(entry.pathTemplate),
    errorCode: redactDiagText(entry.errorCode),
    ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
    ...(entry.requestId ? { requestId: redactDiagText(entry.requestId) } : {}),
    ...(entry.traceId ? { traceId: redactDiagText(entry.traceId) } : {}),
    durationMs: entry.durationMs,
  }));
  let entries = redacted;
  let content = normalizeSupportReportText(JSON.stringify(entries, null, 2));
  while (utf8ByteLength(content) > maxBytes && entries.length > 1) {
    entries = entries.slice(1);
    content = normalizeSupportReportText(JSON.stringify(entries, null, 2));
  }
  return {
    name: SUPPORT_REPORT_RECENT_FAILURES_ATTACHMENT_NAME,
    contentType: 'application/json',
    content,
  };
}

// ---------------------------------------------------------------------------
// POO-533 (M8, RC-02): the delegate-records attachment. A SEPARATE file in the
// feedback package (NOT squeezed into the diag tail — that ring is capped at
// 400 lines and a busy run would flush the delegate records out). No new
// attachment type: `application/x-ndjson` is already whitelisted; no new
// attachment slot: it rides `includeDiagTail` and the existing 4-attachment /
// 256 KB ceilings. Task text never travels — neither `taskSummary` nor
// `returnSummary` is included, and every field value is redacted again here.
// ---------------------------------------------------------------------------

export const SUPPORT_REPORT_DELEGATE_RECORDS_ATTACHMENT_NAME = 'delegate-records.ndjson';
/** 工程定：diag-tail 160KB + recent-failures 64KB 已占 224KB / 256KB。 */
export const SUPPORT_REPORT_DELEGATE_RECORDS_MAX_BYTES = 24 * 1024;
/** 工程定：先裁条数再裁字节（同 buildRecentFailuresAttachment）。 */
export const SUPPORT_REPORT_DELEGATE_RECORDS_MAX_ENTRIES = 50;

/**
 * The delegate records as one NDJSON attachment, newest line first. Each line
 * is a redacted `DelegateLogEntry` without the task text. `null` when there
 * is nothing to attach.
 */
export function buildDelegateRecordsAttachment(
  entries: readonly import('../agent/delegate/log').DelegateLogEntry[],
  options: { maxEntries?: number; maxBytes?: number } = {},
): SupportReportAttachment | null {
  if (entries.length === 0) return null;
  const payload = buildDelegateRecordsNdjson({
    entries,
    maxEntries: options.maxEntries ?? SUPPORT_REPORT_DELEGATE_RECORDS_MAX_ENTRIES,
    maxBytes: options.maxBytes ?? SUPPORT_REPORT_DELEGATE_RECORDS_MAX_BYTES,
    redact: redactDiagText,
  });
  if (payload.entries.length === 0) return null;
  const content = normalizeSupportReportText(payload.ndjson);
  return {
    name: SUPPORT_REPORT_DELEGATE_RECORDS_ATTACHMENT_NAME,
    contentType: 'application/x-ndjson',
    content,
  };
}

// ---------------------------------------------------------------------------
// POO-260 U-C4 (D13): the memory-records attachment — the personal-memory
// internal log rides the SAME untickable row family as the delegate records
// (disk-first, redacted, capped). Red line: the feedback view carries ONLY
// ts/kind/outcome/ids — keywords derive from private chat messages and never
// leave the machine (readMemoryLogForFeedback is the only reader).
// ---------------------------------------------------------------------------

export const SUPPORT_REPORT_MEMORY_RECORDS_ATTACHMENT_NAME = 'memory-records.ndjson';
export const SUPPORT_REPORT_MEMORY_RECORDS_MAX_ENTRIES = 50;
export const SUPPORT_REPORT_MEMORY_RECORDS_MAX_BYTES = 8 * 1024;

/** 反馈附件口径的内存记录行（server-core readMemoryLogForFeedback 的输出形状）。 */
export interface MemoryRecordFeedbackLine {
  ts: number
  kind: string
  outcome: string
  ids?: string[]
}

/** NDJSON，最新在前；先裁条数再裁字节（同 buildDelegateRecordsAttachment）。 */
export function buildMemoryRecordsAttachment(
  entries: readonly MemoryRecordFeedbackLine[],
  options: { maxEntries?: number; maxBytes?: number } = {},
): SupportReportAttachment | null {
  if (entries.length === 0) return null;
  const maxEntries = options.maxEntries ?? SUPPORT_REPORT_MEMORY_RECORDS_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? SUPPORT_REPORT_MEMORY_RECORDS_MAX_BYTES;
  const lines: string[] = [];
  let bytes = 0;
  for (const entry of [...entries].reverse()) {
    if (lines.length >= maxEntries) break;
    const line = JSON.stringify({
      ts: entry.ts,
      kind: entry.kind,
      outcome: redactDiagText(String(entry.outcome ?? '')),
      ...(Array.isArray(entry.ids) && entry.ids.length > 0 ? { ids: entry.ids.map(id => redactDiagText(String(id))) } : {}),
    });
    if (bytes + line.length + 1 > maxBytes) break;
    lines.push(line);
    bytes += line.length + 1;
  }
  if (lines.length === 0) return null;
  return {
    name: SUPPORT_REPORT_MEMORY_RECORDS_ATTACHMENT_NAME,
    contentType: 'application/x-ndjson',
    content: normalizeSupportReportText(`${lines.join('\n')}\n`),
  };
}

/**
 * Requests the feedback flow itself makes: submitting a report, the public
 * probe behind the diagnostics page's connectivity row, and — POO-343 review
 * (P1-1) — the client-error mirror's background POSTs. Their failures
 * land in the ring like any other request, but they are not "the request that
 * went wrong for the user" — after a rate-limited report (or a refused mirror
 * batch during an incident) the next preview must not offer that request's
 * id as the last failure.
 */
const FEEDBACK_FLOW_REQUESTS: ReadonlyArray<readonly [method: string, pathTemplate: string]> = [
  ['POST', SUPPORT_REPORT_PATH],
  ['GET', '/api/auth/config'],
  ['POST', CLIENT_ERRORS_PATH],
];

function isFeedbackFlowRequest(entry: RecentAdminFailure): boolean {
  return FEEDBACK_FLOW_REQUESTS.some(
    ([method, pathTemplate]) => entry.method.toUpperCase() === method && entry.pathTemplate === pathTemplate,
  );
}

/**
 * The server's request id of the most recent failed admin request, if any —
 * the feedback flow's own requests do not count.
 */
export function latestFailedRequestId(failures: readonly RecentAdminFailure[]): string | undefined {
  for (let index = failures.length - 1; index >= 0; index -= 1) {
    const entry = failures[index];
    if (!entry || isFeedbackFlowRequest(entry)) continue;
    const requestId = entry.requestId;
    if (typeof requestId === 'string' && requestId.length > 0) return requestId;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Channel DTOs between the renderer and the main process (POO-226). The main
// process owns the token, the log tail and the failure ring; the renderer only
// ever sees what these types carry.
// ---------------------------------------------------------------------------

export interface SupportReportPreviewInput {
  category: SupportReportCategory;
  includeDiagTail: boolean;
  includeRecentFailures: boolean;
}

export interface SupportReportAttachmentSummary {
  /** Position in `draft.attachments`; the renderer sends it back as the key. */
  index: number;
  name: string;
  contentType: SupportReportAttachmentContentType;
  bytes: number;
  /** Lines for the log tail, entries for the failure ring. */
  entries: number;
}

export interface SupportReportPreview {
  /** The package without its description. The renderer adds `message`, drops
   * unchecked attachments, and hands the result to `supportSubmitReport`,
   * which validates it again before anything leaves the machine. */
  draft: Omit<SupportReportPayload, 'message'>;
  items: SupportReportAttachmentSummary[];
  /** A stored, unexpired token travels with the package and links it to the
   * account; otherwise the report is anonymous (and still gets a number). */
  authenticated: boolean;
  /** Where the package goes. `null`: nothing is configured, submission is
   * refused locally and the draft is kept. */
  adminUrl: string | null;
}

/** One probe of the public auth config, timed by the main process. */
export type SupportConnectivityResult =
  | { status: 'reachable'; latencyMs: number }
  | { status: 'unreachable'; latencyMs: number; errorCode: string; httpStatus?: number }
  | { status: 'not_configured' };

export interface SupportDiagnosticsInfo {
  app: DiagAppInfo;
  adminUrl: string | null;
  diagLog: { enabled: boolean; path: string | null };
  credentialStore: CredentialStoreStatus;
  connectivity: SupportConnectivityResult;
}

/** Failures that never reached the server. Never on the wire. */
export const LOCAL_SUPPORT_REPORT_ERROR_CODES = {
  /** No admin URL is configured, so there is nowhere to send the package. */
  notConfigured: 'support_report_not_configured',
  /** Anything but an `AdminError` escaped the client. */
  localFailure: 'support_report_local_failure',
  /** The main process refused the package before any request (POO-226). */
  invalidPayload: 'support_report_invalid_payload',
} as const;

export type SupportReportFailureCode =
  | AdminErrorCode
  | (typeof LOCAL_SUPPORT_REPORT_ERROR_CODES)[keyof typeof LOCAL_SUPPORT_REPORT_ERROR_CODES];

/** What the user can act on. `errorCode` keeps the exact code for the log. */
export type SupportReportFailureReason =
  | 'not_configured'
  | 'invalid'
  | 'rate_limited'
  | 'too_large'
  | 'unreachable'
  | 'rejected';

export type SupportReportOutcome =
  | { ok: true; reportNumber: string; receivedAt: string; anonymous: boolean }
  | {
      ok: false;
      reason: SupportReportFailureReason;
      errorCode: SupportReportFailureCode;
      anonymous: boolean;
      status?: number;
      retryAfterSeconds?: number;
      /** POO-226: which quota a `rate_limited` outcome hit; the copy for the
       * daily quotas says "tomorrow" instead of a count of seconds. */
      rateLimitWindow?: SupportReportRateLimitWindow;
      requestId?: string;
      /** Local refusal only (`reason: 'invalid'`): the schema paths that failed. */
      issues?: string[];
    };

/**
 * The outcome of a package the main process refused before any request — the
 * renderer's object failed the server's shape or size rules (which the preview
 * should already have prevented), so nothing was sent and the draft stays.
 */
export function invalidSupportReportOutcome(
  anonymous: boolean,
  issues: readonly string[],
): SupportReportOutcome {
  return {
    ok: false,
    reason: 'invalid',
    errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.invalidPayload,
    anonymous,
    issues: [...issues],
  };
}

