/**
 * POO-304 (D5/D6, U3) — the PROJECT FILE tab's CONTENT, replacing U2's
 * spinner placeholder (`ReferencePendingFace`) for `file.state === 'project'`.
 *
 * The download choreography lives in `use-project-file-source` (the D5 state
 * machine): unbound → spinner-only (界面题 2 Q2-C: NO percent, NO text — the
 * a11y label explains the wait) → the >50 MB confirm dialog floats over it →
 * the local copy binds and the viewer shows it. Failure faces + 重试 use the
 * closed reason set; an already-bound tab shows content immediately with a
 * deduped background version recheck.
 *
 * Content rides the SHARED `ProjectFileViewer` (D10: the same viewer the
 * no-session overlay reuses — FilePreviewPane family + the hardened-sandbox
 * HTML branch). Over the 100 MB render gate (rule 15) the 「文件过大，无法
 * 预览」 face replaces the viewer — the mirror `sizeBytes` decides, the file
 * is never read. Above the content: the version notice (Q3-A — referenced vs
 * current) and the unverified-copy notice (offline fallback / failed
 * recheck), both dismissible and occupying the same slot.
 *
 * P2 review (页签内嵌模式): the viewer header's close maps to closeTab (the
 * tab id and the session are both in hand — the same wiring the local file
 * tab uses); the header itself shows the file NAME only (FP-09: the cache
 * path and its open/reveal menu never render).
 *
 * POO-450 (U12): a read-only REASON notice rides the same top slot —
 * 回收站/非 active asset (editability's predicates, UEE-30), the managers
 * policy against a member (UEE-29, 「这个项目只有管理员能改文件」 — the input
 * box never appears for one), and plan mode (指着说可发、助手不写). The
 * verdicts are the pure `projectFileTabNoticeReason` mapping over the asset
 * detail (`pcGetAsset`), the per-user write capability (`pcListCapabilities`,
 * the same member+!canShare signal the write refusal classifier uses) and
 * the session's permission mode; every fetch degrades silently — the notice
 * NEVER blocks the tab.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { Info, Loader2, X } from 'lucide-react'
import {
  PROJECT_FILE_PREVIEW_MAX_BYTES,
  useProjectFileSource,
  type ProjectFileFailureReason,
} from '@/hooks/use-project-file-source'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useProjectFileSyncState } from '@/components/file-editor/useProjectFileSync'
import { ProjectFileViewer } from './ProjectFileViewer'
import { FileOsActionButtons } from './FileOsActionButtons'
import { ReferenceFailureFace } from './FileTabStatusFaces'
import type { BrowserAreaTabInfo } from '../../../shared/types'

/** Why the project file tab shows the read-only reason notice (U12). */
export type ProjectFileTabNoticeReason = 'trashed' | 'not-active' | 'managers-only' | 'plan-mode'

/**
 * The ONE precedence chain for the tab notice: 回收站 → 非 active →
 * managers-only → plan mode (highest blocker first — plan mode is
 * informational, the rest are read-only verdicts).
 */
export function projectFileTabNoticeReason(input: {
  assetStatus?: string
  trashedAt?: string | null
  role?: 'owner' | 'manager' | 'member' | null
  canShare?: boolean | null
  planMode?: boolean
}): ProjectFileTabNoticeReason | null {
  if (input.trashedAt) return 'trashed'
  if (input.assetStatus !== undefined && input.assetStatus !== 'active') return 'not-active'
  if (input.role === 'member' && input.canShare === false) return 'managers-only'
  if (input.planMode) return 'plan-mode'
  return null
}

/** The notice copy per reason (fileEditor.* namespace, Plan §接口约定 F). */
export const PROJECT_FILE_TAB_NOTICE_KEYS: Record<ProjectFileTabNoticeReason, string> = {
  trashed: 'fileEditor.readOnly.trashed',
  'not-active': 'fileEditor.readOnly.notActive',
  'managers-only': 'fileEditor.readOnly.managersOnly',
  'plan-mode': 'fileEditor.readOnly.planMode',
}

