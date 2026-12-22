/**
 * POO-450 (U13, mechanism 6): the PROJECT FILE sync controller.
 *
 * The local copy of a project file is edited IN PLACE; this controller
 * publishes each settled state as a NEW immutable version:
 *
 * - 自存去抖: a direct edit that the autosave engine wrote to disk (clean
 *   settle) waits ~30s of idle, then publishes (reason 'self-save', CAS
 *   expectedRevision). More edits reset the wait — one version per 停手.
 * - 立即上传: undos, restores and merges bump the registry contentRevision
 *   WITH a reason — those publish immediately. Assistant edits (ai-edit)
 *   bump for the viewer re-reads but NEVER publish from the renderer: the
 *   trusted side's own fire-and-forget publish already started before the
 *   applied event arrived (R4 G4 — racing it double-CASes the same bytes).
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
  /**
   * R5 H1-a: the checksum noteBoundCopyStamp stamped at BIND time — the
   * server SERVED these bytes. This field is the ONLY stamp the conservative
   * branch trusts: `knownServerChecksum` doubles as the tab recheck's rolling
   * knowledge (noteServerAsset overwrites it with every read), so a read must
   * never masquerade as a bind stamp there (the M1 leak — an unattached entry
   * adopted the next recheck's new-version read as its "confirmed checksum"
   * and auto-rebound over an unresolved three-option).
   */
  boundCopyChecksum: string | null
  /**
   * R5 H2 (S2): the disk bytes are an ASSISTANT edit the trusted side is
   * uploading right now (fire-and-forget + journal) — no renderer publish
   * path may CAS them. The journal is a single namespace (realPath+assetId
   * upsert): a renderer syncPending with the stale pre-edit revision
   * conflicts against our own bytes and OVERWRITES the trusted entry with a
   * poisoned stale one. Set by the applied ai-edit event intake; any
   * user-source write (self-save settle / undo / restore / merge / revert /
   * retry) flips it back; the server's confirmation (confirmServerBytes /
   * the H4 publish receipt) clears it.
   */
  assistantOwned: boolean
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
    boundCopyChecksum: null,
    assistantOwned: false,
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
  // R5 H2 (S2): assistant-owned bytes NEVER publish from the renderer — the
  // trusted side's own upload may still be in flight and a renderer
  // syncPending here would carry the stale pre-edit expectedRevision, conflict
  // against OUR OWN bytes and overwrite the trusted journal entry with a
  // poisoned stale one. Publish + retry stay the trusted side's job end to
  // end (a later user write clears the flag through scheduleSelfSavePublish /
  // publishNow before any renderer CAS resumes).
  if (entry.assistantOwned) return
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
 * F-B redesign (P0-2/P1-1/P1-2): publish knowledge advances ONLY on the
 * server's own confirmation. When a recheck's read answers a checksum EQUAL
 * to the registry's lastWrittenRev, the server now holds exactly these
 * bytes — record them as published. This replaces 783668d91's unconditional
 * adoption of the applied event's rev: the trusted publish is fire-and-
 * forget (a conflict only lands in the journal and never notifies the
 * renderer), so only the server's answer is authoritative. The assistant's
 * successful publish AND the startup journal retry both confirm through
 * here (their outcomes otherwise never reach the renderer) — P1-2's 假三选一
 * closes because the confirmed equality clears the conservative dirty
 * verdict. A stale `failed` phase clears too: with the server confirmed to
 * hold our bytes, the 「未同步到项目」 chip would be a lie. A STALE conflict
 * card clears too when the editor face carries nothing unwritten (R4 G5 —
 * the journal retry landed our bytes, the card's premise is gone); a card
 * over unwritten content stays (the user owns the decision).
 */
export function confirmServerBytes(realPath: string, serverChecksum: string | null | undefined): void {
  const entry = entries.get(realPath)
  if (!entry?.project) return
  if (typeof serverChecksum !== 'string' || serverChecksum.length === 0) return
  const writtenRev = fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null
  if (writtenRev === null || writtenRev !== serverChecksum) return
  if (entry.lastPublishedRev === writtenRev && entry.phase !== 'failed') return
  // R4 G5: a STALE conflict card outlives its premise when the journal retry
  // eventually lands the bytes — the card blocks both further publishes
  // (publishEntry's decision-owns-file guard) and the rebind dirty guard.
  // With the server CONFIRMED to hold exactly our bytes and the editor face
  // carrying nothing unwritten, clear it; with unwritten content the user's
  // decision stays up.
  //
  // R5 G5② 遗留观察（现状与去向，不改行为；R7 复审如实更正）：确认清卡并
  // 不删除可信侧 journal 里对应的条目，且条目并不会「补传成功后自行收敛」
  // ——服务器已持有我们字节的条目（陈旧 CAS token / 陈旧 baseline）每轮
  // 补传都会再次 pc_revision_conflict / baseline mismatch（不是成功发布，
  // removePendingUpload 永不触达），attempts 爬到 10 后被永久跳过，条目永
  // 远留在 journal（探针 r7g G1/G2 实证）。这是 R7 复审遗留清单第 1 条
  // 「journal 条目无退役路径」（既有 P2 记卡）：确认清卡只是把卡片的前提
  // 摘掉，条目本身的退役需要可信侧在补传前先比对服务器 checksum 的独立
  // 修复，不在本函数职责内。
  const cleanFace = !fileEditorRegistry.hasUnwrittenChanges(
    fileEditorRegistry.getWrittenBaseline(realPath)?.content ?? null,
    fileEditorRegistry.getPendingContent(realPath),
  )
  patchEntry(realPath, {
    lastPublishedRev: writtenRev,
    // R5 H2: the confirmation closes the assistant ownership — the trusted
    // upload landed, the bytes belong to the renderer's normal flow again.
    assistantOwned: false,
    ...(entry.phase === 'failed' ? { phase: 'idle' as const, lastError: null } : {}),
    ...(cleanFace && entry.conflict ? { conflict: null } : {}),
  })
}

/**
 * F-B (P0-2 主路径落点): the copy THIS renderer downloaded / re-verified in
 * THIS lifecycle gets its version's checksum stamped into the sync entry at
 * bind time — the server SERVED these bytes, so the stamp carries confirmed-
 * checksum semantics (`confirmedServerChecksumOf` reads it back while no
 * recheck has refreshed the knowledge yet). The recheck's 「首次复核+已落
 * 戳+相等 → clean 自动换新」 main path rides this stamp; copies WITHOUT one
 * (restored tabs after a restart, offline-fallback copies) take the
 * conservative dirty branch instead — 宁弹三选一不可静默覆盖. Creating the
 * entry is fine: a stamp on a not-yet-attached entry survives until the
 * editor host attaches.
 *
 * R5 H1-a: the stamp lands in its OWN field (`boundCopyChecksum`), never
 * only in `knownServerChecksum` — the latter is the recheck's rolling
 * knowledge and noteServerAsset overwrites it on every read; the
 * conservative verdict must not read that churn back as a bind stamp.
 */
export function noteBoundCopyStamp(realPath: string, info: { checksum: string; version?: number }): void {
  if (typeof info.checksum !== 'string' || info.checksum.length === 0) return
  ensureEntry(realPath)
  patchEntry(realPath, {
    knownServerChecksum: info.checksum,
    boundCopyChecksum: info.checksum,
    ...(typeof info.version === 'number' && info.version >= 1 ? { knownVersion: info.version } : {}),
  })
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
 * the tab recheck calls this instead of overwriting the copy. R7 I4: the
 * incoming card renders its failure line off `lastError` — a stale
 * 'trusted-publish-*' error from an earlier retry/conflict receipt would
 * show 「没有完成，可以换个选项再试」 under the NEW card before the user
 * has done anything, so raising the decision clears it. */
export function noteIncomingVersion(realPath: string, incoming: { version: number; revision?: number }): void {
  ensureEntry(realPath)
  patchEntry(realPath, {
    incoming: { reportedAt: fileEditorRegistry.engineNow(), version: incoming.version, ...(incoming.revision !== undefined ? { revision: incoming.revision } : {}) },
    lastError: null,
  })
}

export function clearIncomingVersion(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry || !entry.incoming) return
  patchEntry(realPath, { incoming: null })
}

/**
 * R5 H2 (S2): the session-events intake marks the applied/partial ai-edit
 * bytes assistant-owned. The entry is CREATED if absent so the ownership
 * survives the entry-creation timing (an event for a file whose tab is not
 * open must still protect the bytes once a tab attaches later). Fork events
 * never mark: they wrote a DIFFERENT file, the named file's bytes did not
 * move.
 */
export function markAssistantOwnedWrite(realPath: string): void {
  const entry = ensureEntry(realPath)
  if (entry.assistantOwned) return
  patchEntry(realPath, { assistantOwned: true })
}

/** R5 H2: a user-source write re-takes ownership (see the field's doc). */
function clearAssistantOwned(realPath: string): void {
  const entry = entries.get(realPath)
  if (!entry?.assistantOwned) return
  patchEntry(realPath, { assistantOwned: false })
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
 *
 * F-B redesign: the never-published branch is CONSERVATIVE (the pre-R3
 * behavior). Publish knowledge on file (lastPublishedRev) stays authoritative
 * above it — the stale confirmed checksum must not re-judge bytes the
 * publish already accounted for. Without publish knowledge, the disk rev is
 * compared against the copy's PROVENANCE — and R5 H1 tightens what counts as
 * provenance:
 *
 * - H1-a: only the BIND STAMP (noteBoundCopyStamp's own `boundCopyChecksum`
 *   field) vouches for an entry the editor host has not attached yet (and
 *   for one whose editor load has not settled). The caller's
 *   `confirmedServerChecksum` / the entry's `knownServerChecksum` are the
 *   recheck's rolling READS — noteServerAsset overwrites them every pass, so
 *   treating them as a stamp let an unattached entry adopt the next recheck's
 *   new-version read, judge itself clean and silently auto-rebind while the
 *   three-option card was still up (探针 M1: #2 写入 → #3 读回 → 换新).
 * - H1-c: when the registry KNOWS a writtenRev, it outranks the stamp
 *   short-circuit — the applied ai-edit event adopts its rev into the
 *   registry even with no editor mounted (the trusted side wrote the disk),
 *   so a stamp-only judgment would bless bytes the trusted side already
 *   moved past (探针 L1).
 */
export interface UnpublishedWriteJudgment {
  /**
   * R5 H1-b: false = THIS tab's face cannot host an editor mount (html 只读
   * 预览/源码视图、无法预览 face、旧 office 转换 face、>100MB 未过预览闸 —
   * ProjectFileViewer 的无 FileEditorMount 分支或页签的 TooLargeFace)。
   * 这些面全部不可编辑 ⇒ 不可能有未发布本地字节 ⇒ 豁免保守分支（维持原
   * 「首复核 clean 自动换新」）。仅在调用方能确定性判定不可编辑时传
   * false——宁可少豁免（传 undefined 走保守）不可错豁免；图片 face 与
   * 运行时才知道的形态（图片转码失败 imageUnsupported）不豁免：谓词看不
   * 到运行时形态，它们走主分支宁弹设计（R7 复审更正——旧注释把「不支持
   * 图片」列进豁免面，与 ProjectFileViewer 给图片挂完整编辑面的事实相反；
   * office docx/xlsx/pptx 同理挂载可编辑面，不豁免）。
   */
  hostFaceEditable?: boolean
}

export function hasUnpublishedLocalWrite(
  realPath: string,
  confirmedServerChecksum?: string | null,
  judgment: UnpublishedWriteJudgment = {},
): boolean {
  const entry = entries.get(realPath)
  // R5 H1-a: a pending decision owns the file — this guard sits ABOVE the
  // attachment check. An unattached entry must not judge provenance at all
  // while a card is up, let alone launder a recheck read into a stamp.
  if (entry?.conflict || entry?.incoming) return true
  if (!entry?.project) {
    // R5 H1-b: a face with no editor mount can never carry unpublished local
    // bytes (nothing on it is editable) — the conservative branch keeps the
    // original first-recheck auto-rebind there.
    if (judgment.hostFaceEditable === false) return false
    // R4 G1 (H1-a), tightened R5: the sync entry is not attached yet — the
    // editor host mounts a lazy chunk + two IPCs AFTER the tab's first
    // recheck answers. 冷启动下磁盘上可能躺着未发布字节（重启前的 journal
    // 还在途）：没有 bind 落戳的副本证明不了自己就是服务器已确认版本 →
    // 保守判 dirty（宁弹三选一不可静默换新覆盖）。
    const stamped = entry?.boundCopyChecksum ?? null
    if (!stamped) return true
    // R5 H1-c: the registry may know MORE than the stamp — compare directly.
    const writtenRev = fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null
    if (writtenRev !== null) return writtenRev !== stamped
    return false
  }
  if (entry.phase === 'failed') return true
  const writtenRev = fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null
  if (writtenRev === null) {
    // R4 G1 (H1-b): the editor load (describe/readText) has not settled —
    // lastWrittenRev unknown. Without a bind stamp this copy cannot prove it
    // is the served version → dirty. R5 H1-a/c: the vouching evidence is the
    // bind stamp's own field ONLY — the old code accepted the rolling recheck
    // read here, and its 「编辑器未就绪时磁盘不可能有更新的写入」 premise
    // missed the trusted side's own write path (探针 L1).
    return !entry.boundCopyChecksum
  }
  if (entry.lastPublishedRev !== null && writtenRev !== entry.lastPublishedRev) return true
  if (entry.lastPublishedRev === null) {
    const confirmed = confirmedServerChecksum !== undefined ? confirmedServerChecksum : entry.knownServerChecksum
    if (!confirmed) return true // 无法证明本副本对应已确认版本 → 保守判 dirty
    if (writtenRev !== confirmed) return true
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
 * `probe: false` (R4 G5) skips the pcGetAsset admin round-trip — the
 * pagehide flush uses it so no NETWORK RPC can delay the journal enqueue
 * (the before-quit drain runs before pagehide fires; a late-enqueued entry
 * would sit until the next launch's 启动补传).
 */
export async function publishEntry(
  realPath: string,
  reason: FileEditorUploadReason | 'self-save',
  options: { force?: boolean; probe?: boolean } = {},
): Promise<'published' | 'conflict' | 'failed' | 'clean'> {
  const entry = entries.get(realPath)
  if (!entry?.project) return 'clean'
  // R4 G4 (H2): an ASSISTANT-source edit never publishes from the renderer.
  // The trusted side starts its own fire-and-forget publish BEFORE the
  // applied event reaches us (file-edit-grant.ts), so a renderer CAS armed
  // by the event's reason bump races the SAME bytes with the pre-publish
  // knowledge — the dedupe probe reads the editor-before checksum while the
  // upload is in flight, misses, and re-publishes with a stale
  // expectedRevision (同 revision 重复 CAS → 假三选一/重复版本+整文件重传).
  // The publish is the trusted side's job end to end (fire-and-forget +
  // journal 重试), with the 60s recheck's confirmServerBytes closing the
  // publish-knowledge loop. self-save/undo/restore/merge/revert keep the
  // renderer publish (the trusted side never fires those); fork / non-
  // project paths were never published and stay so (the project check above
  // runs FIRST — this gate sits downstream of it and therefore only ever
  // sees project entries; the semantics are identical).
  if (reason === 'ai-edit') return 'clean'
  // R5 H2 (S2): defense-in-depth beside detachProjectFileSyncHost's skip —
  // while the entry is assistant-owned no renderer publish may CAS those
  // bytes (user-source callers flip the flag BEFORE publishing, so reaching
  // this gate means the bytes are still the assistant's alone).
  if (entry.assistantOwned) return 'clean'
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

  // CAS knowledge: the tab recheck keeps the revision fresh; the publish
  // ALWAYS asks the server what it currently holds before any CAS round —
  // F-B redesign: the probe's checksum is the only authority on 「these
  // bytes are already published」 (the assistant's fire-and-forget publish
  // and the startup journal retry both land bytes whose outcome the renderer
  // never sees; the stale knownServerChecksum would miss the dedupe and the
  // attempt would CAS-conflict against our OWN bytes — UEE-26 三选一不得
  // 出现). The probe's revision is NEVER adopted as CAS/baseline knowledge
  // (it would launder a stale copy into a "current" verdict, R3 #2).
  let revision = entry.knownRevision
  let serverChecksum = entry.knownServerChecksum
  if (options.probe !== false) {
    try {
      const detail = await syncBridge().pcGetAsset({ ...entry.project })
      const version = detail?.asset?.current?.version ?? detail?.asset?.currentVersion
      if (typeof version === 'number' && version >= 1) {
        patchEntry(realPath, { knownVersion: version })
      }
      const freshChecksum = detail?.asset?.current?.checksumSha256
      if (typeof freshChecksum === 'string' && freshChecksum.length > 0) serverChecksum = freshChecksum
    } catch (error) {
      if (revision === null) {
        // No revision knowledge either — the publish would be blind (the
        // trusted side fails it closed anyway).
        patchEntry(realPath, {
          phase: 'failed',
          lastError: error instanceof Error ? error.message : String(error),
        })
        return 'failed'
      }
      // With revision knowledge the attempt proceeds on the stale knowledge —
      // an honest conflict beats skipping the publish.
    }
  }

  // Already published: the server copy's bytes ARE our bytes — no version.
  // The confirmation also ADVANCES the publish knowledge (the server's own
  // answer, the same authority the recheck's confirmServerBytes uses).
  if (serverChecksum && serverChecksum === diskRev) {
    patchEntry(realPath, { lastPublishedRev: diskRev, phase: 'idle', lastError: null, knownServerChecksum: diskRev })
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

/** (Re)arm the 30s self-save debounce; resets on every call (停手 semantics).
 * R5 H2: arming happens on a save SETTLE — the user wrote bytes — so the
 * assistant ownership flips back HERE (at settle recognition), not at the
 * debounce fire: a detach inside the window must flush the USER's bytes. */
export function scheduleSelfSavePublish(realPath: string): void {
  const entry = ensureEntry(realPath)
  if (!entry.project) return
  clearAssistantOwned(realPath)
  if (entry.conflict || entry.incoming) return
  fileEditorRegistry.engineTimerClear(entry.timers.debounce)
  entry.timers.debounce = fileEditorRegistry.engineTimerSet(() => {
    entry.timers.debounce = null
    void publishEntry(realPath, 'self-save')
  }, SELF_SAVE_PUBLISH_DEBOUNCE_MS)
}

/** Immediate publish (undo / restore / merge / revert / leave). R5 H2: a
 * user-source reason re-takes ownership of the bytes before the CAS round
 * ('ai-edit' keeps the assistant ownership — that reason never publishes
 * from the renderer anyway, R4 G4). */
export function publishNow(realPath: string, reason: FileEditorUploadReason | 'self-save'): void {
  const entry = ensureEntry(realPath)
  if (!entry.project) return
  if (reason !== 'ai-edit') clearAssistantOwned(realPath)
  fileEditorRegistry.engineTimerClear(entry.timers.debounce)
  entry.timers.debounce = null
  void publishEntry(realPath, reason)
}

/* ------------------------------------------------------------------ */
/* Trusted-publish receipts (R5 H4)                                    */
/* ------------------------------------------------------------------ */

/** The trusted side's fire-and-forget project publish, settled. */
export type TrustedPublishOutcome = 'published' | 'retry' | 'conflict'

/**
 * R5 H4 (G4-b): the second-round P2-1 leftover — the trusted publish's
 * outcome never reached the renderer (fire-and-forget; the journal kept
 * failures invisible). The receipt (same file_edit_result channel, status
 * reused 'applied', NO card payload) closes that signal gap. Card/queue
 * semantics are untouched — this only advances the SYNC knowledge:
 *
 * - published → the server holds EXACTLY the bytes the receipt names
 *   (`publishedChecksumSha256`, the trusted side's publish-time digest).
 *   R7 H4: the three knowledge advances (adopt lastPublishedRev / idle /
 *   clear a stale conflict card) are ALL gated on the registry's
 *   writtenRev EQUALING that checksum. Without the gate a user self-save
 *   that settled inside the receipt window (自存去抖 1s vs the office
 *   upload's duration) was certified published by a receipt about the
 *   assistant's OLDER bytes — the 30s debounce then deduped against the
 *   false knowledge and the user's bytes rode NO journal: silently lost
 *   on the next auto-rebind (R7 探针 C1/D1). On a match the adoption is
 *   exact (writtenRev IS what landed); on a mismatch the receipt only
 *   flips the assistant ownership closed (the assistant's bytes DID land)
 *   plus clears a failed phase the receipt CHAIN itself had raised
 *   (lastError 'trusted-publish-*') — publish knowledge goes back to the
 *   60s recheck's confirmServerBytes chain. A receipt without a checksum
 *   (defensive: nothing provable) never advances the knowledge either.
 * - retry | conflict → the bytes did NOT land: phase failed surfaces the
 *   「未同步到项目 · 重试」 chip; the chip's retry walks the existing
 *   syncPending semantics. A conflict receipt never STACKS a card over an
 *   existing conflict/incoming decision (the existing three-option chain
 *   owns the file; the journal conflict routing via 启动补传 stays the
 *   card's source of truth).
 */
export function noteTrustedPublishReceipt(realPath: string, outcome: TrustedPublishOutcome, publishedChecksumSha256?: string): void {
  const entry = entries.get(realPath)
  if (!entry?.project) return
  if (outcome === 'published') {
    const writtenRev = fileEditorRegistry.getSnapshot(realPath)?.lastWrittenRev ?? null
    // THE R7 H4 gate: the receipt certifies its own checksum's bytes — the
    // registry's current written bytes must BE those bytes for the knowledge
    // advances to fire.
    const certifiesWrittenBytes = typeof publishedChecksumSha256 === 'string'
      && publishedChecksumSha256.length > 0
      && writtenRev === publishedChecksumSha256
    const cleanFace = !fileEditorRegistry.hasUnwrittenChanges(
      fileEditorRegistry.getWrittenBaseline(realPath)?.content ?? null,
      fileEditorRegistry.getPendingContent(realPath),
    )
    const staleReceiptFailure = entry.phase === 'failed'
      && (entry.lastError === 'trusted-publish-retry' || entry.lastError === 'trusted-publish-conflict')
    patchEntry(realPath, {
      ...(certifiesWrittenBytes && writtenRev !== null ? { lastPublishedRev: writtenRev } : {}),
      ...(certifiesWrittenBytes ? { phase: 'idle' as const, lastError: null } : {}),
      // The assistant's bytes landed either way — the ownership loop closes
      // (a later user write re-takes it through scheduleSelfSavePublish /
      // publishNow before any renderer CAS, as before).
      assistantOwned: false,
      ...(certifiesWrittenBytes && cleanFace && entry.conflict ? { conflict: null } : {}),
      // Mismatch + a failed phase the receipt chain itself raised: that
      // chip's premise (these bytes not on the server) is gone. A failed
      // phase from a USER-source publish (undo/self-save network failure —
      // R7 探针 D1) keeps its chip: its bytes are genuinely unpublished.
      ...(!certifiesWrittenBytes && staleReceiptFailure ? { phase: 'idle' as const, lastError: null } : {}),
    })
    return
  }
  // retry | conflict: the bytes are NOT on the server.
  if (entry.conflict || entry.incoming) return // a decision owns the file — no stacking
  patchEntry(realPath, {
    phase: 'failed',
    lastError: outcome === 'conflict' ? 'trusted-publish-conflict' : 'trusted-publish-retry',
  })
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
 * R4 G5: the publish runs WITHOUT the pcGetAsset probe — the admin round-
 * trip is a NETWORK RPC that must never delay the journal enqueue (the
 * before-quit drain has usually already run by the time pagehide fires; an
 * entry enqueued too late rides the next launch's 启动补传 instead).
 */
export function flushAllProjectFileSyncs(): Promise<void> {
  const promises: Array<Promise<unknown>> = []
  for (const [realPath, entry] of entries) {
    if (!entry.project) continue
    if (entry.conflict || entry.incoming) continue
    // R5 H3 (S1): assistant-owned entries SKIP the pagehide flush entirely —
    // 「助手编辑后 60s 内退出」的条目正是 assistantOwned。The trusted upload
    // is in flight (or already journaled) and the renderer's knowledge
    // (knownRevision) is stale; the probe-less flush would CAS with that
    // stale expectedRevision → conflict against our OWN published bytes → a
    // poisoned journal entry that fake-conflicts every launch afterwards.
    // The bytes are already durable (journal + trusted 启动补传), so nothing
    // is lost by skipping. Unlike publishNow/scheduleSelfSavePublish this
    // path must NOT flip the flag — it is not a user write.
    if (entry.assistantOwned) continue
    fileEditorRegistry.engineTimerClear(entry.timers.debounce)
    entry.timers.debounce = null
    promises.push(publishEntry(realPath, 'self-save', { force: true, probe: false }).catch(() => { /* the journal keeps it */ }))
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
        assistantOwned: false, // R5 H2: the user's merge owns the bytes now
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
      assistantOwned: false, // R5 H2: the user's replay owns the bytes now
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
