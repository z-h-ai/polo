/**
 * POO-432 (BUG-001): pending share-revoke queue.
 *
 * Deleting a shared session must revoke the public link even when the share
 * service is unreachable. Invariant P: a "pending revoke" record is durably
 * persisted BEFORE deleteSession declares the deletion (in SessionManager,
 * never inside cleanupDeletedSession — there the deletion is already
 * declared and a throw would leave a half-deleted state). The queue then
 * retries the `DELETE <viewer>/s/api/<shareId>` call until the share service
 * confirms the revoke (2xx), reports the share gone (404), rejects the token
 * three times in a row (401 terminal), or the record ages out (90 days —
 * matching the server-side share TTL).
 *
 * Record format (`<configDir>/pending-share-revokes/<shareId>.json`):
 *   { v: 1, shareId, writeToken|null, enqueuedAt, attempts, unauthorized,
 *     nextAttemptAt, lastStatus }
 * It intentionally contains ONLY the shareId and the write token — no
 * session id, name, content, or account. The write token never appears in
 * logs, errors, or IPC payloads; logs carry the shareId and status code only.
 *
 * `fetch`, `viewerUrl`, `now`, and the config root are injectable so tests
 * run fully offline against a stub.
 */

import { join } from 'path'
import { mkdir, open, readdir, readFile, rename, unlink } from 'fs/promises'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { getViewerUrl } from '@polo-ai/shared/branding'
import { CONSOLE_LOGGER, createScopedLogger, type Logger } from '../runtime'

/** Directory name under the config dir. Private-permission storage. */
export const PENDING_SHARE_REVOKES_DIR_NAME = 'pending-share-revokes'

/** Single revoke attempt timeout (same bound as the pre-POO-432 inline revoke). */
export const REVOKE_ATTEMPT_TIMEOUT_MS = 5_000

/** Backoff schedule: 30s · 2^(n-1), capped at 5 minutes. */
export const RETRY_BACKOFF_BASE_MS = 30_000
export const RETRY_BACKOFF_MAX_MS = 300_000

/** Consecutive 401s before the record is dropped as terminal. */
export const MAX_UNAUTHORIZED_ATTEMPTS = 3

/** Records older than this (share TTL) are dropped. */
export const PENDING_SHARE_REVOKE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export interface PendingShareRevokeRecord {
  v: 1
  shareId: string
  writeToken: string | null
  enqueuedAt: number
  attempts: number
  unauthorized: number
  nextAttemptAt: number
  lastStatus: number | null
}

type RevokeLogger = Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>

/** Minimal structural fetch (Bun's global fetch type carries extra members like preconnect). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PendingShareRevokeDeps {
  fetch?: FetchLike
  /** Share-service base URL (or a resolver) — defaults to getViewerUrl(). */
  viewerUrl?: string | (() => string)
  now?: () => number
  /** Config root (or a resolver) — defaults to POLO_AI_CONFIG_DIR || CONFIG_DIR, resolved at call time. */
  rootDir?: string | (() => string)
  timeoutMs?: number
  log?: RevokeLogger
}

// ============================================================
// Record storage (atomic write, private permissions)
// ============================================================

/**
 * Resolve the pending-share-revokes root from the config root. The env var is
 * read AT CALL TIME so multi-instance runs and tests can retarget storage
 * without re-importing modules.
 */
export function resolvePendingShareRevokesRoot(configDir?: string): string {
  const root = configDir ?? process.env.POLO_AI_CONFIG_DIR ?? CONFIG_DIR
  return join(root, PENDING_SHARE_REVOKES_DIR_NAME)
}

function assertValidShareId(shareId: string): void {
  if (!SHARE_ID_PATTERN.test(shareId)) {
    throw new Error(`Invalid share id for pending-share-revoke record (length ${shareId.length})`)
  }
}

export function pendingShareRevokeFilePath(root: string, shareId: string): string {
  assertValidShareId(shareId)
  return join(root, `${shareId}.json`)
}

function parseRecord(raw: string, shareId: string): PendingShareRevokeRecord | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const record = value as Partial<PendingShareRevokeRecord>
  if (record.v !== 1) return null
  if (record.shareId !== shareId) return null
  if (typeof record.writeToken !== 'string' && record.writeToken !== null) return null
  if (typeof record.enqueuedAt !== 'number') return null
  if (typeof record.attempts !== 'number') return null
  if (typeof record.unauthorized !== 'number') return null
  if (typeof record.nextAttemptAt !== 'number') return null
  if (typeof record.lastStatus !== 'number' && record.lastStatus !== null) return null
  return {
    v: 1,
    shareId,
    writeToken: record.writeToken,
    enqueuedAt: record.enqueuedAt,
    attempts: record.attempts,
    unauthorized: record.unauthorized,
    nextAttemptAt: record.nextAttemptAt,
    lastStatus: record.lastStatus,
  }
}

