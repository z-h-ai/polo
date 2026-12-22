/**
 * POO-304 (D5/D6) — the CONTENT source state machine for a `file.state =
 * 'project'` tab, mounted by ProjectFileTabContent in whichever React root
 * renders the tab (the sidebar pane and the popout carrier both drive the
 * SAME flow through it — the tab identity lives in Main, the download
 * choreography lives here).
 *
 * The machine (dispatch record, D5):
 *
 *   unbound (polo-ref:// marker)
 *     → spinner → `pcFetchProjectFile` (scope + assetId + offlineFallback:
 *       true, WITHOUT largeFileConfirmed)
 *     → needsConfirm → `useConfirmDialog` 「文件较大（N MB）/ 下载到本机后
 *       查看？」 — 下载到本机 → refetch with `largeFileConfirmed: true`;
 *       取消 / Esc / 遮罩 → `browserArea.closeTab` (Q8-B: nothing is shown
 *       yet, so the tab goes with the dialog)
 *     → saved → `openFile({path, ref:{…version: 当前版本, refVersion}, title})`
 *       binds the local copy and shows it; `unverified: true` keeps the
 *       「未能确认本机副本是否为最新版本」 notice above the content
 *     → failure → the mapped reason face + 重试 (never a window.alert)
 *
 *   already-bound tab opened again
 *     → content shows IMMEDIATELY; a background version recheck runs at most
 *       once per 60 s per tab — a newer server version returns the tab to the
 *       spinner until the download completes (then rebinds, cancel keeps the
 *       content); a FAILED recheck keeps the content and raises the
 *       unverified notice (D5)
 *
 *   tab closed (or the user switched away) while the spinner is up
 *     → the download cannot be aborted (no cancel parameter) — the local copy
 *       still lands in the project folder (规则 14), but the completed flow
 *       NEVER re-opens the tab: every post-await continuation checks the
 *       disposed flag before binding, closing or re-opening. Switching back
 *       re-mounts the hook and self-heals (the registry answers reused).
 *
 * Failure reasons are a CLOSED set (D4): noProject | offline | signin |
 * forbidden | trashed | notFound | localFailed | unknown. `pc_not_found`
 * disambiguates recycled vs deleted through `pcGetAsset`'s `trashedAt`
 * (Spec 第三节 失败 — no server change); a FAILED detail read maps by ITS own
 * error (P3 review), never a blanket 已删除.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { classifyFile, legacyOfficeKind } from '@polo-ai/ui'
import type { BrowserAreaOpenFileRef, PcEditLeaseDto } from '@polo-ai/shared/protocol'
import type { BrowserAreaTabInfo } from '../../shared/types'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'
import { useConfirmDialog } from '../components/ui/confirm-dialog'
import * as fileEditorRegistry from '../components/file-editor/fileEditorRegistry'
import * as projectFileSync from '../components/file-editor/useProjectFileSync'

/** The closed failure-reason set (D4). `signin` is the split-out admin
 * session-expired face (P3 review; POO-383: the copy rides the first-class
 * `projectContext.failure.signinRequired.*` group). POO-383 (PFR-49) adds
 * `serviceUnavailable`: a server-side 5xx says 服务暂时不可用 — only a
 * genuine transport loss reads `offline`. */
export type ProjectFileFailureReason =
  | 'offline'
  | 'serviceUnavailable'
  | 'signin'
  | 'forbidden'
  | 'trashed'
  | 'notFound'
  | 'localFailed'
  | 'noProject'
  | 'unknown'

export type ProjectFileSourcePhase = 'downloading' | 'confirm' | 'failure' | 'ready'

