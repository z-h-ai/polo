import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { realpathSync } from 'node:fs'

import { readSessionMessages } from '@polo-ai/shared/sessions/jsonl'
import type { StoredMessage } from '@polo-ai/shared/sessions/types'
import type {
  AppDecisionFileConflict,
  ChatTransferUploadRowStatus,
} from '@polo-ai/session-tools-core'
import {
  stopAllChatTransferProcessingWatches,
  stopChatTransferProcessingWatch,
  stopChatTransferProcessingWatchesForSession,
} from './chat-transfer-watch'

/**
 * POO-332 T2 — the chat-transfer task registry + the user-attachment
 * judgment + the same-name check (Plan D5/D6, 丙卡).
 *
 * Style mirrors project-skills/decision-registry.ts (same conventions):
 * registrations live in main-process memory ONLY — nothing is written to disk
 * or database — and expire after 24 hours. One session has AT MOST ONE
 * running transfer job (the tool refuses a second while one runs).
 *
 * The upload DECISION TOKEN carries the D6 properties in the same shape the
 * skill tokens already use: session/workspace/space/project bindings, the
 * EXACT manifest (per-file path + size + sha256 + replace binding), the
 * allowed option ids, one-shot consumption, 24h expiry. This batch registers
 * it and returns the structured pending result — the app-question landing
 * consumes it from the next batch on.
 */

/** A decision/job registration lives for 24 hours, then it is gone (D6). */
export const CHAT_TRANSFER_REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000

/* ------------------------------------------------------------------ */
/* Job registry                                                        */
/* ------------------------------------------------------------------ */

/** One file/folder entry of an upload job (per-file state machine). */
export interface ChatTransferItem {
  /** Opaque per-job item id. */
  id: string
  /** The ASSET name this upload creates/replaces (basename; de-conflicted for folders). */
  name: string
  /** Absolute local path the BYTES upload from (original image when compressed). */
  sourcePath: string
  sizeBytes?: number
  status: ChatTransferUploadRowStatus
  /** Skip/failure reason — scanner vocabulary or the fixed failure vocabulary. */
  reason?: string
  /** D6: the ONLY免确认 basis — the path matched this session's persisted user attachments (hash re-checked). */
  isUserAttachment: boolean
  /** Fresh sha256 computed at judgment/prep time — the create grant's checksum. */
  sha256?: string
  /** Same-name binding frozen at the same-name check (replace resolution). */
  replaceAssetId?: string
  replaceExpectedRevision?: number
  /** Published asset reference (done rows). */
  assetId?: string
  version?: number
  /** POO-332 T5: bytes already sent while `uploading` — rides the throttled
   * progress event as the row's `b` field (the expanded list's percentage). */
  sentBytes?: number
}

export type ChatTransferJobState = 'running' | 'terminal'

export interface ChatTransferJob {
  jobId: string
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  /** Session title for the 「来自对话：<title>」 source note. */
  sessionTitle?: string
  /** The invoking upload tool call — the progress event's row key (Plan #10). */
  toolUseId?: string
  /** The decision token id when the job rode (or waits on) an app decision. */
  transferId?: string
  items: ChatTransferItem[]
  /** Aborts the in-flight upload request (cancel channel / session teardown). */
  controller: AbortController
  createdAt: number
  expiresAt: number
  state: ChatTransferJobState
  /** Set the moment the cancel channel accepted — the executor finalizes rows. */
  cancelRequested?: boolean
  terminalStatus?: 'done' | 'partial' | 'failed' | 'cancelled'
}

const jobRegistry = new Map<string, ChatTransferJob>()

/** Registers a transfer job; sweeps expired entries first. */
export function registerChatTransferJob(job: ChatTransferJob): ChatTransferJob {
  sweepExpiredChatTransferJobs()
  jobRegistry.set(job.jobId, job)
  return job
}

/**
 * D5: the same session runs AT MOST ONE transfer job — the tool refuses a
 * second call with an honest failure instead of interleaving uploads.
 */
export function getRunningChatTransferJobForSession(sessionId: string): ChatTransferJob | null {
  sweepExpiredChatTransferJobs()
  for (const job of jobRegistry.values()) {
    if (job.sessionId === sessionId && job.state === 'running') return job
  }
  return null
}

