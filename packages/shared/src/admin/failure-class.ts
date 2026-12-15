/**
 * POO-383 U5 — the ONE project-failure classifier shared by server-core
 * (producing the stable online codes) and the renderer (selecting the copy
 * keys) for the project-context (`pc_*`) and project-members (`pm_*`/`prj_*`)
 * surfaces.
 *
 * The model (2026-12-15 定案 Q3+Q11): user-visible failures collapse into a
 * fixed class vocabulary; the FIRST matching rule wins. The matched `code`
 * rides the verdict for DIAGNOSTICS ONLY — it never reaches user-facing copy.
 * Pure function, no node dependencies: safe on both the main process and the
 * renderer (the `authorization-failure` precedent).
 *
 * Code spellings on the table:
 * - contract codes the surfaces own (`pc_*`, `pm_*`, `prj_*`, the new local
 *   codes `pc_network_unreachable` / `pc_file_unreadable` /
 *   `pc_upload_cancelled` / `pm_network_unreachable`);
 * - the AdminClient legacy spellings that survive onto `AdminError.errorCode`
 *   (uppercase) and their lowercase wire aliases;
 * - transport-level codes (`CLIENT_DISCONNECTED` / `CLIENT_REQUEST_TIMEOUT`,
 *   recovered from codeless messages by the renderer bridge);
 * - HTTP `status` when the failure carries one (401 / 403 / 413 / 5xx).
 */

export type ProjectFailureDomain = 'pc' | 'pm'

/**
 * The 14-class vocabulary (POO-383 card §U5). First hit wins; `unknown` is
 * the deliberate fallback — a failure with no match renders the neutral
 * 「操作失败，请重试」 face instead of a guessed sentence.
 */
export type ProjectFailureClass =
  | 'signinRequired'
  | 'forbidden'
  | 'contextNotReady'
  | 'offline'
  | 'serviceUnavailable'
  | 'fileTooLarge'
  | 'fileUnreadable'
  | 'uploadCancelled'
  | 'formatUnsupported'
  | 'fileNotReady'
  | 'fileIndexFailed'
  | 'fileNotFound'
  | 'localSaveFailed'
  | 'unknown'

export interface ProjectFailureVerdict {
  /** The user-facing class — copy selection reads THIS, never the code. */
  class: ProjectFailureClass
  /** The matched code — diagnostics only, NEVER user-facing copy. */
  code: string | null
}

/** The single code a rule matches on. `status` carries the HTTP status. */
interface FailureShape {
  code: string | null
  status: number | null
}

/** Reads the code off an error-like value: a live `code` property first, then
 * the AdminError `errorCode` spelling (server-core path). */
function codeOf(error: unknown): string | null {
  const direct = (error as { code?: unknown } | null)?.code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const errorCode = (error as { errorCode?: unknown } | null)?.errorCode
  if (typeof errorCode === 'string' && errorCode.length > 0) return errorCode
  return null
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && Number.isFinite(status) ? status : null
}

function shapeOf(error: unknown, hint?: string | null): FailureShape {
  return { code: hint ?? codeOf(error), status: statusOf(error) }
}

function inSet(set: ReadonlySet<string>, shape: FailureShape): boolean {
  return shape.code !== null && set.has(shape.code)
}

/* ───────────────────────────────────────────────────────────────────────────
 * The rule tables. Order matters: the classifier walks them top-down and the
 * FIRST match wins (signin before forbidden before transient before file
 * problems before unknown).
 * ─────────────────────────────────────────────────────────────────────────── */

/** Rule 1 — the admin session is gone: a first-class state (Q11), never
 * misreported as a service outage. Domain-scoped spellings plus the legacy
 * AdminClient codes in both cases, plus a definitive HTTP 401. */
const SIGNIN_CODES_DOMAIN_PC = new Set([
  'pc_signin_required',
  'prj_signin_required',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'TOKEN_REVOKED',
  'INVALID_TOKEN',
  'ACCOUNT_DISABLED',
  // The lowercase wire aliases the admin contract spells.
  'unauthorized',
  'token_expired',
  'token_revoked',
  'invalid_token',
  'account_disabled',
  'signin_required',
])
const SIGNIN_CODES_DOMAIN_PM = new Set([
  'pm_signin_required',
  'prj_signin_required',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'TOKEN_REVOKED',
  'INVALID_TOKEN',
  'ACCOUNT_DISABLED',
  'unauthorized',
  'token_expired',
  'token_revoked',
  'invalid_token',
  'account_disabled',
  'signin_required',
])

/** Rule 2 — real lost access (失权即清数据). The renderer keeps the
 * established business-rule copy for this class; the classifier only decides
 * WHICH family the failure belongs to. */
const FORBIDDEN_CODES = new Set([
  'pc_forbidden',
  'prj_forbidden',
  'FORBIDDEN',
  'MEMBERSHIP_REMOVED',
  'MEMBERSHIP_SUSPENDED',
  'forbidden',
  'membership_removed',
  'membership_suspended',
])

/** Rule 3 — no usable project context: the workspace gate refused before any
 * admin call (no committed fence / trusted scope / enterprise project). */
const CONTEXT_NOT_READY_CODES = new Set([
  'PRODUCT_SPACE_CONTEXT_REQUIRED',
  'workspace_context_mismatch',
])