export interface ProjectFileSourceState {
  phase: ProjectFileSourcePhase
  /** Set while `phase === 'failure'` — the mapped closed-set reason. */
  failureReason: ProjectFileFailureReason | null
  /** The CURRENT version as last confirmed by a successful fetch / asset read. */
  currentVersion: number | null
  /** Non-null while the REFERENCED version differs from the displayed one (Q3-A). */
  versionNotice: { referenced: number; current: number } | null
  /** The offline-fallback / failed-recheck marker: content is shown, currency unconfirmed.
   * When a FAILED recheck mapped to a specific reason (`recheckFailureReason`),
   * the host may show that reason's copy instead of the generic line. */
  unverified: boolean
  /** P3 review: the FAILED recheck's mapped reason (null while the unverified
   * marker came from the offline fallback or was reset) — the notice bar shows
   * 「没有权限 / 已删除」 for a definite verdict and the generic line otherwise. */
  recheckFailureReason: ProjectFileFailureReason | null
  /** D6 (staging acceptance): the edit-lease marker the last successful
   * recheck's detail read observed (null when the asset carried none) — the
   * tab feeds it to the edit-lease controller (the 「XX 正在编辑」 banner's
   * single state source). A FAILED recheck keeps the previous read. */
  recheckEditLease: PcEditLeaseDto | null
  /** Re-runs the flow (the failure face's 重试). */
  retry: () => void
  /** The Radix confirm dialog element — the host renders it beside the content. */
  confirmElement: React.ReactNode
}

/** The hook's input. Only `file.state === 'project'` tabs are valid. */
export interface UseProjectFileSourceOptions {
  tab: BrowserAreaTabInfo
  /** The area's conversation (openFile / closeTab ride it). */
  sessionId?: string
  /** The LOCAL workspace id for the pc* channels (the sidebar's active
   * workspace / the popout carrier's `?workspaceId=` param). */
  workspaceId?: string | null
}

/** Rule 15: the preview render gate — 100 MB, decimal. The >50 MB confirm
 * threshold has NO renderer-side constant: the trusted side's
 * `PC_FETCH_CONFIRM_BYTES` is the single source (P3 review dead-code cleanup —
 * the unused duplicate export is gone). */
export const PROJECT_FILE_PREVIEW_MAX_BYTES = 100_000_000

/** Last background recheck per tab id — the same-tab 60 s dedup. Module-level
 * because the sidebar and the popout never mount the same tab simultaneously,
 * and a remount after a tab switch must not double-check either. P3 review:
 * CAPPED at 200 entries (oldest-evicted FIFO, the RecoveredNotice discipline)
 * — tab ids never repeat, so without the cap the map grew by one entry per
 * project tab for the whole session. */
const lastRecheckAt = new Map<string, number>()

const LAST_RECHECK_ENTRIES_MAX = 200

const RECHECK_DEDUPE_MS = 60_000

/** POO-450 (U13): the periodic recheck period — 60 秒周期复核. */
export const RECHECK_PERIOD_MS = 60_000

function stampRecheck(tabId: string, at: number): void {
  // Re-insertion refreshes nothing but the value (a plain Map keeps insertion
  // order), so the eviction below always drops the LONGEST-idle tab — good
  // enough for a bound on a dedup window.
  lastRecheckAt.delete(tabId)
  lastRecheckAt.set(tabId, at)
  if (lastRecheckAt.size > LAST_RECHECK_ENTRIES_MAX) {
    const oldest = lastRecheckAt.keys().next().value
    if (oldest !== undefined) lastRecheckAt.delete(oldest)
  }
}

/** The dto now types `version`/`refVersion` as `number | null` (U2 复查批二
 * tightened it); the openFile wire guard still takes a POSITIVE INTEGER or
 * null — this keeps rejecting 0 / negative / fractional values at the
 * boundary instead of letting them die on the wire. */
function normalizeVersion(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  return Number.isInteger(value) && value >= 1 ? value : null
}

/** True while a project tab has not yet bound its local copy (the mirror
 * address is still the `polo-ref://` marker — the same guard U2 exports, not
 * a second prefix judgment). */
