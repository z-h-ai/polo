/**
 * POO-450 (U13, mechanism 6): the PROJECT FILE sync controller.
 *
 * The local copy of a project file is edited IN PLACE; this controller
 * publishes each settled state as a NEW immutable version:
 *
 * - 自存去抖: a direct edit that the autosave engine wrote to disk (clean
 *   settle) waits ~30s of idle, then publishes (reason 'self-save', CAS
 *   expectedRevision). More edits reset the wait — one version per 停手.
 * - 立即上传: assistant edits, undos, restores and merges bump the registry
 *   contentRevision WITH a reason — those publish immediately.
 * - 离开文件 (tab close / switch away / pagehide): unpublished content
 *   publishes at once. The publish ENQUEUES into the trusted-side journal
 *   first, so even a quit mid-upload is retried by the next 启动补传
 *   (syncPending) and the before-quit drain.
 * - 冲突绝不静默覆盖: every publish carries the pc revision we last saw —
 *   and, when no revision is known, the PRE-CHANGE checksum the trusted side
 *   validates against the server's current bytes (a stale local copy
 *   conflicts instead of overwriting, review R3 #2); a
 *   `pc_revision_conflict` becomes the structured THREE-OPTION card (保留我的
 *   并合并 / 用新版本 / 看看差别), never a silent overwrite.
 * - 「保留我的并合并」: pull the latest version, then put MY edits back on
 *   top — markdown runs the line-based three-way merge (conflict hunks keep
 *   mine and are listed; >256KB off the main thread via a Worker), office
 *   replays the recorded change-set ops — and publishes as a new version.
 *
 * The engine lives at module level (the same discipline as useAutoSave):
 * timers and publishes keep running after a tab unmounts. All timing rides
 * the registry's clock seam. Publishing goes through the trusted-side
 * `file:edit { op: 'syncPending' }` targeted publish so the journal, the
 * CAS mapping and the local-registry version bump all stay on the trusted
 * side of the bridge.
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type {
  FileEditRequest,
  FileEditResponse,
  FileEditOp,
  FileWriteTextResult,
  PcFetchProjectFileOutput,
} from '@polo-ai/shared/protocol'
import type { FileEditorFormat } from './file-selection'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorUploadReason } from './fileEditorRegistry'
import { runThreeWayMerge } from './merge-three-way-client'

/** Plan §5: 停手约 30 秒上传 (the self-save debounce). */
export const SELF_SAVE_PUBLISH_DEBOUNCE_MS = 30_000
/** 「已更新」 badge lingers this long after a clean auto-rebind. */
export const UPDATED_FLASH_MS = 10_000
/** The startup journal retry dedupes within this window. */
export const STARTUP_SYNC_DEDUPE_MS = 60_000

/** The pc identity a project-file mount carries (useFileEditor's project + workspace). */
export interface ProjectFileSyncIdentity {
  workspaceId: string
  productSpaceId: string
  projectId: string
  assetId: string
  /** The area conversation (the pc fetch flow's project binding). */
  sessionId?: string
}

/** What the file tab's version recheck learns from `pcGetAsset` (U13). */
export interface ServerAssetKnowledge {
  revision: number
  version: number
  /** The published bytes' sha256 — dedupes a publish that would no-op. */
  checksumSha256?: string | null
}

export interface ProjectFileSyncConflictState {
  reportedAt: number
  /** The 409's current revision (absent when the annex was stripped). */
  currentRevision?: number
}

/** A newer server version spotted while THIS file still has unwritten edits
 * — the assistant-version three-option (Q4-A), surfaced by the tab recheck. */
export interface ProjectFileSyncIncomingState {
  reportedAt: number
  version: number
  revision?: number
}

/** The 「看看差别」 payload the diff panel renders from. */
export interface ProjectFileSyncDiffState {
  openedAt: number
  /** markdown/text: the unified diff body for LazyMarkdownDiffBlock. */
  diffText?: string
  /** office: the change-record listing (改动记录清单). */
  recordCount?: number
}

export interface ProjectFileSyncSnapshot {
  realPath: string
  /** A live editor host mounts this file. */
  hosted: boolean
  hasProject: boolean
  /** 并入项 B: a publish is in flight (the lease renew condition). */
  uploadPending: boolean
  /** Publish outcome for the header chip: idle=synced, failed=「未同步到项目 · 重试」. */
  phase: 'idle' | 'uploading' | 'failed' | 'merging'
  lastError: string | null
  /** CAS conflict — the remote-update three-option card. */
  conflict: ProjectFileSyncConflictState | null
  /** A newer server version + unwritten local edits — the assistant-version card. */
  incoming: ProjectFileSyncIncomingState | null
  /** 「已更新」 badge (epoch ms it appeared). */
  updatedFlashAt: number | null
  /** The open 「看看差别」 view (null = closed). */
  diff: ProjectFileSyncDiffState | null
}

interface ProjectFileSyncEntry {
  realPath: string
  hosted: boolean
  project: ProjectFileSyncIdentity | null
  /** The pc revision (CAS token) and content version we last saw. */
  knownRevision: number | null
  knownVersion: number | null
  knownServerChecksum: string | null | undefined
  /** The disk rev (sha256) at the last successful publish. */
  lastPublishedRev: string | null
  /** The content at the last known server state — the markdown merge base. */
  baseContent: string | null
  /** Whether a publish is in flight (single writer per file). */
  publishing: boolean
  phase: ProjectFileSyncSnapshot['phase']
  lastError: string | null
  conflict: ProjectFileSyncConflictState | null
  incoming: ProjectFileSyncIncomingState | null
  updatedFlashAt: number | null
  diff: ProjectFileSyncDiffState | null
  timers: { debounce: unknown; updatedFlash: unknown }
  /** Bumped on every resolved sync action — the tab recheck re-aligns. */
  actionSeq: number
  snapshot: ProjectFileSyncSnapshot | null
}