export function getChatTransferJob(jobId: string): ChatTransferJob | null {
  sweepExpiredChatTransferJobs()
  return jobRegistry.get(jobId) ?? null
}

/**
 * POO-332 T4: the job riding (or that rode) ONE decision token. The facade
 * registers the job BEFORE the tool handler hands the decision to the
 * SessionManager, so the awaiting rewrite / the answer execution / the
 * lifecycle landings can all read the live item states by the marker's
 * transferId (the P5 mixed batch's already-uploaded direct items must
 * survive every rewrite).
 */
export function getChatTransferJobByTransferId(transferId: string): ChatTransferJob | null {
  sweepExpiredChatTransferJobs()
  for (const job of jobRegistry.values()) {
    if (job.transferId === transferId) return job
  }
  return null
}

/**
 * POO-332 T4: retry/cancel resolution by ANY id the marker carries — the
 * direct path's marker uses the jobId (no token existed), a decision-path
 * marker uses the token's transferId. The renderer only ever sends the
 * opaque id it read off the row.
 */
export function resolveChatTransferJob(id: string): ChatTransferJob | null {
  return getChatTransferJob(id) ?? getChatTransferJobByTransferId(id)
}

export interface ChatTransferScope {
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
}

function jobMatchesScope(job: ChatTransferJob, scope: ChatTransferScope): boolean {
  return job.sessionId === scope.sessionId
    && job.workspaceId === scope.workspaceId
    && job.productSpaceId === scope.productSpaceId
    && job.projectId === scope.projectId
}

/**
 * The cancel channel's acceptance (受理即返回): a RUNNING job gets its abort
 * fired and `cancelRequested` set — the executor observes it, finalizes every
 * unfinished row as `cancelled` and lands the job terminal. `not_found` /
 * `not_running` otherwise. NEVER waits for the upload to actually stop.
 */
export function beginChatTransferCancel(
  jobId: string,
  scope: ChatTransferScope,
): 'started' | 'not_found' | 'not_running' {
  sweepExpiredChatTransferJobs()
  const job = jobRegistry.get(jobId)
  if (!job || !jobMatchesScope(job, scope)) return 'not_found'
  if (job.state !== 'running') return 'not_running'
  job.cancelRequested = true
  job.controller.abort()
  // POO-332 T6: 取消终止跟查 — a follow-up armed by an earlier terminal
  // landing of THIS transfer dies with the accepted cancel (defensive: the
  // watch normally only exists for already-terminal jobs).
  stopChatTransferProcessingWatch(chatTransferMarkerIdOf(job))
  return 'started'
}

export type ChatTransferRetryOutcome =
  | { status: 'started'; job: ChatTransferJob }
  | { status: 'not_found' }
  | { status: 'not_running' }

/**
 * The retry channel's acceptance (受理即返回): a TERMINAL job with FAILED
 * items flips exactly those items back to `pending` (every other state is
 * untouched — retry never re-runs skips or re-uploads successes) and re-arms
 * a fresh abort controller. The caller then runs the executor again; each
 * per-file upload re-runs the full permission gate inside the service layer.
 * No confirmation is asked again (P11).
 */
export function beginChatTransferRetry(
  jobId: string,
  scope: ChatTransferScope,
): ChatTransferRetryOutcome {
  sweepExpiredChatTransferJobs()
  const job = jobRegistry.get(jobId)
  if (!job || !jobMatchesScope(job, scope)) return { status: 'not_found' }
  if (job.state !== 'running' && job.items.some(item => item.status === 'failed')) {
    for (const item of job.items) {
      if (item.status === 'failed') {
        item.status = 'pending'
        item.reason = undefined
        item.assetId = undefined
        item.version = undefined
      }
    }
    job.controller = new AbortController()
    job.cancelRequested = undefined
    job.state = 'running'
    job.terminalStatus = undefined
    // POO-332 T6: a retry re-lands the row later — the earlier landing's
    // follow-up dies here so the re-land starts a fresh one (one writer).
    stopChatTransferProcessingWatch(chatTransferMarkerIdOf(job))
    return { status: 'started', job }
  }
  return { status: 'not_running' }
}

/** The id the transfer's MARKER carries (decision tokens use it; direct markers the jobId). */
function chatTransferMarkerIdOf(job: ChatTransferJob): string {
  return job.transferId ?? job.jobId
}