export interface ProjectFileTabContentProps {
  tab: BrowserAreaTabInfo
  /** The area's conversation. */
  sessionId?: string
  /** The LOCAL workspace id for the pc* channels. */
  workspaceId?: string | null
  /**
   * Review P1-2 ②-2 (UEV-15): the sidebar host has no traffic lights over the
   * content — threaded to ProjectFileViewer's office branch (the project
   * docx/xlsx/pptx header drops the spacer and keeps its controls at narrow
   * panes, same as the local file tab). The popout host keeps the default
   * chrome.
   */
  embedded?: boolean
}

/** A dismissible top notice bar — the version / unverified slot (Q3-A).
 * P3 review (final-q3-a): the ⓘ icon marks the left edge of the notice. */
function NoticeBar({ testId, children, onDismiss }: {
  testId: string
  children: React.ReactNode
  onDismiss: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[12px]"
    >
      <Info className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">{children}</span>
      <button
        type="button"
        aria-label={t('common.close')}
        data-testid={`${testId}-dismiss`}
        onClick={onDismiss}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

/** The failure face: the mapped reason + 重试 (the shared status face — D6). */
function ProjectFileFailureFace({ reason, onRetry }: { reason: ProjectFileFailureReason; onRetry: () => void }) {
  return <ReferenceFailureFace reason={reason} onRetry={onRetry} testId="browser-area-file-project-failure" />
}

/** Rule 15: over the 100 MB render gate — 「文件过大，无法预览」 + the two OS
 * actions (the bytes are on disk; only the in-app render stops). P3 review:
 * the buttons are the ONE shared implementation. */
function TooLargeFace({ path }: { path: string }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid="browser-area-file-project-too-large"
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-muted-foreground">{t('browserArea.file.tooLarge')}</p>
      <FileOsActionButtons path={path} testIdPrefix="browser-area-file-project" />
    </div>
  )
}

/** The spinner-only wait (界面题 2 Q2-C): no percent, no text — the a11y
 * label explains the download. The confirm dialog (when up) floats above it
 * through the hook's Radix portal. */
function DownloadingFace() {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-label={t('browserArea.file.downloading')}
      data-testid="browser-area-file-project-downloading"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6"
    >
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
    </div>
  )
}