/* ------------------------------------------------------------------ */
/* Bridges (window.electronAPI in production; seams for tests)         */
/* ------------------------------------------------------------------ */

export interface ProjectFileSyncBridge {
  fileEdit(request: FileEditRequest): Promise<FileEditResponse>
  pcGetAsset(input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    assetId: string
    includeEditLease?: true
  }): Promise<{ asset?: { revision?: number; currentVersion?: number; current?: { version?: number; checksumSha256?: string | null } } }>
  pcFetchProjectFile(input: {
    workspaceId: string
    productSpaceId: string
    projectId: string
    sessionId?: string
    assetId: string
    offlineFallback?: boolean
    largeFileConfirmed?: boolean
  }): Promise<PcFetchProjectFileOutput>
  fileWriteText(input: {
    path: string
    content: string
    baseRev?: string
    eol?: 'lf' | 'crlf'
    bom?: boolean
    reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
    origin?: { kind: 'user' | 'assistant'; toolUseId?: string }
  }): Promise<FileWriteTextResult>
}

let bridgeForTests: ProjectFileSyncBridge | null = null

/** Swap the bridge in tests; null restores window.electronAPI. */
export function setProjectFileSyncBridgeForTests(bridge: ProjectFileSyncBridge | null): void {
  bridgeForTests = bridge
}

function syncBridge(): ProjectFileSyncBridge {
  if (bridgeForTests) return bridgeForTests
  const api = (window as unknown as { electronAPI?: unknown }).electronAPI as
    | (Partial<ProjectFileSyncBridge> & Record<string, unknown>)
    | undefined
  if (!api || typeof api.fileEdit !== 'function' || typeof api.pcGetAsset !== 'function' || typeof api.pcFetchProjectFile !== 'function' || typeof api.fileWriteText !== 'function') {
    throw new Error('file-editor: electronAPI sync surface is unavailable')
  }
  return api as ProjectFileSyncBridge
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

const entries = new Map<string, ProjectFileSyncEntry>()
const listeners = new Map<string, Set<() => void>>()

function newEntry(realPath: string): ProjectFileSyncEntry {
  return {
    realPath,
    hosted: false,
    project: null,
    knownRevision: null,
    knownVersion: null,
    knownServerChecksum: undefined,
    lastPublishedRev: null,
    baseContent: null,
    publishing: false,
    phase: 'idle',
    lastError: null,
    conflict: null,
    incoming: null,
    updatedFlashAt: null,
    diff: null,
    timers: { debounce: null, updatedFlash: null },
    actionSeq: 0,
    snapshot: null,
  }
}

function ensureEntry(realPath: string): ProjectFileSyncEntry {
  let entry = entries.get(realPath)
  if (!entry) {
    entry = newEntry(realPath)
    entries.set(realPath, entry)
  }
  return entry
}

function buildSnapshot(entry: ProjectFileSyncEntry): ProjectFileSyncSnapshot {
  return {
    realPath: entry.realPath,
    hosted: entry.hosted,
    hasProject: entry.project !== null,
    uploadPending: entry.publishing,
    phase: entry.phase,
    lastError: entry.lastError,
    conflict: entry.conflict,
    incoming: entry.incoming,
    updatedFlashAt: entry.updatedFlashAt,
    diff: entry.diff,
  }
}

function emit(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry) return
  entry.snapshot = buildSnapshot(entry)
  const set = listeners.get(realPath)
  if (set) for (const listener of [...set]) listener()
}

function patchEntry(realPath: string, patch: Partial<ProjectFileSyncEntry>): void {
  const entry = ensureEntry(realPath)
  Object.assign(entry, patch)
  emit(realPath)
}

function clearEntryTimers(entry: ProjectFileSyncEntry): void {
  fileEditorRegistry.engineTimerClear(entry.timers.debounce)
  fileEditorRegistry.engineTimerClear(entry.timers.updatedFlash)
  entry.timers.debounce = null
  entry.timers.updatedFlash = null
}

export function subscribe(realPath: string, listener: () => void): () => void {
  let set = listeners.get(realPath)
  if (!set) {
    set = new Set()
    listeners.set(realPath, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(realPath)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(realPath)
  }
}

export function getSnapshot(realPath: string): ProjectFileSyncSnapshot | null {
  const entry = entries.get(realPath)
  if (!entry) return null
  if (!entry.snapshot) entry.snapshot = buildSnapshot(entry)
  return entry.snapshot
}

/** React binding — mirrors the sync store into a component. */
export function useProjectFileSyncState(realPath: string | null): ProjectFileSyncSnapshot | null {
  const subscribeFn = useCallback(
    (onChange: () => void) => (realPath ? subscribe(realPath, onChange) : () => {}),
    [realPath],
  )
  const getSnapshotFn = useCallback(
    () => (realPath ? getSnapshot(realPath) : null),
    [realPath],
  )
  return useSyncExternalStore(subscribeFn, getSnapshotFn, getSnapshotFn)
}

/* ------------------------------------------------------------------ */
/* Attach / detach (the hook's mount lifecycle)                        */
/* ------------------------------------------------------------------ */

/**
 * Bind the pc identity for this file (the mount knows it; the tab recheck
 * keeps it fresh). The merge base seeds from the CURRENT clean baseline —
 * the content the server last confirmed — and advances on every publish.
 */
export function attachProjectFileSync(realPath: string, project: ProjectFileSyncIdentity): void {
  const entry = ensureEntry(realPath)
  const wasDetached = !entry.hosted
  entry.project = project
  entry.hosted = true
  if (wasDetached || entry.baseContent === null) {
    const snapshot = fileEditorRegistry.getSnapshot(realPath)
    const baseline = fileEditorRegistry.getWrittenBaseline(realPath)
    // Seed the merge base only while the file is CLEAN (dirty content is a
    // change ON TOP of the base — seeding it would lose the ancestor).
    if (baseline && snapshot && !snapshot.hasUnwrittenChanges) {
      entry.baseContent = baseline.content
    }
  }
  emit(realPath)
}

export function detachProjectFileSyncHost(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry) return
  entry.hosted = false
  emit(realPath)
  // 离开文件 → 立即上传 (fire-and-forget; the journal keeps it if we quit).
  if (entry.project) void publishEntry(realPath, 'self-save')
}