/** Drops every job + token of one session (session delete/stop hooks). */
export function invalidateChatTransfersForSession(sessionId: string): number {
  let removed = 0
  for (const [id, job] of jobRegistry) {
    if (job.sessionId === sessionId) {
      job.cancelRequested = true
      job.controller.abort()
      jobRegistry.delete(id)
      removed += 1
    }
  }
  // POO-332 T6: the session's processing follow-ups die with its transfers.
  removed += stopChatTransferProcessingWatchesForSession(sessionId)
  removed += invalidateUploadDecisionTokensForSession(sessionId)
  return removed
}

/** Test seam — clears every job + token registration. */
export function resetChatTransferRegistryForTests(): void {
  jobRegistry.clear()
  resetUploadDecisionTokens()
  stopAllChatTransferProcessingWatches()
}

function sweepExpiredChatTransferJobs(): void {
  const now = Date.now()
  for (const [id, job] of jobRegistry) {
    if (job.expiresAt <= now) jobRegistry.delete(id)
  }
}

/* ------------------------------------------------------------------ */
/* Upload decision token (D6 — bindings + manifest + options, one-shot) */
/* ------------------------------------------------------------------ */

/** The EXACT manifest one pending decision is bound to (D6). */
export interface UploadDecisionManifestItem {
  /** Absolute local path the bytes upload from. */
  path: string
  /** The asset name the upload creates/replaces. */
  name: string
  sizeBytes?: number
  sha256?: string
  isUserAttachment: boolean
  replaceAssetId?: string
  replaceExpectedRevision?: number
}

export interface UploadDecisionToken {
  transferId: string
  kind: 'upload_confirm' | 'file_conflict'
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  allowedOptionIds: readonly string[]
  manifest: UploadDecisionManifestItem[]
  createdAt: number
  expiresAt: number
}

const tokenRegistry = new Map<string, UploadDecisionToken>()

/** Registers a decision token; sweeps expired entries first. */
export function registerUploadDecisionToken(token: UploadDecisionToken): UploadDecisionToken {
  sweepExpiredUploadDecisionTokens()
  tokenRegistry.set(token.transferId, token)
  return token
}

/**
 * Resolves an upload decision token WITHOUT consuming it (the SessionManager's
 * landing gate + answer validation read it before the one-shot consume).
 */
export function getUploadDecisionToken(
  transferId: string,
  scope: ChatTransferScope,
): UploadDecisionToken | null {
  sweepExpiredUploadDecisionTokens()
  const token = tokenRegistry.get(transferId)
  if (!token) return null
  if (token.sessionId !== scope.sessionId) return null
  if (token.workspaceId !== scope.workspaceId) return null
  if (token.productSpaceId !== scope.productSpaceId) return null
  if (token.projectId !== scope.projectId) return null
  return token
}

/**
 * One-shot consumption: resolves under the SAME scope rules as the skill
 * tokens and deletes the token in the same breath, so a replayed answer can
 * never resolve twice (D6).
 */
export function consumeUploadDecisionToken(
  transferId: string,
  scope: ChatTransferScope,
): UploadDecisionToken | null {
  sweepExpiredUploadDecisionTokens()
  const token = tokenRegistry.get(transferId)
  if (!token) return null
  if (token.sessionId !== scope.sessionId) return null
  if (token.workspaceId !== scope.workspaceId) return null
  if (token.productSpaceId !== scope.productSpaceId) return null
  if (token.projectId !== scope.projectId) return null
  tokenRegistry.delete(transferId)
  return token
}

/** Drops ONE token by id regardless of scope (mutex rejection at landing). */
export function dropUploadDecisionToken(transferId: string): void {
  tokenRegistry.delete(transferId)
}

function invalidateUploadDecisionTokensForSession(sessionId: string): number {
  let removed = 0
  for (const [id, token] of tokenRegistry) {
    if (token.sessionId === sessionId) {
      tokenRegistry.delete(id)
      removed += 1
    }
  }
  return removed
}

function resetUploadDecisionTokens(): void {
  tokenRegistry.clear()
}

function sweepExpiredUploadDecisionTokens(): void {
  const now = Date.now()
  for (const [id, token] of tokenRegistry) {
    if (token.expiresAt <= now) tokenRegistry.delete(id)
  }
}