/** Atomic write: temp file (0600) + fsync + rename. Directory created 0700. */
export async function writePendingShareRevokeRecord(root: string, record: PendingShareRevokeRecord): Promise<void> {
  assertValidShareId(record.shareId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const file = pendingShareRevokeFilePath(root, record.shareId)
  const temp = `${file}.tmp`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, file)
}

export async function readPendingShareRevokeRecord(root: string, shareId: string): Promise<PendingShareRevokeRecord | null> {
  let raw: string
  try {
    raw = await readFile(pendingShareRevokeFilePath(root, shareId), 'utf8')
  } catch {
    return null
  }
  return parseRecord(raw, shareId)
}

export async function listPendingShareRevokeRecords(root: string): Promise<PendingShareRevokeRecord[]> {
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  const records: PendingShareRevokeRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const shareId = name.slice(0, -'.json'.length)
    if (!SHARE_ID_PATTERN.test(shareId)) continue
    const record = await readPendingShareRevokeRecord(root, shareId)
    if (record) records.push(record)
  }
  return records
}

export async function deletePendingShareRevokeRecord(root: string, shareId: string): Promise<void> {
  try {
    await unlink(pendingShareRevokeFilePath(root, shareId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
}

// ============================================================
// Classification helpers
// ============================================================

/** 2xx (confirmed revoked) and 404 (share already gone) terminate a record. */
export function isTerminalRevokeStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 404
}

export function backoffDelayForAttempts(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** exponent, RETRY_BACKOFF_MAX_MS)
}

// ============================================================
// Queue
// ============================================================

const SHARE_REVOKE_LOG = createScopedLogger(CONSOLE_LOGGER, 'share-revoke')

export class PendingShareRevokeQueue {
  private readonly fetchImpl: FetchLike
  private readonly viewerUrl: () => string
  private readonly now: () => number
  private readonly rootDir: () => string
  private readonly timeoutMs: number
  private readonly log: RevokeLogger

  private started = false
  private stopped = false
  private flushing = false
  private rerunRequested = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: PendingShareRevokeDeps = {}) {
    // Resolved at CALL time so a stubbed globalThis.fetch (tests) is picked
    // up even when the queue was built before the stub was installed.
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init))
    const viewerUrl = deps.viewerUrl ?? getViewerUrl
    this.viewerUrl = typeof viewerUrl === 'string' ? () => viewerUrl : viewerUrl
    this.now = deps.now ?? (() => Date.now())
    const rootDir = deps.rootDir ?? (() => resolvePendingShareRevokesRoot())
    this.rootDir = typeof rootDir === 'string' ? () => rootDir : rootDir
    this.timeoutMs = deps.timeoutMs ?? REVOKE_ATTEMPT_TIMEOUT_MS
    this.log = deps.log ?? SHARE_REVOKE_LOG
  }

  /**
   * Persist a pending-revoke record (invariant P). The record is immediately
   * due; an existing record for the same share keeps its age/attempts so a
   * re-delete never resets the backoff chain.
   */
  async enqueue(input: { shareId: string; writeToken: string | null }): Promise<void> {
    const root = this.rootDir()
    const nowMs = this.now()
    const existing = await readPendingShareRevokeRecord(root, input.shareId)
    const record: PendingShareRevokeRecord = {
      v: 1,
      shareId: input.shareId,
      writeToken: input.writeToken,
      enqueuedAt: existing?.enqueuedAt ?? nowMs,
      attempts: existing?.attempts ?? 0,
      unauthorized: existing?.unauthorized ?? 0,
      nextAttemptAt: nowMs,
      lastStatus: existing?.lastStatus ?? null,
    }
    await writePendingShareRevokeRecord(root, record)
  }

  /**
   * One DELETE against the share service — used by deleteSession's
   * persist-failure fallback (revoke once immediately). No record is read or
   * written; the caller decides terminality via isTerminalRevokeStatus.
   */
  async attemptDirectRevoke(shareId: string, writeToken: string | null): Promise<{ status: number | null }> {
    return this.sendRevoke(shareId, writeToken)
  }

  /**
   * Single-flight flush pass. Runtime passes only touch DUE records;
   * `ignoreDueTime` (startup flush) retries everything — a boot is a retry
   * point of its own.
   */
  async flushOnce(options: { shareIds?: string[]; ignoreDueTime?: boolean } = {}): Promise<void> {
    if (this.flushing) {
      this.rerunRequested = true
      return
    }
    this.flushing = true
    try {
      do {
        this.rerunRequested = false
        await this.runPass(options)
      } while (this.rerunRequested)
    } finally {
      this.flushing = false
    }
    if (this.started && !this.stopped) this.armTimer()
  }

  /** Startup flush + retry timer chain. Idempotent. */
  start(): void {
    if (this.started) return
    this.started = true
    this.stopped = false
    void this.flushOnce({ ignoreDueTime: true }).catch(() => { /* flushed again by the timer */ })
  }

  stop(): void {
    this.started = false
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async runPass(options: { shareIds?: string[]; ignoreDueTime?: boolean }): Promise<void> {
    const root = this.rootDir()
    const records = options.shareIds
      ? (await Promise.all(options.shareIds.map((shareId) => readPendingShareRevokeRecord(root, shareId))))
        .filter((record): record is PendingShareRevokeRecord => record !== null)
      : await listPendingShareRevokeRecords(root)
    for (const record of records) {
      if (!options.ignoreDueTime && record.nextAttemptAt > this.now()) continue
      await this.attemptRecord(record)
    }
  }

  private async attemptRecord(record: PendingShareRevokeRecord): Promise<void> {
    const root = this.rootDir()
    const nowMs = this.now()

    // Terminal by age: the share expired server-side long ago (90-day TTL).
    if (nowMs - record.enqueuedAt > PENDING_SHARE_REVOKE_MAX_AGE_MS) {
      await deletePendingShareRevokeRecord(root, record.shareId)
      this.log.info(`Share revoke record expired (${Math.round(PENDING_SHARE_REVOKE_MAX_AGE_MS / 86_400_000)}d), dropped: shareId=${record.shareId}`)
      return
    }

    const { status } = await this.sendRevoke(record.shareId, record.writeToken)
    const attempts = record.attempts + 1

    if (status !== null && isTerminalRevokeStatus(status)) {
      await deletePendingShareRevokeRecord(root, record.shareId)
      this.log.info(`Share revoke settled (${status === 404 ? 'share already gone' : 'confirmed'}): shareId=${record.shareId} status=${status}`)
      return
    }

    if (status === 401) {
      const unauthorized = record.unauthorized + 1
      if (unauthorized >= MAX_UNAUTHORIZED_ATTEMPTS) {
        await deletePendingShareRevokeRecord(root, record.shareId)
        this.log.error(`Share revoke unauthorized ${MAX_UNAUTHORIZED_ATTEMPTS}x in a row, record dropped (public link remains until its expiry): shareId=${record.shareId} status=401`)
        return
      }
      await this.persistRetry(root, record, { attempts, unauthorized, lastStatus: 401 }, nowMs)
      this.warnFailureStatusChange(record, 401, attempts)
      return
    }

    // 429 / 408 / 5xx / network error / timeout — retryable. A non-401
    // failure resets the consecutive-401 counter.
    await this.persistRetry(root, record, { attempts, unauthorized: 0, lastStatus: status }, nowMs)
    this.warnFailureStatusChange(record, status, attempts)
  }

  private async persistRetry(
    root: string,
    record: PendingShareRevokeRecord,
    fields: { attempts: number; unauthorized: number; lastStatus: number | null },
    nowMs: number,
  ): Promise<void> {
    const nextAttemptAt = nowMs + backoffDelayForAttempts(fields.attempts)
    await writePendingShareRevokeRecord(root, { ...record, ...fields, nextAttemptAt })
  }

  /**
   * Warn only on the FIRST failure of a record and when the failure status
   * changes; steady-state repeats stay at debug so long outages don't spam
   * the log. Messages carry shareId + status only — never the token.
   */
  private warnFailureStatusChange(record: PendingShareRevokeRecord, status: number | null, attempts: number): void {
    const statusLabel = status === null ? 'network-error' : String(status)
    if (record.lastStatus === null) {
      this.log.warn(`Share revoke failed (attempt ${attempts}), queued for retry: shareId=${record.shareId} status=${statusLabel}`)
      return
    }
    if (record.lastStatus !== status) {
      this.log.warn(`Share revoke failure status changed: shareId=${record.shareId} status=${statusLabel} (was ${record.lastStatus})`)
      return
    }
    this.log.debug(`Share revoke retry failed: shareId=${record.shareId} status=${statusLabel}`)
  }

  private async sendRevoke(shareId: string, writeToken: string | null): Promise<{ status: number | null }> {
    assertValidShareId(shareId)
    try {
      const response = await this.fetchImpl(`${this.viewerUrl()}/s/api/${shareId}`, {
        method: 'DELETE',
        headers: writeToken ? { 'X-Polo-Share-Token': writeToken } : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      return { status: response.status }
    } catch {
      // Network error / timeout — classified as retryable (status null).
      return { status: null }
    }
  }

  private armTimer(): void {
    if (!this.started || this.stopped) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    void this.nextDueDelayMs().then((delay) => {
      if (delay === null || !this.started || this.stopped) return
      const timer = setTimeout(() => {
        this.timer = null
        void this.flushOnce().catch(() => { /* stays queued for the next tick */ })
      }, delay)
      // Never keep the process alive for a pending revoke retry.
      timer.unref?.()
      this.timer = timer
    }).catch(() => { /* transient fs error; next flush re-arms */ })
  }

  private async nextDueDelayMs(): Promise<number | null> {
    const records = await listPendingShareRevokeRecords(this.rootDir())
    if (records.length === 0) return null
    const nowMs = this.now()
    const earliest = Math.min(...records.map((record) => record.nextAttemptAt))
    return Math.max(0, earliest - nowMs)
  }
}
