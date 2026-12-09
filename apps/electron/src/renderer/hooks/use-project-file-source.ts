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
 * Failure reasons are a CLOSED set (D4): noProject | offline | forbidden |
 * trashed | notFound | localFailed | unknown. `pc_not_found` disambiguates
 * recycled vs deleted through `pcGetAsset`'s `trashedAt` (Spec 第三节 失败 —
 * no server change).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BrowserAreaOpenFileRef } from '@polo-ai/shared/protocol'
import type { BrowserAreaTabInfo } from '../../shared/types'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'
import { useConfirmDialog } from '../components/ui/confirm-dialog'

/** The closed failure-reason set (D4). */
export type ProjectFileFailureReason =
  | 'offline'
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
  /** The offline-fallback / failed-recheck marker: content is shown, currency unconfirmed. */
  unverified: boolean
  /** The pending oversized ask's byte size (null while no dialog is up). */
  confirmSizeBytes: number | null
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

/** The >50 MB confirm gate in bytes (decimal MB — mirrors the trusted side's
 * `PC_FETCH_CONFIRM_BYTES`; the two must agree). */
export const PROJECT_FILE_CONFIRM_BYTES = 50_000_000

/** Rule 15: the preview render gate — 100 MB, decimal. */
export const PROJECT_FILE_PREVIEW_MAX_BYTES = 100_000_000

/** Last background recheck per tab id — the same-tab 60 s dedup. Module-level
 * because the sidebar and the popout never mount the same tab simultaneously,
 * and a remount after a tab switch must not double-check either. */
const lastRecheckAt = new Map<string, number>()

const RECHECK_DEDUPE_MS = 60_000

/** The dto carries the version loosely typed (`string | number | null`); the
 * openFile wire guard takes a POSITIVE INTEGER or null — normalize exactly
 * like open-chat-reference's coerceRefVersion. */
function normalizeVersion(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null
}

/** True while a project tab has not yet bound its local copy (the mirror
 * address is still the `polo-ref://` marker — the same guard U2 exports, not
 * a second prefix judgment). */
function isUnboundProjectTab(tab: BrowserAreaTabInfo): boolean {
  return tab.file?.state === 'project' && tab.url.startsWith('polo-ref://')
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
  const [confirmSizeBytes, setConfirmSizeBytes] = useState<number | null>(null)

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
   * disambiguates recycled vs deleted through `pcGetAsset.trashedAt`. */
  const mapFailure = useCallback(async (error: unknown): Promise<ProjectFileFailureReason> => {
    const code = readRpcErrorCode(error)
    if (code === 'pc_not_found') {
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
      } catch {
        // The detail read failed too — from where we stand the file is gone.
        return 'notFound'
      }
      return 'notFound'
    }
    if (code === 'pc_forbidden') return 'forbidden'
    // The admin-unreachable family (mapAdminFailure): service down, or the
    // admin session signed out — both read as 「连不上服务器」 (D5: admin
    // 不可达类).
    if (code === 'pc_service_unavailable' || code === 'pc_signin_required') return 'offline'
    // No committed fence / trusted scope — no usable project context (D6:
    // 没有关联项目的对话).
    if (code === 'PRODUCT_SPACE_CONTEXT_REQUIRED') return 'noProject'
    if (code === 'pc_local_file_failed') return 'localFailed'
    return 'unknown'
  }, [])

  /** Binds the fetched local copy: the marker URL becomes the path and the
   * viewer shows the content. `refVersion` rides unchanged (the LINK's
   * referenced version); `version` is the CURRENT one (D5: 绑定与命中调用传
   * 当前版本). */
  const bindLocalCopy = useCallback(async (result: { path: string; version: number; unverified?: true }): Promise<void> => {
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
    await window.electronAPI?.browserArea?.openFile?.({
      sessionId: sid,
      path: result.path,
      ref,
      title: currentTab.title,
    })
    boundVersionRef.current = result.version
    setCurrentVersion(result.version)
    setUnverified(result.unverified === true)
    setFailureReason(null)
    setConfirmSizeBytes(null)
    setPhase('ready')
    // A fresh bind needs no immediate recheck — stamp the dedup window.
    lastRecheckAt.set(currentTab.id, Date.now())
  }, [refVersion])

  /** One fetch attempt + the confirm branch + the bind. `cancelCloses` is
   * true for the unbound flow (nothing shown yet — Q8-B closes the tab) and
   * false for a recheck re-download (content stays). */
  const runFetch = useCallback(async (options: { largeFileConfirmed?: boolean; cancelCloses: boolean }): Promise<void> => {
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
    setConfirmSizeBytes(null)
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
        setConfirmSizeBytes(result.sizeBytes)
        setPhase('confirm')
        // The dialog floats over the spinner (Q8-B + 界面题 2/8 衔接); Esc and
        // the backdrop both resolve as cancel (ConfirmDialog contract).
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
          setConfirmSizeBytes(null)
          if (options.cancelCloses) closeThisTab()
          else setPhase('ready')
          return
        }
        await runFetch({ largeFileConfirmed: true, cancelCloses: options.cancelCloses })
        return
      }
      await bindLocalCopy(result)
    } catch (error) {
      if (disposedRef.current || seq !== runSeqRef.current) return
      const reason = await mapFailure(error)
      if (disposedRef.current || seq !== runSeqRef.current) return
      setUnverified(false)
      setFailureReason(reason)
      setConfirmSizeBytes(null)
      setPhase('failure')
    }
  }, [bindLocalCopy, closeThisTab, mapFailure, requestConfirm, t])

  /** The background version recheck for an ALREADY-BOUND tab (60 s dedup per
   * tab): content stays visible throughout; a newer server version returns
   * to the spinner until the download completes; any failure keeps the
   * content and raises the unverified notice (D5). */
  const runRecheck = useCallback(async (): Promise<void> => {
    const currentWorkspace = workspaceIdRef.current
    const currentFile = tabRef.current.file
    if (!currentWorkspace || currentFile?.state !== 'project' || !currentFile.productSpaceId || !currentFile.projectId) return
    try {
      const detail = await window.electronAPI.pcGetAsset({
        workspaceId: currentWorkspace,
        productSpaceId: currentFile.productSpaceId,
        projectId: currentFile.projectId,
        assetId: currentFile.assetId,
      })
      if (disposedRef.current) return
      if (detail.asset.current.version === boundVersionRef.current) return
      // A newer version exists — download it through the same machine (the
      // dialog branch included; a cancel here keeps the shown content).
      await runFetchRef.current({ cancelCloses: false })
    } catch {
      if (disposedRef.current) return
      // 复查失败：内容保留 + 未确认版本提示 (D5).
      setUnverified(true)
    }
  }, [])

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
      lastRecheckAt.set(tab.id, Date.now())
      void runRecheckRef.current()
      return
    }
    void runFetchRef.current({ cancelCloses: true })
  }, [assetId, bound, boundPath, tab.id])

  const retry = useCallback(() => {
    void runFetchRef.current({ cancelCloses: true })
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
    confirmSizeBytes,
    retry,
    confirmElement,
  }
}