/** Folds the job's conflict-relevant items into the token manifest shape. */
export function manifestItemsOf(items: readonly ChatTransferItem[]): UploadDecisionManifestItem[] {
  return items.map(item => ({
    path: item.sourcePath,
    name: item.name,
    ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
    ...(item.sha256 !== undefined ? { sha256: item.sha256 } : {}),
    isUserAttachment: item.isUserAttachment,
    ...(item.replaceAssetId !== undefined ? { replaceAssetId: item.replaceAssetId } : {}),
    ...(item.replaceExpectedRevision !== undefined ? { replaceExpectedRevision: item.replaceExpectedRevision } : {}),
  }))
}

/** Folds the registry items into the same-name wire bindings (id + revision frozen at check time). */
export function fileConflictsOf(items: readonly ChatTransferItem[]): AppDecisionFileConflict[] {
  return items
    .filter(item => item.replaceAssetId !== undefined && item.replaceExpectedRevision !== undefined)
    .map(item => ({ name: item.name, assetId: item.replaceAssetId as string, revision: item.replaceExpectedRevision as number }))
}

/* ------------------------------------------------------------------ */
/* User-attachment judgment (D6 — the ONLY免确认 basis)                 */
/* ------------------------------------------------------------------ */

/** One persisted user-message attachment the judgment can match against. */
export interface UserAttachmentRecord {
  /** The session-dir copy path (folders: the original position). */
  storedPath: string
  /** Compressed images: the untouched original kept beside the copy. */
  originalPath?: string
  /** sha256 of the ORIGINAL source bytes recorded at store time (D6 re-check). */
  contentSha256?: string
  /** The attachment's ORIGINAL file name — the asset name the upload uses. */
  name?: string
  isFolder: boolean
}

export interface UserAttachmentIndex {
  /** realpath → record (file attachments; both stored and original paths key in). */
  files: Map<string, UserAttachmentRecord>
  /** realpath → record (folder positions). */
  folders: Map<string, UserAttachmentRecord>
}

async function realpathOrNull(candidate: string): Promise<string | null> {
  try {
    return await realpath(candidate)
  } catch {
    return null
  }
}

/** Synchronous realpath for index KEYS (the index builds synchronously over
 * the parsed jsonl; a vanished path falls back to the raw spelling). */
function realpathKeyOrNull(candidate: string): string | null {
  if (!candidate) return null
  try {
    return realpathSync.native(candidate)
  } catch {
    return candidate
  }
}

/**
 * Builds the judgment index from the session's PERSISTED messages (the jsonl
 * on disk — the model cannot write this set; D6). User messages only; both
 * the stored copy and the compressed-image original key in, folder positions
 * key in as directories. Resilient: unreadable/missing sessions yield an
 * empty index (nothing is ever免确认 without a persisted basis).
 */
export function collectUserAttachmentIndex(sessionFile: string): UserAttachmentIndex {
  const files = new Map<string, UserAttachmentRecord>()
  const folders = new Map<string, UserAttachmentRecord>()
  let messages: StoredMessage[]
  try {
    messages = readSessionMessages(sessionFile)
  } catch {
    return { files, folders }
  }
  const seen = new Map<UserAttachmentRecord, Set<string>>()
  const keyInto = (map: Map<string, UserAttachmentRecord>, rec: UserAttachmentRecord, rawPaths: string[]): void => {
    let keys = seen.get(rec)
    if (!keys) {
      keys = new Set()
      seen.set(rec, keys)
    }
    for (const raw of rawPaths) {
      if (!raw) continue
      const key = realpathKeyOrNull(raw)
      if (!key || keys.has(key)) continue
      keys.add(key)
      map.set(key, rec)
    }
  }
  for (const message of messages) {
    if (message.type !== 'user') continue
    for (const attachment of message.attachments ?? []) {
      const isFolder = (attachment as { type?: unknown }).type === 'folder'
        || (attachment as { fileCount?: unknown }).fileCount !== undefined
      const record: UserAttachmentRecord = {
        storedPath: attachment.storedPath,
        ...(attachment.originalPath ? { originalPath: attachment.originalPath } : {}),
        ...(attachment.contentSha256 ? { contentSha256: attachment.contentSha256 } : {}),
        ...(attachment.name ? { name: attachment.name } : {}),
        isFolder,
      }
      if (isFolder) {
        // D6: folder positions match by DIRECTORY — storedPath (and the
        // explicit sourcePath when present) both name the position.
        const sourcePath = (attachment as { sourcePath?: string }).sourcePath
        const raws = [attachment.storedPath, ...(sourcePath ? [sourcePath] : [])]
        keyInto(folders, record, raws)
      } else {
        const raws = [attachment.storedPath, ...(attachment.originalPath ? [attachment.originalPath] : [])]
        keyInto(files, record, raws)
      }
    }
  }
  return { files, folders }
}