export function ProjectFileTabContent({ tab, sessionId, workspaceId, embedded }: ProjectFileTabContentProps) {
  const { t } = useTranslation()
  const source = useProjectFileSource({ tab, sessionId, workspaceId })
  const file = tab.file?.state === 'project' ? tab.file : null
  // POO-450 (U13): the 「已更新」 badge — armed by the recheck's clean
  // auto-rebind, cleared by the sync store's 10s timer.
  const syncState = useProjectFileSyncState(tab.file?.state === 'project' && !tab.url.startsWith('polo-ref://') ? tab.url : null)
  const updatedFlash = syncState?.updatedFlashAt != null

  const [versionNoticeDismissed, setVersionNoticeDismissed] = useState(false)
  const [unverifiedDismissed, setUnverifiedDismissed] = useState(false)
  const [readonlyNoticeDismissed, setReadonlyNoticeDismissed] = useState(false)
  // D6 (staging acceptance): the 「XX 正在编辑」 banner — the edit-lease
  // controller's state (the ONE source; fed by its mount read AND the
  // recheck's observed lease below) publishes up through onLeaseStateChange.
  // Dismissal is THIS tab's memory state only; a NEW holder re-arms it.
  const [leaseHolderBanner, setLeaseHolderBanner] = useState<string | 'generic' | null>(null)
  const [leaseBannerDismissed, setLeaseBannerDismissed] = useState(false)
  const handleLeaseStateChange = useCallback((state: { phase: string; holderName: string | null }) => {
    setLeaseHolderBanner(state.phase === 'held-by-other'
      ? (state.holderName ?? 'generic')
      : null)
  }, [])
  useEffect(() => { setLeaseBannerDismissed(false) }, [leaseHolderBanner])
  // A NEW notice value re-arms its bar (the dismissal is per value, the same
  // per-identity discipline as the recovered notice's per-path memory).
  const versionNoticeKey = source.versionNotice
    ? `${source.versionNotice.referenced}:${source.versionNotice.current}`
    : ''
  useEffect(() => { setVersionNoticeDismissed(false) }, [versionNoticeKey])
  useEffect(() => {
    if (!source.unverified) setUnverifiedDismissed(false)
  }, [source.unverified])

  // POO-450 (U12): the read-only reason verdicts. Two silent reads (the
  // asset's lifecycle state; this user's project write capability) plus the
  // session's plan mode; any failure keeps the verdicts unset — the notice
  // simply never fires (degrade open, UEE-34 discipline).
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)
  // POO-565: the read-only gate is the session plan overlay (no longer the 'safe' mode).
  const planMode = sessionId ? sessionMetaMap.get(sessionId)?.planMode === true : false
  const [assetVerdict, setAssetVerdict] = useState<{ status?: string; trashedAt?: string | null } | null>(null)
  const [policyVerdict, setPolicyVerdict] = useState<{ role?: 'owner' | 'manager' | 'member'; canShare?: boolean } | null>(null)
  const scopeKey = file && workspaceId && file.productSpaceId && file.projectId
    ? `${workspaceId}:${file.productSpaceId}:${file.projectId}:${file.assetId}`
    : null
  useEffect(() => {
    if (!scopeKey) return
    let cancelled = false
    setAssetVerdict(null)
    setPolicyVerdict(null)
    const api = window.electronAPI
    void (async () => {
      try {
        if (typeof api?.pcGetAsset === 'function' && file) {
          const detail = await api.pcGetAsset({
            workspaceId: workspaceId!,
            productSpaceId: file.productSpaceId!,
            projectId: file.projectId!,
            assetId: file.assetId,
          })
          if (!cancelled) setAssetVerdict({ status: detail.asset?.status, trashedAt: detail.asset?.trashedAt ?? null })
        }
      } catch {
        // No verdict — the notice stays hidden.
      }
      try {
        if (typeof api?.pcListCapabilities === 'function' && file) {
          const capabilities = await api.pcListCapabilities({
            workspaceId: workspaceId!,
            productSpaceId: file.productSpaceId!,
            projectId: file.projectId!,
          })
          if (!cancelled) setPolicyVerdict({ role: capabilities.role, canShare: capabilities.canShare })
        }
      } catch {
        // No verdict — the notice stays hidden.
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey])

  const readonlyNoticeKey = projectFileTabNoticeReason({
    assetStatus: assetVerdict?.status,
    trashedAt: assetVerdict?.trashedAt,
    role: policyVerdict?.role,
    canShare: policyVerdict?.canShare,
    planMode,
  })
  useEffect(() => { setReadonlyNoticeDismissed(false) }, [readonlyNoticeKey])

  // P2 review: the viewer header's close closes THIS tab (same as the local
  // file tab's viewer); without the area's conversation it cannot act.
  const closeTab = useCallback(() => {
    if (!sessionId) return
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id }).catch(() => {})
  }, [sessionId, tab.id])

  if (!file) return null
  const oversized = typeof tab.sizeBytes === 'number' && tab.sizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES
  const waiting = source.phase === 'downloading' || source.phase === 'confirm'

  // P3 review: a FAILED recheck's definite verdict (没有权限 / 已删除 / 回收站)
  // shows ITS copy in the unverified slot; everything else keeps the generic
  // 「未能确认版本」 line.
  const unverifiedByReason = source.recheckFailureReason === 'forbidden'
    || source.recheckFailureReason === 'trashed'
    || source.recheckFailureReason === 'notFound'

  return (
    <div data-testid="browser-area-file-project" className="relative flex h-full min-h-0 w-full flex-col bg-background">
      {source.confirmElement}
      {waiting ? (
        <DownloadingFace />
      ) : source.phase === 'failure' ? (
        <ProjectFileFailureFace reason={source.failureReason ?? 'unknown'} onRetry={source.retry} />
      ) : oversized ? (
        <TooLargeFace path={tab.url} />
      ) : (
        <>
          {updatedFlash && (
            <div
              role="status"
              data-testid="browser-area-file-project-updated-badge"
              className="flex items-center gap-2 border-b border-border bg-accent/10 px-3 py-1.5 text-[12px] text-accent"
            >
              {t('fileEditor.sync.updated')}
            </div>
          )}
          {leaseHolderBanner !== null && !leaseBannerDismissed && (
            <NoticeBar
              testId="browser-area-file-project-lease-banner"
              onDismiss={() => setLeaseBannerDismissed(true)}
            >
              {leaseHolderBanner === 'generic'
                ? t('fileEditor.lease.heldByOtherGeneric')
                : t('fileEditor.lease.heldByOther', { name: leaseHolderBanner })}
            </NoticeBar>
          )}
          {readonlyNoticeKey && !readonlyNoticeDismissed && (
            <NoticeBar
              testId="browser-area-file-project-readonly-notice"
              onDismiss={() => setReadonlyNoticeDismissed(true)}
            >
              {t(PROJECT_FILE_TAB_NOTICE_KEYS[readonlyNoticeKey])}
            </NoticeBar>
          )}
          {source.versionNotice && !versionNoticeDismissed && (
            <NoticeBar
              testId="browser-area-file-project-version-notice"
              onDismiss={() => setVersionNoticeDismissed(true)}
            >
              {t('browserArea.file.versionNotice', { referenced: source.versionNotice.referenced, current: source.versionNotice.current })}
            </NoticeBar>
          )}
          {source.unverified && !unverifiedDismissed && (
            <NoticeBar
              testId="browser-area-file-project-unverified-notice"
              onDismiss={() => setUnverifiedDismissed(true)}
            >
              {unverifiedByReason
                ? t(`browserArea.file.failure.${source.recheckFailureReason}`)
                : t('browserArea.file.unverifiedVersion')}
            </NoticeBar>
          )}
          <div className="min-h-0 flex-1" data-testid="browser-area-file-project-viewer">
            {/* U4b 复查 (阻塞 1): keyed on the bound path — the shared viewer
                chain (ProjectFileViewer → OfficeDocumentView) holds mount-time
                state, so a same-instance path switch must remount it. The tab
                mirror's `sizeBytes` rides along so the office entry can judge
                the xlsx library cap BEFORE reading (U4b 随批改进 1).
                POO-450 (U8): the 指着说 mount inputs ride along — identity,
                the U12 policy/asset verdicts already read for the notices,
                and the session's plan mode. POO-449 review P1-2: embedded
                threads to the office header for the narrow-pane收缩. */}
            <ProjectFileViewer
              key={tab.url}
              path={tab.url}
              sizeBytes={tab.sizeBytes}
              onClose={closeTab}
              sessionId={sessionId}
              tabId={tab.id}
              embedded={embedded}
              fileEditor={{
                ...(file.productSpaceId && file.projectId
                  ? { project: { productSpaceId: file.productSpaceId, projectId: file.projectId, assetId: file.assetId } }
                  : {}),
                projectPolicy: {
                  ...(policyVerdict?.role ? { myRole: policyVerdict.role } : {}),
                  ...(assetVerdict?.status !== undefined ? { assetStatus: assetVerdict.status } : {}),
                  trashedAt: assetVerdict?.trashedAt ?? null,
                },
                planMode,
                workspaceId,
                // D6: the recheck's observed lease read feeds the lease
                // controller; the controller's state feeds this tab's banner.
                observedEditLease: source.recheckEditLease,
                onLeaseStateChange: handleLeaseStateChange,
              }}
            />
          </div>
        </>
      )}
    </div>
  )
}
