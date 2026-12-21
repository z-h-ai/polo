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

import { randomUUID } from 'crypto'
import { join } from 'path'
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'fs/promises'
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
  /** Extras for the record write (test injection for the directory fsync). */
  write?: PendingShareRevokeWriteOptions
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

type RevokeWarnLog = Pick<RevokeLogger, 'warn'>

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 写记录的可注入项（对齐 ledger.ts 的 dependencies 惯例；仅测试需要）。 */
export interface PendingShareRevokeWriteOptions {
  log?: RevokeWarnLog
  /** 测试注入点：目录 fsync 步骤；默认打开目录句柄 fsync。无论成败都不影响写入结果。 */
  syncDirectory?: (directory: string) => Promise<void>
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

/**
 * Atomic write, following the repo convention (creator-skills/ledger.ts,
 * runtime-discovery.ts): temp file named `<file>.<pid>.<uuid>.tmp` created
 * exclusively with 'wx', 0600 file, 0700 directory (tightened even when the
 * directory pre-exists with wider permissions), fsync file before rename,
 * fsync directory after rename, and the temp file removed on ANY failure so
 * no token-bearing residue is ever left behind.
 *
 * Strictness split: file create/write/sync and the rename are STRICT — a
 * failure there rejects the write (invariant P treats it as "not persisted").
 * The chmod tightening and the post-rename directory fsync are BEST-EFFORT —
 * the record is already durably renamed at that point, so their failure only
 * warns (shareId + error message) and never rejects the write.
 */
export async function writePendingShareRevokeRecord(
  root: string,
  record: PendingShareRevokeRecord,
  options: PendingShareRevokeWriteOptions = {},
): Promise<void> {
  assertValidShareId(record.shareId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  // A pre-existing directory may be wider than 0700 (created by an older
  // version or by hand) — tighten it; these files carry the write token.
  // Best-effort: an over-wide dir is not a reason to reject a persisted record.
  if (process.platform !== 'win32') {
    await chmod(root, 0o700).catch((error) => {
      options.log?.warn(`Cannot tighten pending-share-revokes directory permissions: shareId=${record.shareId} — ${errorMessageOf(error)}`)
    })
  }
  const file = pendingShareRevokeFilePath(root, record.shareId)
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    // 'wx' — exclusive create: two concurrent writers for the same shareId
    // never clobber each other's temp file; the rename is still last-wins.
    handle = await open(temp, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    if (process.platform !== 'win32') {
      await chmod(temp, 0o600).catch((error) => {
        options.log?.warn(`Cannot tighten pending-share-revoke record permissions: shareId=${record.shareId} — ${errorMessageOf(error)}`)
      })
    }
    await rename(temp, file)
  } catch (error) {
    await handle?.close().catch(() => {})
    // Never let the cleanup mask the original failure.
    await rm(temp, { force: true }).catch(() => { /* temp cleanup is best-effort */ })
    throw error
  }
  // The rename already durably published the record — make the directory
  // entry itself durable best-effort: a failure here must not reject the
  // enqueue (deleteSession would otherwise refuse a deletion it can retry).
  try {
    if (options.syncDirectory) {
      await options.syncDirectory(root)
    } else {
      const directoryHandle = await open(root, 'r')
      try {
        await directoryHandle.sync()
      } finally {
        await directoryHandle.close()
      }
    }
  } catch (error) {
    options.log?.warn(`Cannot fsync pending-share-revokes directory (record is already written): shareId=${record.shareId} — ${errorMessageOf(error)}`)
  }
}

/**
 * Process-level warn dedup: a corrupt/unreadable record would otherwise warn
 * once per retry pass (every 30s–5min) for the same shareId. Warn once per
 * process instead. Bounded by distinct shareIds, which are small.
 */
const unreadableRecordWarned = new Set<string>()

function warnUnreadableRecordOnce(log: RevokeWarnLog | undefined, shareId: string, reason: string): void {
  if (unreadableRecordWarned.has(shareId)) return
  unreadableRecordWarned.add(shareId)
  log?.warn(`${reason}: shareId=${shareId}`)
}

export async function readPendingShareRevokeRecord(
  root: string,
  shareId: string,
  log?: RevokeWarnLog,
): Promise<PendingShareRevokeRecord | null> {
  let raw: string
  try {
    raw = await readFile(pendingShareRevokeFilePath(root, shareId), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    // Unreadable (EISDIR, EACCES, …) — warn with the shareId only, never the
    // file content: the content carries the write token.
    warnUnreadableRecordOnce(log, shareId, 'Cannot read pending-share-revoke record')
    return null
  }
  const record = parseRecord(raw, shareId)
  if (!record) {
    // Corrupt or written by an unknown version — same discipline: shareId
    // only, no file content in the message.
    warnUnreadableRecordOnce(log, shareId, 'Ignoring corrupt or unknown-version pending-share-revoke record')
  }
  return record
}

export async function listPendingShareRevokeRecords(root: string, log?: RevokeWarnLog): Promise<PendingShareRevokeRecord[]> {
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
    const record = await readPendingShareRevokeRecord(root, shareId, log)
    if (record) records.push(record)
  }
  return records
}

/** Only sweep temp files older than this — a fresh one may belong to a concurrent in-flight writer. */
const TMP_SWEEP_MIN_AGE_MS = 60_000

/**
 * Terminal-state removal. Also sweeps leftover `<shareId>.*.tmp` residue from
 * crashed writers — a temp file still holds the write token, so a settled
 * share must not leave one behind. Only files older than TMP_SWEEP_MIN_AGE_MS
 * are swept: a freshly created temp file may belong to a concurrent in-flight
 * writer for the same share.
 */
export async function deletePendingShareRevokeRecord(root: string, shareId: string): Promise<void> {
  try {
    await unlink(pendingShareRevokeFilePath(root, shareId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return
  }
  const tempPrefix = `${shareId}.`
  for (const name of names) {
    if (!name.startsWith(tempPrefix) || !name.endsWith('.tmp')) continue
    const tempPath = join(root, name)
    try {
      const stats = await stat(tempPath)
      if (Date.now() - stats.mtimeMs < TMP_SWEEP_MIN_AGE_MS) continue
    } catch {
      continue // vanishing mid-sweep — the owner (or a prior sweep) removed it
    }
    await rm(tempPath, { force: true }).catch(() => { /* best-effort sweep */ })
  }
}

// ============================================================
// Classification helpers
// ============================================================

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
  private readonly writeOptions: PendingShareRevokeWriteOptions

  private started = false
  private stopped = false
  private flushing = false
  /** Flush requests that arrived while a pass was in flight (single-flight accumulation). */
  private rerunRequest: { shareIds: Set<string> | null; ignoreDueTime: boolean } | null = null
  /** Set when a pass hit a record-processing error — the re-arm delay gets a floor to avoid hot-looping on a persistent fault. */
  private lastPassErrored = false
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
    this.writeOptions = deps.write ?? {}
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
    await writePendingShareRevokeRecord(root, record, { ...this.writeOptions, log: this.log })
  }

  /**
   * THE one revoke-round decision, shared by the queue's retry passes AND
   * deleteSession's direct-revoke fallback: a 2xx settles; a DELETE 404 is
   * NOT trusted on its own — gateways and deploy windows can 404 a DELETE
   * while the share is still being served, so a read-back GET /s/api/:id must
   * also report 404. GET 200 (share still active) or a failed read-back leave
   * the round unsettled.
   */
  private async runRevokeRound(shareId: string, writeToken: string | null): Promise<{ settled: boolean; status: number | null; readBackStatus?: number | null }> {
    const { status } = await this.sendRevoke(shareId, writeToken)
    if (status !== null && status >= 200 && status < 300) return { settled: true, status }
    if (status === 404) {
      const presence = await this.sendSharePresenceCheck(shareId)
      if (presence.status === 404) return { settled: true, status: 404 }
      // Unconfirmed 404 — carry the read-back status for the retry log.
      return { settled: false, status: 404, readBackStatus: presence.status }
    }
    return { settled: false, status }
  }

  /**
   * One immediate revoke for deleteSession's persist-failure fallback — the
   * SAME round decision as the queue (runRevokeRound, including the 404
   * read-back confirmation). No record is read or written; the caller decides
   * on `settled` and must NOT re-derive terminality from the raw status.
   */
  async attemptDirectRevoke(shareId: string, writeToken: string | null): Promise<{ settled: boolean; status: number | null; readBackStatus?: number | null }> {
    return this.runRevokeRound(shareId, writeToken)
  }

  /**
   * Single-flight flush pass. Runtime passes only touch DUE records;
   * `ignoreDueTime` (startup flush) retries everything — a boot is a retry
   * point of its own. A flush arriving while a pass is in flight is NOT
   * dropped: its shareIds and ignoreDueTime are accumulated and a follow-up
   * pass runs with the merged request once the current one ends. The retry
   * timer is re-armed in `finally` — whether or not this pass threw — so the
   * chain never dies on an error.
   */
  async flushOnce(options: { shareIds?: string[]; ignoreDueTime?: boolean } = {}): Promise<void> {
    if (this.flushing) {
      this.accumulateRerun(options)
      return
    }
    this.flushing = true
    this.lastPassErrored = false
    try {
      let current: { shareIds?: string[]; ignoreDueTime?: boolean } = options
      let hasRerun = true
      while (hasRerun) {
        this.rerunRequest = null
        this.lastPassErrored = false
        await this.runPass(current)
        // runPass 里并发的 flushOnce 会重新写入 rerunRequest（单飞累积）——
        // 用显式类型打断 TS 对「上面刚置 null」的收窄。
        const accumulated = this.rerunRequest as { shareIds: Set<string> | null; ignoreDueTime: boolean } | null
        hasRerun = accumulated !== null
        current = accumulated
          ? {
              shareIds: accumulated.shareIds ? [...accumulated.shareIds] : undefined,
              ignoreDueTime: accumulated.ignoreDueTime || undefined,
            }
          : { }
      }
    } finally {
      this.flushing = false
      // Re-arm regardless of how the pass ended; a pass that errored re-arms
      // with at least the base backoff so a persistent fault (read-only dir,
      // full disk, …) cannot turn this into a hot loop.
      if (this.started && !this.stopped) this.armTimer(this.lastPassErrored ? RETRY_BACKOFF_BASE_MS : 0)
    }
  }

  /** Merge a flush request that arrived during an in-flight pass. */
  private accumulateRerun(options: { shareIds?: string[]; ignoreDueTime?: boolean }): void {
    const existing = this.rerunRequest ?? { shareIds: null, ignoreDueTime: false }
    // Either side being a FULL request (no shareIds — startup flush) forces
    // the merged rerun to stay FULL; a targeted request must never downgrade
    // a full one. Two targeted requests union. ignoreDueTime merges by OR so
    // a startup request cannot lose its retry-everything semantics.
    const shareIds = options.shareIds === undefined
      ? null
      : existing.shareIds === null
        ? null
        : new Set([...existing.shareIds, ...options.shareIds])
    this.rerunRequest = {
      shareIds,
      ignoreDueTime: existing.ignoreDueTime || options.ignoreDueTime === true,
    }
  }

  /** Startup flush + retry timer chain. Idempotent. */
  start(): void {
    if (this.started) return
    this.started = true
    this.stopped = false
    void this.flushOnce({ ignoreDueTime: true }).catch((error) => {
      // Never swallow silently: the timer chain re-arms from the finally
      // above, but the startup failure itself must be visible.
      this.log.warn(`Startup pending-share-revoke flush failed; the retry timer will take over: ${error instanceof Error ? error.message : String(error)}`)
    })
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
      ? (await Promise.all(options.shareIds.map((shareId) => readPendingShareRevokeRecord(root, shareId, this.log))))
          .filter((record): record is PendingShareRevokeRecord => record !== null)
      : await listPendingShareRevokeRecords(root, this.log)
    for (const record of records) {
      if (!options.ignoreDueTime && record.nextAttemptAt > this.now()) continue
      // One record's post-processing I/O (read-only dir, ENOSPC, Windows
      // EPERM/EBUSY on rename/unlink, …) must never take down the pass:
      // log shareId + error message and keep going with the rest.
      try {
        await this.attemptRecord(record)
      } catch (error) {
        this.lastPassErrored = true
        this.log.warn(`Pending share revoke post-processing failed; record kept for retry: shareId=${record.shareId} — ${error instanceof Error ? error.message : String(error)}`)
      }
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

    const { settled, status, readBackStatus } = await this.runRevokeRound(record.shareId, record.writeToken)
    const attempts = record.attempts + 1

    if (settled) {
      await deletePendingShareRevokeRecord(root, record.shareId)
      this.log.info(`Share revoke settled (${status === 404 ? 'share already gone, confirmed by read-back' : 'confirmed'}): shareId=${record.shareId} status=${status}`)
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

    // 404 with an unconfirming read-back (GET 200 = share still served, or
    // GET failed = unknown), plus 429 / 408 / 5xx / network error / timeout —
    // retryable. A non-401 failure resets the consecutive-401 counter.
    await this.persistRetry(root, record, { attempts, unauthorized: 0, lastStatus: status }, nowMs)
    this.warnFailureStatusChange(record, status, attempts, readBackStatus)
  }

  private async persistRetry(
    root: string,
    record: PendingShareRevokeRecord,
    fields: { attempts: number; unauthorized: number; lastStatus: number | null },
    nowMs: number,
  ): Promise<void> {
    const nextAttemptAt = nowMs + backoffDelayForAttempts(fields.attempts)
    await writePendingShareRevokeRecord(root, { ...record, ...fields, nextAttemptAt }, { ...this.writeOptions, log: this.log })
  }

  /**
   * Warn only on the FIRST failure of a record (attempts === 1 — network
   * errors keep `lastStatus` null, so it cannot distinguish "never failed"
   * from "failed with a network error") and when the failure status changes;
   * steady-state repeats stay at debug so a continuous outage logs ONE warn,
   * not one per retry. An unconfirmed 404 carries the read-back status in the
   * message. Messages carry shareId + status only — never the token.
   */
  private warnFailureStatusChange(record: PendingShareRevokeRecord, status: number | null, attempts: number, readBackStatus?: number | null): void {
    const statusLabel = status === null ? 'network-error' : String(status)
    const readBackLabel = status === 404 && readBackStatus !== undefined
      ? ` (read-back ${readBackStatus === null ? 'failed' : readBackStatus})`
      : ''
    if (attempts === 1) {
      this.log.warn(`Share revoke failed (attempt ${attempts}), queued for retry: shareId=${record.shareId} status=${statusLabel}${readBackLabel}`)
      return
    }
    if (record.lastStatus !== status) {
      this.log.warn(`Share revoke failure status changed: shareId=${record.shareId} status=${statusLabel}${readBackLabel} (was ${record.lastStatus === null ? 'network-error' : record.lastStatus})`)
      return
    }
    this.log.debug(`Share revoke retry failed: shareId=${record.shareId} status=${statusLabel}${readBackLabel}`)
  }

  private async sendRevoke(shareId: string, writeToken: string | null): Promise<{ status: number | null }> {
    assertValidShareId(shareId)
    try {
      const response = await this.fetchImpl(`${this.viewerUrl()}/s/api/${shareId}`, {
        method: 'DELETE',
        headers: writeToken ? { 'X-Polo-Share-Token': writeToken } : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      const { status } = response
      // The payload is never consumed — cancel the body so a large response
      // does not keep downloading in the background.
      await response.body?.cancel().catch(() => { /* already closed or locked */ })
      return { status }
    } catch {
      // Network error / timeout — classified as retryable (status null).
      return { status: null }
    }
  }

  /** Read-back after a DELETE 404: 200 = share still served (retryable), 404 = gone, failure = unknown (retryable). */
  private async sendSharePresenceCheck(shareId: string): Promise<{ status: number | null }> {
    try {
      const response = await this.fetchImpl(`${this.viewerUrl()}/s/api/${shareId}`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      const { status } = response
      await response.body?.cancel().catch(() => { /* already closed or locked */ })
      return { status }
    } catch {
      return { status: null }
    }
  }

  private armTimer(minDelayMs = 0): void {
    if (!this.started || this.stopped) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    void this.nextDueDelayMs().then((delay) => {
      if (delay === null || !this.started || this.stopped) return
      // Floor (post-error passes) and cap: Node clamps setTimeout delays above
      // 2^31-1 ms down to 1ms, which would hot-loop; the due-time check in the
      // pass makes an early wake-up a cheap no-op.
      const effectiveDelay = Math.min(Math.max(delay, minDelayMs), RETRY_BACKOFF_MAX_MS)
      // Clear any timer that appeared while the delay was being computed, so
      // exactly one timer is ever pending.
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
      const timer = setTimeout(() => {
        if (this.timer === timer) this.timer = null
        void this.flushOnce().catch((error) => {
          // The pass itself keeps records on disk; stay quiet-but-visible and
          // let the finally in flushOnce re-arm the chain.
          this.log.warn(`Pending share revoke flush failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }, effectiveDelay)
      // Never keep the process alive for a pending revoke retry.
      timer.unref?.()
      this.timer = timer
    }).catch((error) => {
      this.log.warn(`Failed to schedule the next pending-share-revoke retry: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private async nextDueDelayMs(): Promise<number | null> {
    const records = await listPendingShareRevokeRecords(this.rootDir(), this.log)
    if (records.length === 0) return null
    const nowMs = this.now()
    const earliest = Math.min(...records.map((record) => record.nextAttemptAt))
    return Math.min(Math.max(0, earliest - nowMs), RETRY_BACKOFF_MAX_MS)
  }
}
