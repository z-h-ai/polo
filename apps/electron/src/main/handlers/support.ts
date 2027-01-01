/**
 * One-click feedback and the diagnostics page (POO-226 · OBS-FB-01..05).
 *
 * The main process owns everything the feedback package is made of — the
 * log tail, the recent-failure ring, the stored admin token and the admin
 * URL — so the renderer never touches a secret and never assembles the
 * package itself: `previewReport` builds it here and returns it with a
 * per-attachment summary, the renderer only unticks attachments and adds the
 * description, and `submitReport` validates the whole object again before
 * anything leaves the machine. Every text gets the diagnostic log's redaction
 * (OBS-LOG-03): the server stores attachments as written.
 *
 * Every handler resolves — never rejects — so a failure leaves the user's
 * draft on screen instead of tearing the dialog down.
 */
import { dirname } from 'path'
import { existsSync } from 'fs'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import {
  getDiagLogPath,
  getRecentAdminFailures,
  isDiagLogEnabled,
  readDiagTail,
  writeDiagEvent,
  type DiagAppInfo,
  type RecentAdminFailure,
} from '@polo-ai/shared/diagnostics'
import {
  LOCAL_SUPPORT_REPORT_ERROR_CODES,
  SUPPORT_REPORT_CATEGORY_VALUES,
  SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH,
  SUPPORT_REPORT_DIAG_TAIL_MAX_LINES,
  buildDelegateRecordsAttachment,
  buildDiagTailAttachment,
  buildMemoryRecordsAttachment,
  SUPPORT_REPORT_MEMORY_RECORDS_MAX_ENTRIES,
  buildRecentFailuresAttachment,
  invalidSupportReportOutcome,
  latestFailedRequestId,
  parseSupportReportPayload,
  utf8ByteLength,
  type SupportConnectivityResult,
  type SupportReportAttachment,
  type SupportReportAttachmentSummary,
  type SupportReportCategory,
  type SupportReportOutcome,
  type SupportReportPayload,
  type SupportReportPreview,
  type SupportReportPreviewInput,
  type SupportDiagnosticsInfo,
} from '@polo-ai/shared/support'
// POO-533 (RC-02, 审查高 11): the delegate-records source — DISK FIRST
// (delegate-log.jsonl files registered by the SessionManager; the in-process
// ring dies with the process, and the crash scenario is exactly when the
// package is sent), merged with the live ring for entries not yet flushed.
import {
  getRecentDelegateLogEntriesForFeedback,
  readRecentDelegateLogEntriesFromDisk,
  type DelegateLogEntry,
} from '@polo-ai/shared/agent/delegate/log'
// Main process only: the client builds on AdminClient and must never reach
// the renderer bundle (see packages/shared/src/support/index.ts).
import { submitSupportReport } from '@polo-ai/shared/support/report-client'
import type { MemoryRecordFeedbackLine } from '@polo-ai/shared/support'
// POO-260 U-C4 (D13): the memory-records source — the personal-memory internal
// log (same untickable family as the delegate records; the redacted view lives
// in server-core's internal-log and never carries keywords原文).
import { readMemoryLogForFeedbackAllSessions } from '@polo-ai/server-core/memory/internal-log'
import type { CredentialStoreStatus } from '@polo-ai/shared/credentials'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'
import { getDiagAppInfo } from '../diag-events'
import { mainLog } from '../logger'

export const GUI_HANDLED_CHANNELS = [
  RPC_CHANNELS.support.PREVIEW_REPORT,
  RPC_CHANNELS.support.SUBMIT_REPORT,
  RPC_CHANNELS.support.DIAGNOSTICS_INFO,
  RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER,
] as const

/** The probe waits less than a real request: the page shows its result inline. */
export const SUPPORT_CONNECTIVITY_TIMEOUT_MS = 8_000

/**
 * What the handlers read from the device. Injectable so the orchestration is
 * tested without a credential store, a log file or the network; production
 * uses `defaultPorts`.
 */