export interface UserAttachmentJudgment {
  isUserAttachment: boolean
  record?: UserAttachmentRecord
  /** The upload path this judgment selected (original image first). */
  uploadPath?: string
  /** The attachment's original file name (the ASSET name — not the copy's). */
  name?: string
  /** Fresh hash of the upload path's bytes (grant checksum / re-check result). */
  sha256?: string
  /** Byte size of the upload path's current bytes (the grant binds it). */
  size?: number
  /** Why a path-matched attachment lost免确认 (D6: hash mismatch → confirm). */
  hashMismatch?: boolean
}

/**
 * Judges ONE absolute path against the index — THE免确认 gate (D6):
 * - folder position match → user attachment (directory comparison, no hash);
 * - file match WITHOUT a stored hash (old attachments) → user attachment by
 *   path, fresh hash computed for the grant;
 * - file match WITH a stored hash → the CURRENT bytes are re-hashed and
 *   compared; a mismatch means the session-dir copy was rewritten — the
 *   judgment REFUSES免确认 and the caller must ask (D6 / 「最容易做错的地方」#12);
 * - no match → not a user attachment.
 */
export async function judgeUserAttachment(
  absolutePath: string,
  index: UserAttachmentIndex,
): Promise<UserAttachmentJudgment> {
  const real = await realpathOrNull(absolutePath)
  const folderRecord = real ? index.folders.get(real) : undefined
  if (folderRecord) {
    return { isUserAttachment: true, record: folderRecord, uploadPath: absolutePath }
  }
  const fileRecord = real ? index.files.get(real) : undefined
  if (!fileRecord) {
    return { isUserAttachment: false }
  }
  // Images: the ORIGINAL (pre-resize) copy uploads when one was kept (D5).
  const uploadPath = fileRecord.originalPath ?? fileRecord.storedPath
  const uploadReal = await realpathOrNull(uploadPath)
  const { size, sha256: hash } = await streamFileSizeAndSha256(uploadReal ?? uploadPath)
  if (fileRecord.contentSha256) {
    if (fileRecord.contentSha256 !== hash) {
      return { isUserAttachment: false, record: fileRecord, uploadPath, ...(fileRecord.name ? { name: fileRecord.name } : {}), sha256: hash, size, hashMismatch: true }
    }
    return { isUserAttachment: true, record: fileRecord, uploadPath, ...(fileRecord.name ? { name: fileRecord.name } : {}), sha256: hash, size }
  }
  // Old attachments carry no stored hash — path comparison only (D6).
  return { isUserAttachment: true, record: fileRecord, uploadPath, ...(fileRecord.name ? { name: fileRecord.name } : {}), sha256: hash, size }
}

/* ------------------------------------------------------------------ */
/* Streaming size + sha256 (T1 — chunked + async, never a whole read)  */
/* ------------------------------------------------------------------ */

/** POO-330's stream-copy chunk size — the same 1 MiB blocks the attachment
 * path flow uses; the main process never holds the whole file (POO-318). */
export const CHAT_TRANSFER_HASH_CHUNK_BYTES = 1024 * 1024

/**
 * Chunked + async size/sha256 pass over one local file (POO-330's
 * `streamCopyIntoSessionArtifact` hash discipline, read-only — no session-dir
 * write). Accepts an abort signal so a cancelled job stops hashing too.
 */
export async function streamFileSizeAndSha256(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ size: number; sha256: string }> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error('Hashing aborted before it started'), { code: 'aborted' })
  }
  const handle = await open(filePath, 'r')
  const hash = createHash('sha256')
  let size = 0
  const chunk = Buffer.alloc(CHAT_TRANSFER_HASH_CHUNK_BYTES)
  try {
    for (;;) {
      if (options.signal?.aborted) {
        throw Object.assign(new Error('Hashing aborted'), { code: 'aborted' })
      }
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
      size += bytesRead
    }
  } finally {
    await handle.close()
  }
  return { size, sha256: hash.digest('hex') }
}