/** The tab recheck's fresh asset knowledge (revision / version / checksum). */
export function noteServerAsset(realPath: string, knowledge: ServerAssetKnowledge): void {
  const entry = entries.get(realPath)
  if (!entry) return
  entry.knownRevision = knowledge.revision
  entry.knownVersion = knowledge.version
  entry.knownServerChecksum = knowledge.checksumSha256
  emit(realPath)
}

/**
 * The server checksum THIS copy last CONFIRMED (the previous recheck's read;
 * null before the first). R3 review fix (D1 只修一半): runRecheck captures it
 * BEFORE `noteServerAsset` refreshes the knowledge — the never-published
 * dirty comparison must judge 「本地字节 vs 我确认过的服务器版本」, not
 * 「本地字节 vs 刚在服务器上出现的新版本」. Against the refreshed checksum
 * every clean viewer copy (B 端收不到 file_edit_result，lastPublishedRev 恒
 * null) read dirty the moment anyone else published — the three-option fired
 * instead of the silent 换新.
 */
export function confirmedServerChecksumOf(realPath: string): string | null {
  return entries.get(realPath)?.knownServerChecksum ?? null
}

/**
 * D1 (staging acceptance): the assistant's own `edit_file_at` turn WROTE AND
 * PUBLISHED these bytes from the trusted side — the `file_edit_result`
 * event's `rev` is the checksum of v(N+1), which the server now holds. The
 * renderer must adopt it as PUBLISH knowledge: without it the entry's
 * `lastPublishedRev` stays at the renderer's own last publish while the
 * registry's `lastWrittenRev` moves to the new rev, so
 * `hasUnpublishedLocalWrite` reads dirty forever and every 60s recheck
 * raises the 「文件有新版本」 three-option against the assistant's OWN
 * upload (应静默换新 + 「已更新」). It also dedupes the ai-edit publish the
 * applied event arms (the publish finds lastPublishedRev == disk rev and
 * returns clean — no spurious CAS round against our own bytes).
 *
 * Project-file entries only; session-events filters applied/partial and
 * forked writes before calling. A missing/empty rev keeps the old knowledge
 * (nothing can be asserted about the server bytes).
 */
export function noteAssistantEditApplied(realPath: string, rev: string | null | undefined): void {
  const entry = entries.get(realPath)
  if (!entry?.project) return
  if (typeof rev !== 'string' || rev.length === 0) return
  patchEntry(realPath, { lastPublishedRev: rev })
}

/** 「已更新」 badge — armed by the tab recheck's clean auto-rebind. */
export function noteUpdatedFlash(realPath: string): void {
  const entry = ensureEntry(realPath)
  fileEditorRegistry.engineTimerClear(entry.timers.updatedFlash)
  entry.updatedFlashAt = fileEditorRegistry.engineNow()
  entry.timers.updatedFlash = fileEditorRegistry.engineTimerSet(() => {
    entry.timers.updatedFlash = null
    patchEntry(realPath, { updatedFlashAt: null })
  }, UPDATED_FLASH_MS)
  emit(realPath)
}

/** A newer server version arrived while the local file has unwritten edits —
 * the tab recheck calls this instead of overwriting the copy. */
export function noteIncomingVersion(realPath: string, incoming: { version: number; revision?: number }): void {
  ensureEntry(realPath)
  patchEntry(realPath, {
    incoming: { reportedAt: fileEditorRegistry.engineNow(), version: incoming.version, ...(incoming.revision !== undefined ? { revision: incoming.revision } : {}) },
  })
}

export function clearIncomingVersion(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || !entry.incoming) return
  patchEntry(realPath, { incoming: null })
}

export function clearPublishConflict(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || !entry.conflict) return
  patchEntry(realPath, { conflict: null, phase: 'idle', lastError: null })
}

export function closeDiffView(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || !entry.diff) return
  patchEntry(realPath, { diff: null })
}

/** The resolved-sync-action counter — the tab recheck watches it to
 * re-align its bound version after a merge / use-theirs resolution. */
export function actionSeqOf(realPath: string): number {
  return entries.get(realPath)?.actionSeq ?? 0
}

/**
 * P1-9: whether the local copy carries bytes the SERVER has not confirmed —
 * a self-save inside the 30s debounce window, a publish that keeps failing,
 * or a write this renderer never published (e.g. after a restart the journal
 * is still pending). The tab recheck adds this to its dirty guard:
 * re-fetching a newer version must not overwrite locally-written-but-
 * unpublished content (it raises the three-option instead — the decision is
 * the user's, never a silent discard).
 */