export interface SupportHandlerPorts {
  adminUrl: () => string | undefined
  /** The stored admin access token when it is usable, else `null` (anonymous). */
  readAccessToken: () => Promise<string | null>
  readDiagTail: () => string[]
  readRecentFailures: () => readonly RecentAdminFailure[]
  /**
   * POO-533 (RC-02): the recent delegate records for the feedback package's
   * `delegate-records.ndjson` attachment. Default = DISK (registered
   * delegate-log.jsonl tails) merged with the in-process ring; tests override.
   */
  readDelegateRecords?: () => Promise<readonly DelegateLogEntry[]> | readonly DelegateLogEntry[]
  /**
   * POO-260 U-C4 (D13): the personal-memory internal log for the feedback
   * package's `memory-records.ndjson` attachment. Default = disk (the fixed
   * `{CONFIG_DIR}/memory/memory-log.jsonl`), same redacted shape as the
   * per-session feedback view (ts/kind/outcome/ids only — keywords never
   * leave the machine). Tests override.
   */
  readMemoryRecords?: () => Promise<readonly MemoryRecordFeedbackLine[]> | readonly MemoryRecordFeedbackLine[]
  diagLog: () => { enabled: boolean; path: string }
  inspectCredentialStore: () => Promise<CredentialStoreStatus>
  appInfo: () => DiagAppInfo
  probeConnectivity: (adminUrl: string) => Promise<SupportConnectivityResult>
  submit: typeof submitSupportReport
}

/**
 * The stored admin token, read directly — no refresh, no token-store side
 * effects. An expired token means the report goes out anonymous: the server
 * files it either way, only the account link is lost.
 */
async function readStoredAccessToken(): Promise<string | null> {
  try {
    const manager = getCredentialManager()
    const tokens = await manager.getAdminTokens()
    if (!tokens?.accessToken) return null
    return manager.isExpired({ value: tokens.accessToken, expiresAt: tokens.expiresAt })
      ? null
      : tokens.accessToken
  } catch {
    return null
  }
}

/**
 * One public, token-less admin request through `AdminClient`, so it carries
 * the same identity headers and trace id as every real request. A failed
 * probe shows up in the log as its own event — and, through the admin request
 * observer, as a failed request like any other.
 */
async function probeAdminConnectivity(adminUrl: string): Promise<SupportConnectivityResult> {
  const startedAt = Date.now()
  try {
    await new AdminClient(adminUrl, { requestTimeoutMs: SUPPORT_CONNECTIVITY_TIMEOUT_MS }).getAuthConfig()
    const latencyMs = Date.now() - startedAt
    writeDiagEvent({ event: 'support_connectivity_check', ok: true, durationMs: latencyMs })
    return { status: 'reachable', latencyMs }
  } catch (error) {
    const latencyMs = Date.now() - startedAt
    const adminError = error instanceof AdminError ? error : null
    const status = adminError?.status
    writeDiagEvent({
      event: 'support_connectivity_check',
      ok: false,
      errorCode: adminError ? adminError.errorCode : LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure,
      status,
      requestId: adminError?.details?.requestId,
      durationMs: latencyMs,
    })
    return {
      status: 'unreachable',
      latencyMs,
      errorCode: adminError ? adminError.errorCode : LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure,
      ...(typeof status === 'number' ? { httpStatus: status } : {}),
    }
  }
}

export const defaultPorts: SupportHandlerPorts = {
  adminUrl: getAdminUrl,
  readAccessToken: readStoredAccessToken,
  readDiagTail: () => readDiagTail(SUPPORT_REPORT_DIAG_TAIL_MAX_LINES),
  readRecentFailures: getRecentAdminFailures,
  diagLog: () => ({ enabled: isDiagLogEnabled(), path: getDiagLogPath() }),
  inspectCredentialStore: () => getCredentialManager().inspectStore(),
  appInfo: getDiagAppInfo,
  probeConnectivity: probeAdminConnectivity,
  submit: submitSupportReport,
}

/**
 * 审查高 11：默认数据源 = 磁盘（已登记 delegate-log.jsonl 尾部）＋进程内环
 * 的并集（按 delegateId+startedAt 去重、按 startedAt 升序）。磁盘崩溃场景
 * 优先；环覆盖「刚结算还没落盘刷完」的窗口。
 */