function isUnboundProjectTab(tab: BrowserAreaTabInfo): boolean {
  return tab.file?.state === 'project' && tab.url.startsWith('polo-ref://')
}

/**
 * R5 H1-b: can THIS tab's face host an editor mount (FileEditorMount)?
 * ProjectFileViewer renders WITHOUT one exactly on these deterministic
 * branches (ProjectFileViewer.tsx; each branch's non-editability):
 *
 * - html (.html/.htm) — the hardened sandbox iframe (只读预览) + the
 *   view-only source mode CodeBlock; no editing surface exists;
 * - legacy office (.doc/.xls/.ppt) — the 「转成新格式后打开」 convert face;
 *   it only clones to a new format, the copy itself is not editable here;
 * - unpreviewable (classifyFile answers cannot-preview, an unknown binary) —
 *   the unified 无法预览 face with the OS exits only;
 * - oversized (>100MB) — the tab's render gate never mounts the viewer at
 *   all (the TooLargeFace).
 *
 * Every one of these faces is read-only ⇒ the copy cannot gain unpublished
 * local bytes on them ⇒ the recheck's conservative dirty branch is EXEMPT
 * there (the original first-recheck auto-rebind stays). Runtime-discovered
 * forms (image transcode failure) and office/image/pdf faces WITH a mount
 * are NOT exempt — 宁可少豁免不可错豁免. The tab's `sizeBytes` mirrors the
 * download grant's (the same input the 100MB gate above judges).
 */
function projectFileFaceHasEditableEditor(tab: BrowserAreaTabInfo): boolean {
  const path = tab.url
  if (/\.html?$/i.test(path)) return false
  if (legacyOfficeKind(path)) return false
  if (typeof tab.sizeBytes === 'number' && tab.sizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES) return false
  // R7 H1-b 修正: the NEW office formats (.docx/.xlsx/.pptx) mount the FULL
  // editing face (ProjectFileViewer dispatches them through officePreviewKind
  // into FileEditorMount + OfficeDocumentView) — but classifyFile does NOT
  // know them (EXTERNAL_EXTENSIONS → cannot-preview). Judging them by
  // classifyFile wrongly exempted the face and the first recheck silently
  // auto-rebound OVER unpublished office bytes (探针 r7a). The predicate must
  // agree with the viewer's dispatch: an office face is editable.
  if (/\.(docx|xlsx|pptx)$/i.test(path)) return true
  const classification = classifyFile(path)
  return Boolean(classification.canPreview && classification.type)
}