export function hasUnpublishedLocalWrite(realPath: string, confirmedServerChecksum?: string | null): boolean {
  const entry = entries.get(realPath)
  if (!entry?.project) return false
  if (entry.conflict || entry.incoming) return true // a decision owns the file
  if (entry.phase === 'failed') return true
  const writtenRev = fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null
  if (writtenRev === null) return false
  if (entry.lastPublishedRev !== null && writtenRev !== entry.lastPublishedRev) return true
  // No publish knowledge yet (never published from here — B 端 viewers and
  // pre-first-publish copies): compare the disk rev against the server
  // checksum THIS COPY last confirmed — the recheck passes its PRE-read
  // knowledge (R3 review fix). Omitted (other callers) falls back to the
  // last-known server checksum as before. A copy that never confirmed a
  // server checksum (first recheck) asserts nothing: its bytes came from the
  // server, so there is no local-write evidence. With publish knowledge ON
  // FILE the branch above is authoritative — the stale confirmed checksum
  // must not re-judge bytes the publish already accounted for.
  if (entry.lastPublishedRev === null) {
    const confirmed = confirmedServerChecksum !== undefined ? confirmedServerChecksum : entry.knownServerChecksum
    if (confirmed && writtenRev !== confirmed) return true
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Publish engine                                                      */
/* ------------------------------------------------------------------ */

/** The disk rev right now (describe streams the hash; null when missing). */
async function currentDiskRev(realPath: string): Promise<string | null> {
  const response = await syncBridge().fileEdit({ op: 'describe', path: realPath })
  if (response.op !== 'describe') return null
  return response.result.rev
}

/**
 * One publish attempt for the file's CURRENT DISK bytes. Carries the CAS
 * revision (never publishes blind); a `pc_revision_conflict` lands as the
 * structured conflict for the three-option card. `force` skips the
 * dirty-for-publish dedupe (the merge flow already swapped the bytes).
 */
export async function publishEntry(
  realPath: string,
  reason: FileEditorUploadReason | 'self-save',
  options: { force?: boolean } = {},
): Promise<'published' | 'conflict' | 'failed' | 'clean'> {
  const entry = entries.get(realPath)
  if (!entry?.project) return 'clean'
  if (entry.publishing) return 'clean' // single in-flight publish per file
  if (entry.conflict || entry.incoming) return 'clean' // a decision owns the file

  let diskRev: string | null
  try {
    diskRev = await currentDiskRev(realPath)
  } catch {
    diskRev = null
  }
  if (!diskRev) return 'clean'
  if (!options.force && entry.lastPublishedRev === diskRev) return 'clean'

  // Review R3 #2: the publish's PRE-CHANGE checksum — the server state THIS
  // content chain was built on (the tab recheck's last knowledge, else the
  // disk rev at the last successful publish, else the registry's clean
  // baseline). Computed BEFORE any fresh probe: a freshly fetched revision
  // must never become the CAS token — that comparison is vacuous and a
  // stale local copy would publish straight over a colleague's newer
  // version. The trusted side validates the baseline against the server's
  // CURRENT checksum when no revision rides along (mismatch → conflict,
  // three-option).
  const baselineChecksum = entry.knownServerChecksum
    ?? entry.lastPublishedRev
    ?? fileEditorRegistry.getWrittenBaseline(realPath)?.rev
    ?? null

  // CAS knowledge: the tab recheck keeps it fresh; otherwise ONE pcGetAsset
  // probe learns the version + a dedupe checksum for THIS attempt. Its
  // revision/checksum are NEVER adopted as CAS/baseline knowledge (they
  // would launder a stale copy into a "current" verdict).
  let revision = entry.knownRevision
  let serverChecksum = entry.knownServerChecksum
  if (revision === null) {
    try {
      const detail = await syncBridge().pcGetAsset({ ...entry.project })
      const version = detail?.asset?.current?.version ?? detail?.asset?.currentVersion
      if (typeof version === 'number' && version >= 1) {
        patchEntry(realPath, { knownVersion: version })
      }
      serverChecksum = detail?.asset?.current?.checksumSha256
    } catch (error) {
      patchEntry(realPath, {
        phase: 'failed',
        lastError: error instanceof Error ? error.message : String(error),
      })
      return 'failed'
    }
  }

  // Already published: the server copy's bytes ARE our bytes — no version.
  if (serverChecksum && serverChecksum === diskRev) {
    patchEntry(realPath, { lastPublishedRev: diskRev, phase: 'idle', lastError: null })
    return 'clean'
  }

  patchEntry(realPath, { publishing: true, phase: 'uploading', lastError: null })
  try {
    const response = await syncBridge().fileEdit({
      op: 'syncPending',
      path: realPath,
      productSpaceId: entry.project.productSpaceId,
      projectId: entry.project.projectId,
      assetId: entry.project.assetId,
      ...(revision !== null ? { expectedRevision: revision } : {}),
      ...(baselineChecksum !== null ? { baselineChecksumSha256: baselineChecksum } : {}),
    })
    if (response.op !== 'syncPending') {
      patchEntry(realPath, { publishing: false, phase: 'failed', lastError: 'unexpected syncPending response' })
      return 'failed'
    }
    const outcome = response.result.result
    if (outcome?.status === 'published') {
      patchEntry(realPath, {
        publishing: false,
        phase: 'idle',
        lastError: null,
        lastPublishedRev: diskRev,
        knownVersion: outcome.version > 0 ? outcome.version : entry.knownVersion,
        ...(outcome.revision !== undefined ? { knownRevision: outcome.revision } : {}),
        // P1-9: the server's latest bytes ARE these bytes now — keeps the
        // unpublished-content probe exact until the next recheck refreshes it.
        knownServerChecksum: diskRev,
        actionSeq: entry.actionSeq + 1,
      })
      return 'published'
    }
    if (outcome?.status === 'conflict') {
      // pc_revision_conflict — structured; the renderer owns the decision.
      patchEntry(realPath, {
        publishing: false,
        phase: 'failed',
        conflict: {
          reportedAt: fileEditorRegistry.engineNow(),
          ...(outcome.currentRevision !== undefined ? { currentRevision: outcome.currentRevision } : {}),
        },
        ...(outcome.currentRevision !== undefined ? { knownRevision: outcome.currentRevision } : {}),
      })
      return 'conflict'
    }
    // missing / retry — the journal entry stays queued (启动补传 retries).
    patchEntry(realPath, { publishing: false, phase: 'failed', lastError: outcome?.status ?? 'publish-failed' })
    return 'failed'
  } catch (error) {
    patchEntry(realPath, {
      publishing: false,
      phase: 'failed',
      lastError: error instanceof Error ? error.message : String(error),
    })
    return 'failed'
  }
}

/** (Re)arm the 30s self-save debounce; resets on every call (停手 semantics). */
export function scheduleSelfSavePublish(realPath: string): void {
  const entry = ensureEntry(realPath)
  if (!entry.project) return
  if (entry.conflict || entry.incoming) return
  fileEditorRegistry.engineTimerClear(entry.timers.debounce)
  entry.timers.debounce = fileEditorRegistry.engineTimerSet(() => {
    entry.timers.debounce = null
    void publishEntry(realPath, 'self-save')
  }, SELF_SAVE_PUBLISH_DEBOUNCE_MS)
}

/** Immediate publish (assistant edit / undo / restore / merge / leave). */
export function publishNow(realPath: string, reason: FileEditorUploadReason | 'self-save'): void {
  const entry = ensureEntry(realPath)
  if (!entry.project) return
  fileEditorRegistry.engineTimerClear(entry.timers.debounce)
  entry.timers.debounce = null
  void publishEntry(realPath, reason)
}

/* ------------------------------------------------------------------ */
/* Startup journal retry + pagehide flush                              */
/* ------------------------------------------------------------------ */

let startupSyncedAt: number | null = null

/** 启动补传: retry the pending-upload journal once per session. */
export function syncStartupPending(): void {
  const now = fileEditorRegistry.engineNow()
  if (startupSyncedAt !== null && now - startupSyncedAt < STARTUP_SYNC_DEDUPE_MS) return
  startupSyncedAt = now
  void (async () => {
    try {
      const response = await syncBridge().fileEdit({ op: 'syncPending' })
      if (response.op !== 'syncPending') return
      for (const conflict of response.result.conflicts ?? []) {
        const conflictPath = conflict.realPath
        if (!conflictPath) continue
        const entry = entries.get(conflictPath)
        if (!entry?.project) continue
        patchEntry(conflictPath, {
          phase: 'failed',
          conflict: {
            reportedAt: fileEditorRegistry.engineNow(),
            ...(conflict.currentRevision !== undefined ? { currentRevision: conflict.currentRevision } : {}),
          },
          ...(conflict.currentRevision !== undefined ? { knownRevision: conflict.currentRevision } : {}),
        })
      }
    } catch {
      // The journal survives; the next sync retries (启动补传 semantics).
    }
  })()
}

/**
 * pagehide / quit flush: publish every project file with unpublished
 * content. Each publish enqueues into the trusted journal BEFORE the upload,
 * so even a quit that cuts the upload short is retried by the next launch.
 */
export function flushAllProjectFileSyncs(): Promise<void> {
  const promises: Array<Promise<unknown>> = []
  for (const [realPath, entry] of entries) {
    if (!entry.project) continue
    if (entry.conflict || entry.incoming) continue
    fileEditorRegistry.engineTimerClear(entry.timers.debounce)
    entry.timers.debounce = null
    promises.push(publishEntry(realPath, 'self-save', { force: true }).catch(() => { /* the journal keeps it */ }))
  }
  return Promise.all(promises).then(() => undefined)
}

/** Renderer pagehide wiring — idempotent, one listener per renderer. */
let pagehideWired = false
export function ensureProjectFileSyncPagehideFlush(): () => void {
  if (pagehideWired) return () => {}
  pagehideWired = true
  const onPageHide = () => { void flushAllProjectFileSyncs() }
  window.addEventListener('pagehide', onPageHide)
  return () => {
    pagehideWired = false
    window.removeEventListener('pagehide', onPageHide)
  }
}

/* ------------------------------------------------------------------ */
/* Conflict resolutions (the three-option cards' actions)              */
/* ------------------------------------------------------------------ */

export type ConflictResolutionResult =
  | { status: 'published'; version?: number }
  | { status: 'failed'; reason: 'fetch-failed' | 'needs-confirm' | 'read-failed' | 'write-failed' | 'publish-failed' }

async function fetchLatestVersion(project: ProjectFileSyncIdentity): Promise<PcFetchProjectFileOutput> {
  return syncBridge().pcFetchProjectFile({
    workspaceId: project.workspaceId,
    productSpaceId: project.productSpaceId,
    projectId: project.projectId,
    ...(project.sessionId ? { sessionId: project.sessionId } : {}),
    assetId: project.assetId,
    offlineFallback: false,
  })
}

function isTextFormat(format: FileEditorFormat): boolean {
  return format === 'markdown' || format === 'text'
}

/** Rebuild the replayable applyEdits ops from the active change-set records
 * (before→after carries the anchor payload; truncated records cannot be
 * replayed faithfully and are skipped). */
function rebuildOpsFromChangeSets(realPath: string): FileEditOp[] {
  const sets = fileEditorRegistry.getSnapshot(realPath)?.changeSets ?? []
  const edits: FileEditOp[] = []
  for (const set of sets) {
    for (const record of set.records) {
      if (set.undoneIds.includes(record.id)) continue
      if (record.truncated) continue
      if (record.op === 'replace-text') {
        edits.push({ anchor: record.anchor, find: record.before, set: { text: record.after } })
      } else if (record.op === 'set-style') {
        const style = record.styleAfter ?? {}
        edits.push({
          anchor: record.anchor,
          ...(record.before ? { find: record.before } : {}),
          set: {
            ...(style.bold !== undefined ? { bold: style.bold } : {}),
            ...(style.fontSize !== undefined ? { fontSize: style.fontSize } : {}),
            ...(style.color !== undefined ? { color: style.color } : {}),
          },
        })
      } else {
        edits.push({ anchor: record.anchor, set: { value: record.after } })
      }
    }
  }
  return edits
}

/**
 * 保留我的并合并 — pull the latest version, then put MY edits back on top as
 * a new version (Plan: 拉最新版本后把我的编辑作为新版本再发).
 * markdown/text: the line-based three-way merge (conflict hunks keep mine,
 * >256KB on a Worker); office: replay the recorded change-set ops.
 */
export async function resolveConflictKeepMineAndMerge(
  realPath: string,
  format: FileEditorFormat,
): Promise<ConflictResolutionResult> {
  const entry = entries.get(realPath)
  if (!entry?.project) return { status: 'failed', reason: 'fetch-failed' }
  const project = entry.project
  patchEntry(realPath, { phase: 'merging', lastError: null })
  try {
    // ① Pull the latest — the local copy is overwritten; mine lives in the
    // registry (pendingContent / baseline) and the merge base in the entry.
    let fetched: PcFetchProjectFileOutput
    try {
      fetched = await fetchLatestVersion(project)
    } catch {
      patchEntry(realPath, { phase: 'failed', lastError: 'fetch-failed' })
      return { status: 'failed', reason: 'fetch-failed' }
    }
    if ('needsConfirm' in fetched) {
      patchEntry(realPath, { phase: 'failed', lastError: 'needs-confirm' })
      return { status: 'failed', reason: 'needs-confirm' }
    }
    void fetched

    if (isTextFormat(format)) {
      const mine = fileEditorRegistry.getPendingContent(realPath)
        ?? fileEditorRegistry.getWrittenBaseline(realPath)?.content
        ?? null
      if (mine === null) {
        patchEntry(realPath, { phase: 'failed', lastError: 'read-failed' })
        return { status: 'failed', reason: 'read-failed' }
      }
      // ② theirs (the freshly fetched copy) + base → three-way merge.
      const read = await syncBridge().fileEdit({ op: 'readText', path: realPath })
      if (read.op !== 'readText' || read.result.status !== 'ok') {
        patchEntry(realPath, { phase: 'failed', lastError: 'read-failed' })
        return { status: 'failed', reason: 'read-failed' }
      }
      const theirs = read.result.content
      const base = entry.baseContent ?? theirs
      const merged = await runThreeWayMerge(base, mine, theirs)
      const mergedContent = merged.status === 'merged' ? merged.content : mine
      // ③ Write the merged content back (CAS against theirs' bytes) — the
      // registry baseline adopts it so the editor face re-seeds cleanly.
      const sessionId = fileEditorRegistry.getSessionId(realPath) ?? undefined
      const write = await syncBridge().fileWriteText({
        path: realPath,
        content: mergedContent,
        baseRev: read.result.rev,
        eol: read.result.eol,
        bom: read.result.bom,
        reason: 'merge',
        origin: { kind: 'user' },
        ...(sessionId ? { sessionId } : {}),
      })
      if (write.status !== 'written') {
        patchEntry(realPath, { phase: 'failed', lastError: 'write-failed' })
        return { status: 'failed', reason: 'write-failed' }
      }
      fileEditorRegistry.resyncWrittenBaseline(realPath, {
        content: mergedContent,
        rev: write.rev,
        eol: read.result.eol,
        bom: read.result.bom,
      })
      patchEntry(realPath, {
        conflict: null,
        incoming: null,
        baseContent: mergedContent,
        phase: 'idle',
        lastError: null,
        actionSeq: entry.actionSeq + 1,
      })
      // The viewers/editors re-read the merged bytes on the bump.
      fileEditorRegistry.bumpContentRevision(realPath, 'merge')
      const published = await publishEntry(realPath, 'merge', { force: true })
      return published === 'published' ? { status: 'published' } : { status: 'failed', reason: 'publish-failed' }
    }

    // Office: replay the recorded ops on the fetched latest. P2: the replay
    // RESULT is checked — anything short of applied/partial (the engine
    // refused, the anchors no longer match, io error) must NOT publish, or
    // 「保留我的并合并」 silently degrades to 「用新版本」. The conflict card
    // stays up with the failure line so the user can pick another option.
    const edits = rebuildOpsFromChangeSets(realPath)
    if (edits.length > 0) {
      let replay: 'ok' | 'failed' = 'failed'
      try {
        const response = await syncBridge().fileEdit({
          op: 'applyEdits',
          path: realPath,
          edits,
          reason: 'merge',
          origin: { kind: 'user' },
        })
        if (response.op === 'applyEdits') {
          const status = (response.result as { status?: string }).status
          replay = status === 'applied' || status === 'partial' ? 'ok' : 'failed'
        }
      } catch {
        replay = 'failed'
      }
      if (replay === 'failed') {
        patchEntry(realPath, { phase: 'failed', lastError: 'replay-failed' })
        return { status: 'failed', reason: 'publish-failed' }
      }
    }
    const rev = await currentDiskRev(realPath)
    patchEntry(realPath, {
      conflict: null,
      incoming: null,
      phase: 'idle',
      lastError: null,
      ...(rev ? { lastPublishedRev: rev } : {}),
      actionSeq: entry.actionSeq + 1,
    })
    fileEditorRegistry.bumpContentRevision(realPath, 'merge')
    const published = await publishEntry(realPath, 'merge', { force: true })
    return published === 'published' ? { status: 'published' } : { status: 'failed', reason: 'publish-failed' }
  } finally {
    emit(realPath)
  }
}

/** 用新版本 — drop the local (unwritten) edits and take the fetched latest. */
export async function resolveConflictUseNewVersion(
  realPath: string,
  format: FileEditorFormat,
): Promise<ConflictResolutionResult> {
  const entry = entries.get(realPath)
  if (!entry?.project) return { status: 'failed', reason: 'fetch-failed' }
  try {
    const fetched = await fetchLatestVersion(entry.project)
    if ('needsConfirm' in fetched) {
      patchEntry(realPath, { phase: 'failed', lastError: 'needs-confirm' })
      return { status: 'failed', reason: 'needs-confirm' }
    }
  } catch {
    patchEntry(realPath, { phase: 'failed', lastError: 'fetch-failed' })
    return { status: 'failed', reason: 'fetch-failed' }
  }
  if (isTextFormat(format)) {
    // The editor may hold unwritten content — adopt the disk truth (theirs)
    // as the clean baseline so the face re-seeds from the fetched version.
    const read = await syncBridge().fileEdit({ op: 'readText', path: realPath })
    if (read.op === 'readText' && read.result.status === 'ok') {
      fileEditorRegistry.resyncWrittenBaseline(realPath, {
        content: read.result.content,
        rev: read.result.rev,
        eol: read.result.eol,
        bom: read.result.bom,
      })
    }
  }
  const rev = await currentDiskRev(realPath)
  patchEntry(realPath, {
    conflict: null,
    incoming: null,
    phase: 'idle',
    lastError: null,
    ...(rev ? { lastPublishedRev: rev, ...(isTextFormat(format) && fileEditorRegistry.getWrittenBaseline(realPath) ? { baseContent: fileEditorRegistry.getWrittenBaseline(realPath)?.content ?? null } : {}) } : {}),
    actionSeq: (entries.get(realPath)?.actionSeq ?? 0) + 1,
  })
  // The viewers/editors re-read the fetched bytes (page/scroll ride the
  // viewer-state bucket — POO-449).
  fileEditorRegistry.bumpContentRevision(realPath, 'merge')
  return { status: 'published' }
}

/** 看看差别 — markdown shows the unified diff; office shows the record list. */
export async function openConflictDiff(
  realPath: string,
  format: FileEditorFormat,
): Promise<ConflictResolutionResult> {
  const entry = entries.get(realPath)
  if (!entry?.project) return { status: 'failed', reason: 'fetch-failed' }
  if (!isTextFormat(format)) {
    const records = fileEditorRegistry.getSnapshot(realPath)?.changeSets
      .flatMap((set) => set.records.filter((record) => !set.undoneIds.includes(record.id)))
      ?? []
    patchEntry(realPath, {
      diff: { openedAt: fileEditorRegistry.engineNow(), recordCount: records.length },
    })
    return { status: 'published' }
  }
  // markdown/text: fetch theirs, read it, put mine back — the LOCAL copy
  // ends this flow byte-identical to what the user was editing.
  const mine = fileEditorRegistry.getPendingContent(realPath)
    ?? fileEditorRegistry.getWrittenBaseline(realPath)?.content
    ?? null
  if (mine === null) return { status: 'failed', reason: 'read-failed' }
  try {
    const fetched = await fetchLatestVersion(entry.project)
    if ('needsConfirm' in fetched) return { status: 'failed', reason: 'needs-confirm' }
    const read = await syncBridge().fileEdit({ op: 'readText', path: realPath })
    if (read.op !== 'readText' || read.result.status !== 'ok') return { status: 'failed', reason: 'read-failed' }
    const theirs = read.result.content
    const meta = fileEditorRegistry.getWriteMeta(realPath)
    const writeBack = await syncBridge().fileWriteText({
      path: realPath,
      content: mine,
      baseRev: read.result.rev,
      eol: meta.eol,
      bom: meta.bom,
      reason: 'merge',
      origin: { kind: 'user' },
    })
    if (writeBack.status !== 'written') return { status: 'failed', reason: 'write-failed' }
    // subpath import: the utils barrel drags node:fs into the renderer
// graph (vite browser-externalizes it — see merge-three-way.worker.ts).
    const { buildUnifiedDiff } = await import('@polo-ai/shared/utils/merge-three-way')
    patchEntry(realPath, {
      diff: { openedAt: fileEditorRegistry.engineNow(), diffText: buildUnifiedDiff(theirs, mine) },
    })
    return { status: 'published' }
  } catch {
    return { status: 'failed', reason: 'fetch-failed' }
  }
}

/** 两份都留 (assistant-version variant) — fork MY content beside the file,
 * then the caller fetches theirs (the tab's fetchLatest). P2: the fork name
 * is numbered 「（我的版本 2）」… when it already exists — never a silent
 * overwrite of a previous copy. */
export async function keepBothVersions(realPath: string): Promise<{ forkPath: string | null; status: 'ok' | 'failed' }> {
  const entry = entries.get(realPath)
  if (!entry) return { forkPath: null, status: 'failed' }
  const mine = fileEditorRegistry.getPendingContent(realPath)
    ?? fileEditorRegistry.getWrittenBaseline(realPath)?.content
    ?? null
  if (mine === null) return { forkPath: null, status: 'failed' }
  const slash = realPath.replaceAll('\\', '/')
  const dot = slash.lastIndexOf('.')
  const stem = dot > slash.lastIndexOf('/') ? slash.slice(0, dot) : slash
  const ext = dot > slash.lastIndexOf('/') ? slash.slice(dot) : ''
  // The renderer cannot stat — the pipeline's describe answers existence for
  // each candidate (the same dedup discipline as the trusted forkPathFor).
  let forkPath: string | null = null
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? `${stem}（我的版本）${ext}` : `${stem}（我的版本 ${n}）${ext}`
    try {
      const described = await syncBridge().fileEdit({ op: 'describe', path: candidate })
      if (described.op === 'describe' && described.result.kind === 'missing') {
        forkPath = candidate
        break
      }
    } catch {
      return { forkPath: null, status: 'failed' }
    }
  }
  if (!forkPath) return { forkPath: null, status: 'failed' }
  const meta = fileEditorRegistry.getWriteMeta(realPath)
  const sessionId = fileEditorRegistry.getSessionId(realPath) ?? undefined
  try {
    const write = await syncBridge().fileWriteText({
      path: forkPath,
      content: mine,
      eol: meta.eol,
      bom: meta.bom,
      reason: 'merge',
      origin: { kind: 'user' },
      ...(sessionId ? { sessionId } : {}),
    })
    if (write.status !== 'written') return { forkPath: null, status: 'failed' }
    return { forkPath, status: 'ok' }
  } catch {
    return { forkPath: null, status: 'failed' }
  }
}

/* ------------------------------------------------------------------ */
/* The hook — triggers + reactive snapshot                             */
/* ------------------------------------------------------------------ */

export interface ProjectFileSyncController {
  snapshot: ProjectFileSyncSnapshot | null
  /** 保留我的并合并 / 用新版本 / 看看差别 (remote-update card). */
  keepMineAndMerge(): Promise<ConflictResolutionResult>
  useNewVersion(): Promise<ConflictResolutionResult>
  inspectDiff(): Promise<ConflictResolutionResult>
  /** assistant-version card actions. */
  keepBoth(): Promise<{ forkPath: string | null; status: 'ok' | 'failed' }>
  dismissIncoming(): void
  dismissConflict(): void
  closeDiff(): void
  /** 「未同步到项目 · 重试」 chip. */
  retrySync(): void
}

export function useProjectFileSync(input: {
  realPath: string
  format: FileEditorFormat
  project: { productSpaceId: string; projectId: string; assetId: string } | undefined
  workspaceId?: string | null
  sessionId?: string
}): ProjectFileSyncController {
  const { realPath, format, project, workspaceId, sessionId } = input
  const snapshot = useProjectFileSyncState(realPath)
  const registrySnapshot = useRegistrySnapshotLite(realPath)

  const identity = useMemo<ProjectFileSyncIdentity | null>(() => (
    project && workspaceId
      ? {
          workspaceId,
          productSpaceId: project.productSpaceId,
          projectId: project.projectId,
          assetId: project.assetId,
          ...(sessionId ? { sessionId } : {}),
        }
      : null
  ), [project, workspaceId, sessionId])

  // Attach on mount; DETACH flushes (离开文件 → 立即上传). The identity is
  // the only dependency — option object churn must not re-attach.
  const identityKey = identity ? `${identity.workspaceId}:${identity.productSpaceId}:${identity.projectId}:${identity.assetId}` : null
  const identityRef = useRef<ProjectFileSyncIdentity | null>(identity)
  identityRef.current = identity
  useEffect(() => {
    const current = identityRef.current
    if (!current) return
    attachProjectFileSync(realPath, current)
    syncStartupPending()
    const releasePagehide = ensureProjectFileSyncPagehideFlush()
    return () => {
      releasePagehide()
      detachProjectFileSyncHost(realPath)
    }
  }, [realPath, identityKey])

  // The registry drives the triggers: a save SETTLE (a new lastWrittenRev)
  // arms the 30s debounce; a reason-carrying contentRevision bump publishes
  // immediately. Unrelated emissions (flash timers, phase flips) re-arm
  // nothing.
  const prevRevisionRef = useRef<number | null>(null)
  const prevWrittenRevRef = useRef<string | null>(null)
  useEffect(() => {
    if (!identityKey) return
    const contentRevision = registrySnapshot?.contentRevision ?? 0
    const writtenRev = registrySnapshot?.lastWrittenRev ?? null
    const previousRevision = prevRevisionRef.current
    const previousWrittenRev = prevWrittenRevRef.current
    prevRevisionRef.current = contentRevision
    prevWrittenRevRef.current = writtenRev
    if (previousRevision === null) return
    if (contentRevision > previousRevision) {
      // P1-9: a reason-less bump means the bytes came from OUTSIDE our write
      // path (the auto-rebind fetched the server's own version) — nothing to
      // publish, the recheck flow re-aligns the version chip itself.
      const reason = fileEditorRegistry.getLastUploadReason(realPath)
      if (reason) publishNow(realPath, reason)
      return
    }
    // No bump — a self-save settle (the written rev moved) schedules the
    // debounced publish.
    if (writtenRev && writtenRev !== previousWrittenRev) {
      scheduleSelfSavePublish(realPath)
    }
  }, [identityKey, realPath, registrySnapshot])

  const keepMineAndMerge = useCallback(() => resolveConflictKeepMineAndMerge(realPath, format), [realPath, format])
  const useNewVersion = useCallback(() => resolveConflictUseNewVersion(realPath, format), [realPath, format])
  const inspectDiff = useCallback(() => openConflictDiff(realPath, format), [realPath, format])
  const keepBoth = useCallback(() => keepBothVersions(realPath), [realPath])
  const dismissIncoming = useCallback(() => clearIncomingVersion(realPath), [realPath])
  const dismissConflict = useCallback(() => clearPublishConflict(realPath), [realPath])
  const closeDiff = useCallback(() => closeDiffView(realPath), [realPath])
  const retrySync = useCallback(() => publishNow(realPath, 'self-save'), [realPath])

  return {
    snapshot,
    keepMineAndMerge,
    useNewVersion,
    inspectDiff,
    keepBoth,
    dismissIncoming,
    dismissConflict,
    closeDiff,
    retrySync,
  }
}

/** Registry subscription without pulling the whole useAutoSave surface. */
function useRegistrySnapshotLite(realPath: string): fileEditorRegistry.FileEditorRegistrySnapshot | null {
  const subscribeFn = useCallback(
    (onChange: () => void) => fileEditorRegistry.subscribe(realPath, onChange),
    [realPath],
  )
  const getSnapshotFn = useCallback(
    () => fileEditorRegistry.getSnapshot(realPath),
    [realPath],
  )
  return useSyncExternalStore(subscribeFn, getSnapshotFn, getSnapshotFn)
}

/* ------------------------------------------------------------------ */
/* Test seams                                                          */
/* ------------------------------------------------------------------ */

/** Drop every entry + timer (per-test isolation). */
export function __resetProjectFileSyncForTests(): void {
  for (const entry of entries.values()) clearEntryTimers(entry)
  entries.clear()
  listeners.clear()
  startupSyncedAt = null
  setProjectFileSyncBridgeForTests(null)
}