/** Rule 4 — the network did not answer: genuine transport loss only. A 5xx
 * belongs to `serviceUnavailable` (rule 5), NOT here (PFR-49). */
const OFFLINE_CODES = new Set([
  'pc_network_unreachable',
  'pm_network_unreachable',
  'NETWORK_ERROR',
  'TIMEOUT',
  'CLIENT_DISCONNECTED',
  'CLIENT_REQUEST_TIMEOUT',
  'REQUEST_TIMEOUT',
  'network_error',
  'timeout',
])

/** Rule 5 — the network answered with a server-side failure. */
const SERVICE_UNAVAILABLE_CODES = new Set([
  'pc_service_unavailable',
  'pm_service_unavailable',
  'prj_service_unavailable',
  'SERVER_ERROR',
  'server_error',
  'service_unavailable',
])

/** Rule 6 — size refusals: the wire contract code and the pre-contract
 * payload spelling (both mean the same thing to a user). */
const FILE_TOO_LARGE_CODES = new Set([
  'pc_upload_too_large',
  'pc_payload_too_large',
])

/** Rule 7 — the local file could not be read/streamed (`pcUploadFile`'s
 * local-put boundary, POO-383's split from validation-grade failures). */
const FILE_UNREADABLE_CODES = new Set([
  'pc_file_unreadable',
])

/** Rule 8 — the caller aborted the upload. */
const UPLOAD_CANCELLED_CODES = new Set([
  'pc_upload_cancelled',
])

/** Rule 9 — the format is not supported by the parse engine. (Forward
 * compatible: today's unsupported verdicts ride the per-asset processing
 * states, not an RPC code.) */
const FORMAT_UNSUPPORTED_CODES = new Set([
  'pc_format_unsupported',
  'pc_unsupported_format',
])

/** Rule 10 — the file exists but is not usable YET (still parsing, library
 * still preparing). */
const FILE_NOT_READY_CODES = new Set([
  'pc_content_not_indexed',
  'pc_library_not_ready',
])

/** Rule 11 — the index/import work failed and may be retried. (Forward
 * compatible: today's per-asset `failed` state is not an RPC code.) */
const FILE_INDEX_FAILED_CODES = new Set([
  'pc_index_failed',
  'pc_file_index_failed',
])

/** Rule 12 — the addressed file does not exist (deleted / purged). */
const FILE_NOT_FOUND_CODES = new Set([
  'pc_not_found',
])

/** Rule 13 — saving to the local project folder / downloads failed at the
 * device's own boundary. */
const LOCAL_SAVE_FAILED_CODES = new Set([
  'pc_local_file_failed',
  'pc_download_failed',
])

/**
 * Classifies one project-surface failure. `hint` is a code the caller
 * already extracted (the renderer reads the bridge marker with
 * `readRpcErrorCode`; passing it here avoids a second decode). First match
 * wins; the return value carries the code for diagnostics only.
 */
export function classifyProjectFailure(
  error: unknown,
  domain: ProjectFailureDomain,
  hint?: string | null,
): ProjectFailureVerdict {
  const shape = shapeOf(error, hint)
  const signinCodes = domain === 'pc' ? SIGNIN_CODES_DOMAIN_PC : SIGNIN_CODES_DOMAIN_PM
  if (inSet(signinCodes, shape) || shape.status === 401) {
    return { class: 'signinRequired', code: shape.code }
  }
  if (inSet(FORBIDDEN_CODES, shape) || shape.status === 403) {
    return { class: 'forbidden', code: shape.code }
  }
  if (inSet(CONTEXT_NOT_READY_CODES, shape)) {
    return { class: 'contextNotReady', code: shape.code }
  }
  if (inSet(OFFLINE_CODES, shape)) {
    return { class: 'offline', code: shape.code }
  }
  if (inSet(SERVICE_UNAVAILABLE_CODES, shape) || (shape.status !== null && shape.status >= 500)) {
    return { class: 'serviceUnavailable', code: shape.code }
  }
  if (inSet(FILE_TOO_LARGE_CODES, shape) || shape.status === 413) {
    return { class: 'fileTooLarge', code: shape.code }
  }
  if (inSet(FILE_UNREADABLE_CODES, shape)) {
    return { class: 'fileUnreadable', code: shape.code }
  }
  if (inSet(UPLOAD_CANCELLED_CODES, shape)) {
    return { class: 'uploadCancelled', code: shape.code }
  }
  if (inSet(FORMAT_UNSUPPORTED_CODES, shape)) {
    return { class: 'formatUnsupported', code: shape.code }
  }
  if (inSet(FILE_NOT_READY_CODES, shape)) {
    return { class: 'fileNotReady', code: shape.code }
  }
  if (inSet(FILE_INDEX_FAILED_CODES, shape)) {
    return { class: 'fileIndexFailed', code: shape.code }
  }
  if (inSet(FILE_NOT_FOUND_CODES, shape)) {
    return { class: 'fileNotFound', code: shape.code }
  }
  if (inSet(LOCAL_SAVE_FAILED_CODES, shape)) {
    return { class: 'localSaveFailed', code: shape.code }
  }
  return { class: 'unknown', code: shape.code }
}