/** Convenience: sha256 only (judgment path). */
export async function streamFileSha256(filePath: string, options: { signal?: AbortSignal } = {}): Promise<string> {
  return (await streamFileSizeAndSha256(filePath, options)).sha256
}

/* ------------------------------------------------------------------ */
/* Same-name check (D5 — one paged full pull, exact case-sensitive match) */
/* ------------------------------------------------------------------ */

/** The asset binding 「替换为新版本」 targets — frozen at check time (D5). */
export interface SameNameBinding {
  assetId: string
  revision: number
}

/** The list page the same-name pull consumes (structural — the admin shape). */
export interface SameNameAssetPage {
  assets: ReadonlyArray<{ id: string; name: string; revision: number }>
  nextCursor?: string
}

/** Guard so a pathological project cannot page forever. */
export const SAME_NAME_PULL_MAX_ENTRIES = 10_000

/**
 * ONE paged full pull of the project's active assets (100 per page — the
 * admin list has no name filter, D5/R4). The FIRST occurrence of a name wins
 * (later same-name assets are shadowed). Exact, case-sensitive (P3).
 */
export async function fetchSameNameAssetIndex(
  listPage: (query: { limit: number; cursor?: string }) => Promise<SameNameAssetPage>,
): Promise<Map<string, SameNameBinding>> {
  const index = new Map<string, SameNameBinding>()
  let cursor: string | undefined
  let pulled = 0
  do {
    const page = await listPage({ limit: 100, ...(cursor !== undefined ? { cursor } : {}) })
    for (const asset of page.assets) {
      if (index.has(asset.name)) continue
      index.set(asset.name, { assetId: asset.id, revision: asset.revision })
      pulled += 1
    }
    cursor = page.nextCursor
  } while (cursor !== undefined && pulled < SAME_NAME_PULL_MAX_ENTRIES)
  return index
}

/**
 * Exact case-sensitive name match of the job's valid (non-skipped) items
 * against the pulled index. A conflict item is NOT uploaded this call (D5):
 * the caller flips it to `skipped`-adjacent pending state and binds the
 * frozen id+revision for the pending decision.
 */
export function matchSameNameConflicts(
  items: readonly ChatTransferItem[],
  assetIndex: ReadonlyMap<string, SameNameBinding>,
): Array<{ item: ChatTransferItem; binding: SameNameBinding }> {
  const conflicts: Array<{ item: ChatTransferItem; binding: SameNameBinding }> = []
  for (const item of items) {
    if (item.status !== 'pending') continue
    const binding = assetIndex.get(item.name)
    if (binding) conflicts.push({ item, binding })
  }
  return conflicts
}

/* ------------------------------------------------------------------ */
/* Progress emission discipline (D5 — ≥300 ms throttle, seam of A4)     */
/* ------------------------------------------------------------------ */

/** Minimum interval between two non-forced `chat_transfer_progress` events
 * for one job (plan: 节流不低于 300 ms). Mutable bundle for tests. */
export const CHAT_TRANSFER_PROGRESS_LIMITS = {
  minIntervalMs: 300,
}

/** Build the throttled per-job progress emitter: the FIRST call goes out
 * immediately, later calls at most every {@link CHAT_TRANSFER_PROGRESS_LIMITS.minIntervalMs},
 * and `force` (status transitions, terminal) always emits. */
export function createChatTransferProgressThrottle(
  emit: (forced: boolean) => void,
): { maybeEmit: (forced: boolean) => void } {
  let lastSentAt = Number.NEGATIVE_INFINITY
  return {
    maybeEmit(forced: boolean) {
      const now = Date.now()
      if (!forced && now - lastSentAt < CHAT_TRANSFER_PROGRESS_LIMITS.minIntervalMs) return
      lastSentAt = now
      emit(forced)
    },
  }
}

/** Reader seam — exported for tests to shrink the throttle budget. */
export function chatTransferProgressMinIntervalMs(): number {
  return CHAT_TRANSFER_PROGRESS_LIMITS.minIntervalMs
}
