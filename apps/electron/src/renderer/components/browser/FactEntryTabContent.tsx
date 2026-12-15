/**
 * POO-304 (D6, U3) — the FACT ENTRY tab's CONTENT, replacing U2's spinner
 * placeholder for `file.state === 'entry'` (Spec 第八节 / FP-13, 定案 Q6-A):
 *
 * - the entry rides the existing `pcGetEntry` channel (the same usage the
 *   facts page's detail panel has) — the tab is READ-ONLY by design; editing,
 *   history etc. stay on the facts page;
 * - the body renders as PLAIN TEXT (`whitespace-pre-wrap`, the same edition
 *   the facts page uses) — never the Markdown component (the body is
 *   prose, not markup);
 * - there is NO address row (no 「项目事实 · 版本」 line, no path, no copy
 *   button — U2's empty address row with the right-end 「⋯」 is the nav
 *   row's business); 「在事实页打开」 lives in the tab menu (D11);
 * - the referenced version differing from the entry's current version shows
 *   the SAME dismissible notice bar as the project file tab (Q3-A);
 * - the failure faces (deleted / recycled / no permission / offline / no
 *   project context) are the closed reason set with 重试, shared with the
 *   project tab through `ReferenceFailureFace`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, X } from 'lucide-react'
import type { PcEntryDto } from '@polo-ai/shared/admin/project-context-contract'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { ReferenceFailureFace, type ReferenceFailureReason } from './FileTabStatusFaces'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export interface FactEntryTabContentProps {
  tab: BrowserAreaTabInfo
  /** The LOCAL workspace id for the pc* channels. */
  workspaceId?: string | null
}

/** The dto carries the referenced version loosely typed; normalize like the
 * project-file hook does (positive integer or null). */
function normalizeVersion(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null
}

/** A dismissible top notice bar — the same slot the project tab uses (Q3-A). */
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
      <span className="min-w-0 flex-1">{children}</span>
      <button
        type="button"
        aria-label={t('common.close')}
        data-testid={`${testId}-dismiss`}
        onClick={onDismiss}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

/** The spinner-only wait while the entry loads. */
function LoadingFace() {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-label={t('common.loading')}
      data-testid="browser-area-file-entry-loading"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6"
    >
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
    </div>
  )
}

export function FactEntryTabContent({ tab, workspaceId }: FactEntryTabContentProps) {
  const { t } = useTranslation()
  const file = tab.file?.state === 'entry' ? tab.file : null
  const entryId = file?.entryId ?? ''
  const productSpaceId = file?.productSpaceId ?? null
  const projectId = file?.projectId ?? null
  const referencedVersion = normalizeVersion(file?.version)

  const [entry, setEntry] = useState<PcEntryDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [failureReason, setFailureReason] = useState<ReferenceFailureReason | null>(null)
  const [noticeDismissed, setNoticeDismissed] = useState(false)

  const tabRef = useRef(tab)
  tabRef.current = tab
  const workspaceIdRef = useRef(workspaceId)
  workspaceIdRef.current = workspaceId
  const runSeqRef = useRef(0)
  const disposedRef = useRef(false)

  /** The closed-set failure mapping for the entry family — no permission,
   * deleted, offline, sign-in required (P3 review: split from offline; since
   * POO-383 the copy rides the first-class `failure.signinRequired` group), no
   * project context; everything else is unknown. */
  const mapFailure = useCallback((error: unknown): ReferenceFailureReason => {
    const code = readRpcErrorCode(error)
    if (code === 'pc_not_found') return 'notFound'
    if (code === 'pc_forbidden') return 'forbidden'
    // POO-383 (PFR-49): transport loss (offline) vs server outage
    // (serviceUnavailable) split faces.
    if (code === 'pc_network_unreachable') return 'offline'
    if (code === 'pc_service_unavailable') return 'serviceUnavailable'
    if (code === 'pc_signin_required') return 'signin'
    if (code === 'PRODUCT_SPACE_CONTEXT_REQUIRED') return 'noProject'
    return 'unknown'
  }, [])

  const loadEntry = useCallback(async (): Promise<void> => {
    const currentWorkspace = workspaceIdRef.current
    const currentFile = tabRef.current.file
    if (!currentWorkspace || currentFile?.state !== 'entry' || !currentFile.productSpaceId || !currentFile.projectId) {
      setFailureReason('noProject')
      return
    }
    const seq = ++runSeqRef.current
    setLoading(true)
    setFailureReason(null)
    try {
      const response = await window.electronAPI.pcGetEntry({
        workspaceId: currentWorkspace,
        productSpaceId: currentFile.productSpaceId,
        projectId: currentFile.projectId,
        entryId: currentFile.entryId,
      })
      if (disposedRef.current || seq !== runSeqRef.current) return
      setEntry(response.entry)
    } catch (error) {
      if (disposedRef.current || seq !== runSeqRef.current) return
      setEntry(null)
      setFailureReason(mapFailure(error))
    } finally {
      if (!disposedRef.current && seq === runSeqRef.current) setLoading(false)
    }
  }, [mapFailure])

  useEffect(() => {
    disposedRef.current = false
    if (!entryId) return
    void loadEntry()
    return () => {
      disposedRef.current = true
      runSeqRef.current += 1
    }
  }, [entryId, loadEntry])

  if (!file) return null

  const scopeMissing = !workspaceId || !productSpaceId || !projectId
  // A recycled entry reads as 「已进回收站」; deleted arrives as pc_not_found.
  const trashed = entry?.trashedAt ? true : false
  const currentVersion = entry?.version ?? null
  const versionMismatch = referencedVersion !== null && currentVersion !== null && referencedVersion !== currentVersion

  const retry = () => { void loadEntry() }

  return (
    <div data-testid="browser-area-file-entry" className="relative flex h-full min-h-0 w-full flex-col bg-background">
      {scopeMissing ? (
        <ReferenceFailureFace reason="noProject" onRetry={retry} testId="browser-area-file-entry-failure" />
      ) : trashed ? (
        <ReferenceFailureFace reason="trashed" onRetry={retry} testId="browser-area-file-entry-failure" />
      ) : failureReason ? (
        <ReferenceFailureFace reason={failureReason} onRetry={retry} testId="browser-area-file-entry-failure" />
      ) : loading || !entry ? (
        <LoadingFace />
      ) : (
        <>
          {versionMismatch && !noticeDismissed && (
            <NoticeBar
              testId="browser-area-file-entry-version-notice"
              onDismiss={() => setNoticeDismissed(true)}
            >
              {t('browserArea.file.versionNotice', { referenced: referencedVersion, current: currentVersion })}
            </NoticeBar>
          )}
          <div className="min-h-0 flex-1 overflow-auto" data-testid="browser-area-file-entry-body">
            <div className="px-4 py-3">
              <p
                className="m-0 whitespace-pre-wrap break-words text-[13px] leading-[1.7] text-foreground"
                data-testid="browser-area-file-entry-text"
              >
                {entry.body}
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