async function defaultReadDelegateRecords(): Promise<readonly DelegateLogEntry[]> {
  const [disk, ring] = await Promise.all([
    readRecentDelegateLogEntriesFromDisk(),
    Promise.resolve(getRecentDelegateLogEntriesForFeedback()),
  ])
  const seen = new Set<string>()
  const merged: DelegateLogEntry[] = []
  for (const entry of [...disk, ...ring]) {
    const key = `${entry.delegateId}:${entry.startedAt}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  merged.sort((a, b) => a.startedAt - b.startedAt)
  return merged
}

/** POO-260 U-C4: the memory-records default source — disk, redacted view. */
async function defaultReadMemoryRecords(): Promise<readonly MemoryRecordFeedbackLine[]> {
  return readMemoryLogForFeedbackAllSessions({ limit: SUPPORT_REPORT_MEMORY_RECORDS_MAX_ENTRIES })
}

/** The renderer's toggles; anything missing or malformed means "on". */
function parsePreviewInput(raw: unknown): SupportReportPreviewInput {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const category = SUPPORT_REPORT_CATEGORY_VALUES.find((candidate): candidate is SupportReportCategory => candidate === value.category)
  return {
    category: category ?? 'bug',
    includeDiagTail: value.includeDiagTail !== false,
    includeRecentFailures: value.includeRecentFailures !== false,
  }
}

/** The K5 identity vocabulary (`darwin/arm64`) plus the OS release. */
function clientPlatformOf(app: DiagAppInfo): string {
  return `${app.os}/${app.arch} ${app.osRelease}`.slice(0, SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH)
}

function attachmentsBytes(attachments: readonly SupportReportAttachment[]): number {
  return attachments.reduce((sum, attachment) => sum + utf8ByteLength(attachment.content), 0)
}

/** The configured service URL as the submission will use it; `null` when unset. */
function normalizeAdminUrl(value: string | undefined): string | null {
  return value?.trim().replace(/\/+$/, '') || null
}

/**
 * The package exactly as it will be sent, minus the description. The caller
 * has already decided which attachments to offer; the request id of the most
 * recent failed admin request rides along whenever there is one — the preview
 * shows it, so it is never sent unseen. The feedback flow's own requests (the
 * report itself, the connectivity probe) are skipped: after a rate-limited
 * report they are the newest entries, not the user's failure.
 */
async function buildPreview(input: SupportReportPreviewInput, ports: SupportHandlerPorts): Promise<SupportReportPreview> {
  const failures = ports.readRecentFailures()
  const attachments: SupportReportAttachment[] = []
  const items: SupportReportAttachmentSummary[] = []
  const add = (attachment: SupportReportAttachment, entries: number): void => {
    attachments.push(attachment)
    items.push({
      index: attachments.length - 1,
      name: attachment.name,
      contentType: attachment.contentType,
      bytes: utf8ByteLength(attachment.content),
      entries,
    })
  }
  if (input.includeDiagTail) {
    const tail = buildDiagTailAttachment(ports.readDiagTail())
    if (tail) add(tail, tail.content.trimEnd().split('\n').length)
    // POO-533 (RC-02, 审查高 11): the delegate records ride the 诊断日志
    // toggle — no new checkbox, the dialog shows them as their own untickable
    // row. DISK first (crash scenario), merged with the live ring for entries
    // not yet flushed. Task text never leaves the machine (the builder strips
    // it; redaction runs again at submission).
    const readDelegateRecords = ports.readDelegateRecords ?? defaultReadDelegateRecords
    const delegateEntries = await readDelegateRecords()
    const delegateRecords = buildDelegateRecordsAttachment(delegateEntries)
    if (delegateRecords) add(delegateRecords, delegateRecords.content.trimEnd().split('\n').length)
    // POO-260 U-C4 (D13): the memory-records row rides the same untickable
    // family — disk-first, redacted (ts/kind/outcome/ids), capped.
    const readMemoryRecords = ports.readMemoryRecords ?? defaultReadMemoryRecords
    const memoryEntries = await readMemoryRecords()
    const memoryRecords = buildMemoryRecordsAttachment(memoryEntries)
    if (memoryRecords) add(memoryRecords, memoryRecords.content.trimEnd().split('\n').length)
  }
  if (input.includeRecentFailures) {
    const attachment = buildRecentFailuresAttachment(failures)
    if (attachment) add(attachment, failures.length)
  }
  const app = ports.appInfo()
  const lastFailedRequestId = latestFailedRequestId(failures)
  const accessToken = await ports.readAccessToken()
  return {
    draft: {
      category: input.category,
      attachments,
      clientVersion: app.version.slice(0, SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH),
      clientPlatform: clientPlatformOf(app),
      ...(lastFailedRequestId ? { lastFailedRequestId } : {}),
    },
    items,
    authenticated: accessToken !== null,
    adminUrl: normalizeAdminUrl(ports.adminUrl()),
  }
}

export function registerSupportGuiHandlers(
  server: RpcServer,
  deps: HandlerDeps,
  ports: SupportHandlerPorts = defaultPorts,
): void {
  // OBS-FB-02: what the dialog shows is what gets sent. Built here, from
  // this device's log and failure ring, already redacted.
  server.handle(RPC_CHANNELS.support.PREVIEW_REPORT, async (_ctx, raw: unknown) => {
    return buildPreview(parsePreviewInput(raw), ports)
  })

  // OBS-FB-03/04: the trust boundary. The renderer's object is checked
  // against the server's rules and redacted again; a refusal here means
  // nothing was sent and the draft stays. Identity fields are the device's,
  // never the renderer's.
  server.handle(RPC_CHANNELS.support.SUBMIT_REPORT, async (_ctx, raw: unknown) => {
    const startedAt = Date.now()
    const parsed = parseSupportReportPayload(raw)
    if (!parsed.ok) {
      writeDiagEvent({
        event: 'support_report_submitted',
        ok: false,
        errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.invalidPayload,
        durationMs: Date.now() - startedAt,
      })
      return invalidSupportReportOutcome(true, parsed.issues)
    }
    const app = ports.appInfo()
    const payload: SupportReportPayload = {
      ...parsed.payload,
      clientVersion: app.version.slice(0, SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH),
      clientPlatform: clientPlatformOf(app),
    }
    const adminUrl = normalizeAdminUrl(ports.adminUrl())
    const accessToken = await ports.readAccessToken()
    let outcome: SupportReportOutcome
    try {
      outcome = await ports.submit(adminUrl, payload, accessToken)
    } catch {
      // `submitSupportReport` resolves by contract; a port that throws must
      // still leave the draft intact.
      outcome = { ok: false, reason: 'unreachable', errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure, anonymous: accessToken === null }
    }
    // Counts and codes only — never the description or an attachment.
    writeDiagEvent({
      event: 'support_report_submitted',
      anonymous: outcome.anonymous,
      category: payload.category,
      attachmentCount: payload.attachments.length,
      attachmentBytes: attachmentsBytes(payload.attachments),
      ok: outcome.ok,
      errorCode: outcome.ok ? undefined : outcome.errorCode,
      status: outcome.ok ? undefined : outcome.status,
      requestId: outcome.ok ? undefined : outcome.requestId,
      reportNumber: outcome.ok ? outcome.reportNumber : undefined,
      durationMs: Date.now() - startedAt,
    })
    if (outcome.ok) {
      mainLog.info(`[Support] report ${outcome.reportNumber} submitted (${outcome.anonymous ? 'anonymous' : 'authenticated'}, ${payload.attachments.length} attachment(s))`)
    } else {
      mainLog.warn(`[Support] report submission failed: ${outcome.reason} (${outcome.errorCode})`)
    }
    return outcome
  })

  // OBS-FB-05: version and build, service URL and connectivity, credential
  // file state and log location. The probe runs on every call so the
  // page's "check again" is honest.
  server.handle(RPC_CHANNELS.support.DIAGNOSTICS_INFO, async () => {
    const adminUrl = normalizeAdminUrl(ports.adminUrl())
    const [credentialStore, connectivity] = await Promise.all([
      ports.inspectCredentialStore().catch((error: unknown) => {
        mainLog.warn('[Support] credential store inspection failed:', error instanceof Error ? error.message : String(error))
        const unreadable: CredentialStoreStatus = { status: 'unreadable', reason: 'inspect_failed' }
        return unreadable
      }),
      adminUrl === null
        ? Promise.resolve<SupportConnectivityResult>({ status: 'not_configured' })
        : ports.probeConnectivity(adminUrl),
    ])
    const info: SupportDiagnosticsInfo = {
      app: ports.appInfo(),
      adminUrl,
      diagLog: ports.diagLog(),
      credentialStore,
      connectivity,
    }
    return info
  })

  server.handle(RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER, async () => {
    const { path } = ports.diagLog()
    // The log file appears with the first write; until then reveal the
    // folder (showItemInFolder is a no-op for a missing file).
    if (existsSync(path)) {
      deps.platform.showItemInFolder?.(path)
      return
    }
    await deps.platform.openPath?.(dirname(path))
  })
}