export function useProjectFileSource({ tab, sessionId, workspaceId }: UseProjectFileSourceOptions): ProjectFileSourceState {
  const { t } = useTranslation()
  const file = tab.file?.state === 'project' ? tab.file : null
  const assetId = file?.assetId ?? ''
  const refVersion = normalizeVersion(file?.refVersion)
  const bound = !isUnboundProjectTab(tab)
  const boundPath = bound ? tab.url : ''

  const [phase, setPhase] = useState<ProjectFileSourcePhase>(bound ? 'ready' : 'downloading')
  const [failureReason, setFailureReason] = useState<ProjectFileFailureReason | null>(null)
  const [currentVersion, setCurrentVersion] = useState<number | null>(() => normalizeVersion(file?.version))
  const [unverified, setUnverified] = useState(false)
  // P3 review: the failed recheck's own verdict (see the state interface).
  const [recheckFailureReason, setRecheckFailureReason] = useState<ProjectFileFailureReason | null>(null)
  // D6 (staging acceptance): the lease marker the recheck's detail read saw —
  // the hook already carries `includeEditLease` on every recheck; surfacing
  // it lets the tab feed the edit-lease controller (the 「XX 正在编辑」
  // banner's single state source). A failed recheck keeps the last read.
  const [recheckEditLease, setRecheckEditLease] = useState<PcEditLeaseDto | null>(null)

  // The LIVE tab / session / workspace ride refs — the flow reads identity
  // through them so the callbacks stay stable across broadcasts.
  const tabRef = useRef(tab)
  tabRef.current = tab
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const workspaceIdRef = useRef(workspaceId)
  workspaceIdRef.current = workspaceId
  // The version of the copy THIS hook last confirmed bound — the recheck's
  // comparison base (the mirror's `file.version` is the creation-time chip
  // and may lag a rebind).
  const boundVersionRef = useRef<number | null>(normalizeVersion(file?.version))
  const disposedRef = useRef(false)
  // A remount's fresh run supersedes the previous one's continuations (the
  // same request-counter discipline as FileViewerSlot).
  const runSeqRef = useRef(0)

  const { requestConfirm, confirmElement } = useConfirmDialog()

  useEffect(() => {
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      runSeqRef.current += 1
    }
  }, [])

  const closeThisTab = useCallback(() => {
    const sid = sessionIdRef.current
    if (!sid) return
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId: sid, tabId: tabRef.current.id })?.catch(() => {})
  }, [])

  /** Maps a pc* failure onto the CLOSED reason set (D5/D6). `pc_not_found`
   * disambiguates recycled vs deleted through `pcGetAsset.trashedAt`.
   * P3 review: only a SUCCESSFUL detail read decides 「已删除 vs 回收站」 —
   * when the detail read itself fails (network / permission), ITS error maps
   * (a second pc_not_found with the lookup disallowed really is a deleted
   * file); the old code reported every detail failure as 已删除. */
  const mapFailure = useCallback(async (error: unknown, allowDetailLookup = true): Promise<ProjectFileFailureReason> => {
    const code = readRpcErrorCode(error)
    if (code === 'pc_not_found' && allowDetailLookup) {
      try {
        const currentWorkspace = workspaceIdRef.current
        const currentFile = tabRef.current.file
        if (currentWorkspace && currentFile?.state === 'project' && currentFile.productSpaceId && currentFile.projectId) {
          const detail = await window.electronAPI.pcGetAsset({
            workspaceId: currentWorkspace,
            productSpaceId: currentFile.productSpaceId,
            projectId: currentFile.projectId,
            assetId: currentFile.assetId,
          })
          return detail.asset.trashedAt ? 'trashed' : 'notFound'
        }
        return 'notFound'
      } catch (detailError) {
        // The detail read failed on its own — map THAT failure (never a
        // blanket 已删除: a network blip or a lost grant is not a verdict).
        return mapFailure(detailError, false)
      }
    }
    if (code === 'pc_not_found') return 'notFound'
    if (code === 'pc_forbidden') return 'forbidden'
    // POO-383 (PFR-49): the transport-loss and server-outage families no
    // longer share a face — a dead network reads 「连不上服务器」 (offline),
    // a server-side 5xx reads 「服务暂时不可用」 (serviceUnavailable). The
    // admin session signed out reads the first-class sign-in face.
    if (code === 'pc_network_unreachable') return 'offline'
    if (code === 'pc_service_unavailable') return 'serviceUnavailable'
    if (code === 'pc_signin_required') return 'signin'
    // No committed fence / trusted scope — no usable project context (D6:
    // 没有关联项目的对话).
    if (code === 'PRODUCT_SPACE_CONTEXT_REQUIRED') return 'noProject'
    if (code === 'pc_local_file_failed') return 'localFailed'
    return 'unknown'
  }, [])

  /** F-B: the downloaded copy's checksum for the bind stamp — the fetch
   * answer carries no checksum, so describe reads the just-written bytes'
   * rev (the same value the editor's load will adopt as lastWrittenRev).
   * R4 G2 (H4): ONLY for a copy the server actually SERVED. A `reused: true`
   * answer handed back the registered local copy WITHOUT any byte transfer —
   * the trusted side's reuse judgment is the registered version alone, never
   * a content hash (local-files.ts 红线⑥) — so describe here would read the
   * LOCAL (possibly edited) bytes' rev and the stamp would certify
   * unpublished bytes as server-confirmed. Such copies stay unstamped and
   * take the recheck's conservative dirty branch (宁弹三选一不可静默覆盖).
   * Best-effort: a failure simply leaves no stamp, and the conservative
   * dirty branch covers the gap. */
  const stampBoundCopyProvenance = useCallback(async (path: string, version: number): Promise<void> => {
    try {
      const described = await window.electronAPI?.fileEdit?.({ op: 'describe', path })
      const rev = (described as { op?: string; result?: { rev?: unknown } } | undefined)?.result?.rev
      if (typeof rev !== 'string' || rev.length === 0) return
      projectFileSync.noteBoundCopyStamp(path, { checksum: rev, version })
    } catch {
      // Best-effort — the conservative dirty branch covers the gap.
    }
  }, [])

  /** Binds the fetched local copy: the marker URL becomes the path and the
   * viewer shows the content. `refVersion` rides unchanged (the LINK's
   * referenced version); `version` is the CURRENT one (D5: 绑定与命中调用传
   * 当前版本). P3 review (窄竞态): the call carries the caller's own `tabId`
   * — if Main already closed this tab, the answer is `tab-gone` and nothing
   * re-opens (关闭后不重开). */
  const bindLocalCopy = useCallback(async (result: { path: string; version: number; reused?: boolean; unverified?: true }): Promise<void> => {
    const sid = sessionIdRef.current
    const currentTab = tabRef.current
    const currentFile = currentTab.file
    if (!sid || currentFile?.state !== 'project') return
    const ref: BrowserAreaOpenFileRef = {
      type: 'project-file',
      id: currentFile.assetId,
      version: result.version,
      ...(refVersion !== null ? { refVersion } : {}),
      ...(currentFile.productSpaceId ? { productSpaceId: currentFile.productSpaceId } : {}),
      ...(currentFile.projectId ? { projectId: currentFile.projectId } : {}),
    }
    const openResult = await window.electronAPI?.browserArea?.openFile?.({
      sessionId: sid,
      path: result.path,
      ref,
      title: currentTab.title,
      tabId: currentTab.id,
    }) as { status?: string } | undefined
    // The binding raced a tab close — Main refused to re-create the tab; the
    // (unmounting) hook updates nothing.
    if (openResult?.status === 'tab-gone') return
    boundVersionRef.current = result.version
    setCurrentVersion(result.version)
    setUnverified(result.unverified === true)
    setRecheckFailureReason(null)
    setFailureReason(null)
    setPhase('ready')
    // P1-9 (UEE-18): the fresh copy REPLACED the bytes under any mounted
    // editor face — bump the registry revision (no upload reason: these
    // bytes came FROM the server) so the editor re-reads the disk and
    // re-seeds; markdown/text now follow the new version instead of editing
    // a stale face into the next conflict. Keyed by the COPY path (a first
    // bind has no registry entry yet — the bump is a no-op there).
    fileEditorRegistry.bumpContentRevision(result.path)
    // F-B (P0-2 主路径落点): the server SERVED this download — stamp the
    // sync entry with the copy's checksum so the recheck's 「首次复核+已落
    // 戳+相等 → clean 自动换新」 main path is seeded. Copies bound WITHOUT a
    // stamp (restored tabs, offline fallbacks, R4 G2 reused answers) take
    // the conservative dirty branch instead. The fetch answer carries no
    // checksum, so describe reads the just-downloaded bytes' rev (best-
    // effort: a lost stamp costs a conservative three-option, never an
    // overwrite; the ms-scale window cannot carry a user edit the server
    // already holds).
    if (result.unverified !== true && result.reused !== true) {
      void stampBoundCopyProvenance(result.path, result.version)
    }
    // A fresh bind needs no immediate recheck — stamp the dedup window.
    stampRecheck(currentTab.id, Date.now())
  }, [refVersion, stampBoundCopyProvenance])

  /** One fetch attempt + the confirm branch + the bind. `cancelCloses` is
   * true for the unbound flow (nothing shown yet — Q8-B closes the tab) and
   * false for a recheck re-download (content stays). `armedBy: 'recheck'`
   * marks the U13 auto-rebind — its success flashes 「已更新」. */
  const runFetch = useCallback(async (options: { largeFileConfirmed?: boolean; cancelCloses: boolean; armedBy?: 'initial' | 'recheck' }): Promise<void> => {
    const sid = sessionIdRef.current
    const currentWorkspace = workspaceIdRef.current
    const currentFile = tabRef.current.file
    if (!sid || !currentWorkspace || currentFile?.state !== 'project' || !currentFile.productSpaceId || !currentFile.projectId) {
      setUnverified(false)
      setFailureReason('noProject')
      setPhase('failure')
      return
    }
    const seq = ++runSeqRef.current
    setFailureReason(null)
    setRecheckFailureReason(null)
    setUnverified(false)
    setPhase('downloading')
    try {
      const result = await window.electronAPI.pcFetchProjectFile({
        workspaceId: currentWorkspace,
        productSpaceId: currentFile.productSpaceId,
        projectId: currentFile.projectId,
        sessionId: sid,
        assetId: currentFile.assetId,
        offlineFallback: true,
        ...(options.largeFileConfirmed ? { largeFileConfirmed: true } : {}),
      })
      if (disposedRef.current || seq !== runSeqRef.current) return
      if ('needsConfirm' in result) {
        setPhase('confirm')
        // The dialog floats over the spinner (Q8-B + 界面题 2/8 衔接). P3
        // review (注释如实): the shared ConfirmDialog REFUSES outside clicks —
        // only Esc (and the 取消 button) resolve as cancel; the backdrop is
        // inert (拍板 kept the shared dialog as-is).
        const confirmed = await requestConfirm({
          testId: 'browser-area-file-large-confirm',
          title: t('browserArea.file.largeTitle', { size: Math.ceil(result.sizeBytes / 1_000_000) }),
          description: t('browserArea.file.largeBody'),
          confirmLabel: t('browserArea.file.downloadToLocal'),
          // NOT destructive styling — this is the download ask, not a danger.
          destructive: false,
        })
        if (disposedRef.current || seq !== runSeqRef.current) return
        if (!confirmed) {
          if (options.cancelCloses) closeThisTab()
          else setPhase('ready')
          return
        }
        await runFetch({ largeFileConfirmed: true, cancelCloses: options.cancelCloses })
        return
      }
      await bindLocalCopy(result)
      // U13: the periodic recheck's clean auto-rebind flashes 「已更新」
      // (10s badge; page/scroll ride the viewer-state bucket).
      if (options.armedBy === 'recheck' && !disposedRef.current && seq === runSeqRef.current) {
        projectFileSync.noteUpdatedFlash(tabRef.current.url)
      }
    } catch (error) {
      if (disposedRef.current || seq !== runSeqRef.current) return
      const reason = await mapFailure(error)
      if (disposedRef.current || seq !== runSeqRef.current) return
      setUnverified(false)
      setFailureReason(reason)
      setPhase('failure')
    }
  }, [bindLocalCopy, closeThisTab, mapFailure, requestConfirm, t])

  /** The background version recheck for an ALREADY-BOUND tab (60 s dedup per
   * tab): content stays visible throughout; a newer server version returns
   * to the spinner until the download completes; any failure keeps the
   * content and raises the unverified notice (D5). P3 review: the failure's
   * OWN reason rides along — a definite verdict (没有权限 / 已删除·回收站)
   * shows its copy in the notice slot, everything else keeps the generic
   * 「未能确认版本」 line.
   *
   * POO-450 (U13): the detail read carries `includeEditLease` (the U12
   * header read refreshes on the same call) and feeds the sync controller
   * the asset's revision/version/checksum (its publish CAS knowledge). A
   * newer version NO LONGER overwrites blindly — with unwritten local edits
   * it raises the assistant-version three-option instead (Q4-A); a CLEAN
   * file auto-rebinds and flashes 「已更新」. */
  const runRecheck = useCallback(async (): Promise<void> => {
    const currentWorkspace = workspaceIdRef.current
    const currentTab = tabRef.current
    const currentFile = currentTab.file
    if (!currentWorkspace || currentFile?.state !== 'project' || !currentFile.productSpaceId || !currentFile.projectId) return
    try {
      const detail = await window.electronAPI.pcGetAsset({
        workspaceId: currentWorkspace,
        productSpaceId: currentFile.productSpaceId,
        projectId: currentFile.projectId,
        assetId: currentFile.assetId,
        includeEditLease: true,
      })
      if (disposedRef.current) return
      const boundPath = currentTab.url
      // R3 review fix: capture what the server confirmed to THIS copy BEFORE
      // the noteServerAsset call below refreshes the knowledge —
      // hasUnpublishedLocalWrite's never-published branch compares the local
      // rev against THIS, not against the checksum this very read just
      // learned (that comparison flagged every clean viewer copy as
      // local-only bytes the moment anyone else published a newer version).
      const confirmedServerChecksumBefore = projectFileSync.confirmedServerChecksumOf(boundPath)
      const revision = typeof detail.asset.revision === 'number' ? detail.asset.revision : null
      const serverVersion = detail.asset.current.version
      const checksum = detail.asset.current.checksumSha256
      // D6: the recheck's lease observation joins the same read (the hook
      // carries includeEditLease since U12) — the tab feeds it to the lease
      // controller below.
      setRecheckEditLease(detail.asset?.editLease ?? null)
      if (revision !== null) {
        projectFileSync.noteServerAsset(boundPath, {
          revision,
          version: serverVersion,
          checksumSha256: checksum,
        })
      }
      // F-B redesign: the server's own answer is the ONLY publish-knowledge
      // authority — a checksum equal to the registry's lastWrittenRev means
      // the server NOW holds these bytes. The assistant's fire-and-forget
      // publish and the startup journal retry both confirm through here
      // (their outcomes never notify the renderer directly); the 判定 order
      // is confirmedBefore → noteServerAsset → confirm → dirty.
      if (typeof checksum === 'string' && checksum.length > 0) {
        projectFileSync.confirmServerBytes(boundPath, checksum)
      }
      if (serverVersion === boundVersionRef.current) return
      // A newer version exists — the dirty guard decides (U13 + P1-9):
      // unwritten edits raise the three-option, and so does content that is
      // written to disk but NOT yet published (the 30s debounce window, a
      // failing publish, a pending journal entry) — a re-fetch would
      // silently overwrite those bytes. Only a truly clean copy auto-rebinds.
      // R5 H1-b: the face classification rides along — a host-less face
      // (html/无法预览/旧 office/>100MB) is exempt from the conservative
      // branch (维持原首复核换新). 图片与运行时形态不豁免：谓词只看扩展名，
      // 看不到运行时形态——图片 face 与运行时才知道的形态（转码失败等）走
      // 保守主分支，宁弹三选一不可静默覆盖（宁弹设计）；every other face
      // stays conservative while the entry's provenance is unproven
      // (R5 H1-a).
      const dirty = fileEditorRegistry.hasUnwrittenChanges(
        fileEditorRegistry.getWrittenBaseline(boundPath)?.content ?? null,
        fileEditorRegistry.getPendingContent(boundPath),
      ) || projectFileSync.hasUnpublishedLocalWrite(boundPath, confirmedServerChecksumBefore, {
        hostFaceEditable: projectFileFaceHasEditableEditor(currentTab),
      })
      if (dirty) {
        // A pending publish conflict/incoming decision owns the file — do
        // not stack a second card on it.
        const syncSnapshot = projectFileSync.getSnapshot(boundPath)
        if (!syncSnapshot?.conflict && !syncSnapshot?.incoming) {
          projectFileSync.noteIncomingVersion(boundPath, {
            version: serverVersion,
            ...(revision !== null ? { revision } : {}),
          })
        }
        return
      }
      await runFetchRef.current({ cancelCloses: false, armedBy: 'recheck' })
    } catch (error) {
      if (disposedRef.current) return
      // 复查失败：内容保留 + 按原因的未确认版本提示 (D5 + P3 review).
      setRecheckFailureReason(await mapFailure(error))
      setUnverified(true)
    }
  }, [mapFailure])

  // The callbacks are held in refs so the mount effect keys ONLY on the
  // binding state (a broadcast that merely refreshes the mirror must not
  // re-run the flow, and callback identity churn must not either).
  const runFetchRef = useRef(runFetch)
  runFetchRef.current = runFetch
  const runRecheckRef = useRef(runRecheck)
  runRecheckRef.current = runRecheck

  useEffect(() => {
    if (!assetId) return
    if (bound) {
      setPhase((prev) => (prev === 'failure' ? prev : 'ready'))
      const last = lastRecheckAt.get(tab.id)
      if (last !== undefined && Date.now() - last < RECHECK_DEDUPE_MS) return
      stampRecheck(tab.id, Date.now())
      void runRecheckRef.current()
      return
    }
    void runFetchRef.current({ cancelCloses: true })
  }, [assetId, bound, boundPath, tab.id])

  // POO-450 (U13): the PERIODIC version recheck — Plan U13「60 秒周期复核」
  // (before this there was only the mount/activate check). One interval per
  // bound tab; the 60s dedup map keeps a remount from double-checking.
  useEffect(() => {
    if (!assetId || !bound) return
    const timer = window.setInterval(() => {
      const last = lastRecheckAt.get(tabRef.current.id)
      if (last !== undefined && Date.now() - last < RECHECK_DEDUPE_MS) return
      stampRecheck(tabRef.current.id, Date.now())
      void runRecheckRef.current()
    }, RECHECK_PERIOD_MS)
    return () => { window.clearInterval(timer) }
  }, [assetId, bound])

  // U13: after a sync-card action resolves (merge published / theirs taken),
  // the tab's bound version re-aligns through the standard recheck — the
  // next pass answers the reused local copy and updates the version chip.
  const [lastActionSeq, setLastActionSeq] = useState(0)
  const syncSnapshot = projectFileSync.useProjectFileSyncState(bound ? boundPath : null)
  useEffect(() => {
    if (!bound) return
    const entry = projectFileSync.actionSeqOf(boundPath)
    if (entry > lastActionSeq) {
      setLastActionSeq(entry)
      lastRecheckAt.delete(tab.id)
      void runRecheckRef.current()
    }
  }, [bound, boundPath, lastActionSeq, syncSnapshot, tab.id])

  // P3 review: the failure face's 重试 used to close the tab unconditionally
  // on cancel — but a retry only reaches the confirm dialog when the tab had
  // content to keep (a bound tab re-downloading a newer version). Cancel now
  // closes ONLY an unbound tab (nothing shown yet — Q8-B); a bound tab keeps
  // its content.
  const retry = useCallback(() => {
    void runFetchRef.current({ cancelCloses: isUnboundProjectTab(tabRef.current) })
  }, [])

  const versionNotice = useMemo(() => {
    if (refVersion === null || currentVersion === null || refVersion === currentVersion) return null
    return { referenced: refVersion, current: currentVersion }
  }, [refVersion, currentVersion])

  return {
    phase,
    failureReason,
    currentVersion,
    versionNotice,
    unverified,
    recheckFailureReason,
    recheckEditLease,
    retry,
    confirmElement,
  }
}
