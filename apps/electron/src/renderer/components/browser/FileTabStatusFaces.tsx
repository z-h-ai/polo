/**
 * POO-304 (D4) — the file tab's STATUS faces, rendered by FileTabContent's
 * dispatch when a tab carries a `file` sub-state:
 *
 * - `missing`       — 「找不到文件」 + the clicked path + the same-name
 *   candidates found in the session folder (click = open + close this tab)
 *   + 「打开会话文件夹」 (Spec 第五节, FP-16);
 * - `recovered`     — a DISMISSIBLE top notice 「已打开：<找到的路径>」 shown
 *   ABOVE the regular viewer content of the recovered file;
 * - `source-only`   — an explanatory line + the file's source (an
 *   HTML-family file outside the web-render scope never executes — D2);
 * - `project`/`entry` — a SPINNER placeholder in U2 (U3 replaces it with the
 *   full content components; the download choreography lives there).
 *
 * All copy goes through `t()`; the faces render inside BOTH hosts (sidebar
 * pane and the popout carrier) — the tab identity lives in Main, so both
 * roots show the same state.
 */

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, FolderOpen, Loader2, RotateCw, X } from 'lucide-react'
import { CodeBlock } from '@polo-ai/ui'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

/** POO-304 (D4): the closed failure-reason set of a reference tab (project
 * file / fact entry alike). `signin` is the split-out admin session-expired
 * face (P3 review, POO-383: the copy rides the first-class
 * `projectContext.failure.signinRequired.*` group). POO-383 (PFR-49) adds
 * `serviceUnavailable`: a server-side 5xx says 服务暂时不可用 — it is NOT
 * 「连不上服务器」 anymore; only a genuine transport loss reads `offline`. */
export type ReferenceFailureReason =
  | 'offline'
  | 'serviceUnavailable'
  | 'signin'
  | 'forbidden'
  | 'trashed'
  | 'notFound'
  | 'localFailed'
  | 'noProject'
  | 'unknown'

/** The candidate's display name — its file name. */
function candidateFileName(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  return slash === -1 ? normalized : normalized.slice(slash + 1)
}

/** The shared face scaffold: centered column, no chrome. */
function Face({ testId, children, className }: { testId: string; children: React.ReactNode; className?: string }) {
  return (
    <div
      data-testid={testId}
      className={cn('flex h-full min-h-0 flex-col items-center justify-center gap-4 overflow-auto p-6 text-center', className)}
    >
      {children}
    </div>
  )
}

/** A quiet bordered action button — the missing face's folder entry. */
function FaceButton({ testId, onClick, icon, label }: {
  testId: string
  onClick: () => void
  icon: React.ReactNode
  label: string
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {icon}
      {label}
    </button>
  )
}

/**
 * POO-304 (D3 / FP-16): the 「找不到文件」 face. Layout per the spec (and the
 * `final-q4-a-*` 定案图, POO-304 U2 review P2-UI): NO icon above the title;
 * the title, the clicked path, the candidate heading and the candidate rows
 * are all CENTERED; the subfolder hint is a quiet grey suffix right after the
 * file name (not pushed to the row's far end); 「打开会话文件夹」 at the
 * bottom. Without candidates only the first part and the button remain;
 * without a session dir the button is omitted entirely.
 */
export function MissingFileFace({ tab, sessionId }: { tab: BrowserAreaTabInfo; sessionId?: string }) {
  const { t } = useTranslation()
  const file = tab.file?.state === 'missing' ? tab.file : null
  if (!file) return null

  const openCandidate = (candidatePath: string) => {
    if (!sessionId) return
    void window.electronAPI?.browserArea?.openFile?.({ sessionId, path: candidatePath })?.catch(() => {})
    void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: tab.id })?.catch(() => {})
  }

  const openSessionFolder = () => {
    if (!file.sessionDir) return
    void window.electronAPI?.showInFolder?.(file.sessionDir)?.catch(() => {})
  }

  return (
    <Face testId="browser-area-file-missing">
      <div className="min-w-0">
        <p className="text-[13px] font-medium">{t('browserArea.file.notFoundTitle')}</p>
        <p
          className="mt-1 max-w-full truncate text-[12px] text-muted-foreground"
          title={file.requestedPath}
          data-testid="browser-area-file-missing-path"
        >
          {file.requestedPath}
        </p>
      </div>
      {file.candidates.length > 0 && (
        <div className="w-full max-w-sm min-w-0" data-testid="browser-area-file-missing-candidates">
          <p className="text-[11px] text-muted-foreground">{t('browserArea.file.notFoundCandidates')}</p>
          <ul className="mt-1 space-y-0.5">
            {file.candidates.map((candidate) => (
              <li key={candidate.path}>
                <button
                  type="button"
                  data-testid="browser-area-file-missing-candidate"
                  onClick={() => openCandidate(candidate.path)}
                  className="mx-auto flex items-center justify-center gap-2 rounded-[6px] px-2 py-1 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{candidateFileName(candidate.path)}</span>
                  {candidate.dir && (
                    <span className="shrink-0 text-[11px] text-muted-foreground/70">{candidate.dir}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {file.sessionDir && (
        <FaceButton
          testId="browser-area-file-open-session-folder"
          onClick={openSessionFolder}
          icon={<FolderOpen className="size-3.5" aria-hidden="true" />}
          label={t('browserArea.file.openSessionFolder')}
        />
      )}
    </Face>
  )
}

/**
 * POO-304 (D3): the dismissible 「已打开：<找到的路径>」 notice above a
 * recovered tab's regular viewer content. POO-304 U2 (review P3): dismissal
 * is remembered PER PATH at module level — switching away and back must not
 * resurrect a notice the user already closed. 清理批: the set is CAPPED
 * (oldest-evicted FIFO) so a very long session walking many recovered paths
 * cannot grow it without bound — the memory only needs to cover the paths a
 * user actually switches between, not every path since launch.
 */
const DISMISSED_RECOVERED_PATHS_MAX = 200
const dismissedRecoveredPaths = new Set<string>()

function rememberDismissedRecoveredPath(path: string): void {
  // Re-insertion refreshes nothing (a plain Set keeps insertion order), so the
  // eviction below always drops the LONGEST-idle entry — good enough for a
  // bound on a UI nicety; exact LRU bookkeeping would buy nothing.
  if (dismissedRecoveredPaths.has(path)) dismissedRecoveredPaths.delete(path)
  dismissedRecoveredPaths.add(path)
  if (dismissedRecoveredPaths.size > DISMISSED_RECOVERED_PATHS_MAX) {
    const oldest = dismissedRecoveredPaths.values().next().value
    if (oldest !== undefined) dismissedRecoveredPaths.delete(oldest)
  }
}

export function RecoveredNotice({ path }: { path: string }) {
  const { t } = useTranslation()
  const [dismissed, setDismissed] = useState(() => dismissedRecoveredPaths.has(path))
  if (dismissed) return null
  // POO-323: pl-3/pr-1.5 puts the dismiss × on the same right edge as the
  // tab strip's and nav row's last icons (both rows use px-1.5). The ×
  // button box is 24 wide (h-5 w-6 — same box width as those rows' h-7 w-6
  // trailing buttons, not 20) so the 14px glyph centers to the SAME right
  // edge as the neighboring 14px glyphs; row height is unchanged.
  return (
    <div
      role="status"
      data-testid="browser-area-file-recovered-notice"
      className="flex items-center gap-2 border-b border-border bg-muted/40 py-1.5 pl-3 pr-1.5 text-[12px]"
    >
      <span className="min-w-0 flex-1 truncate" title={path}>{t('browserArea.file.recovered', { path })}</span>
      <button
        type="button"
        aria-label={t('common.close')}
        data-testid="browser-area-file-recovered-dismiss"
        onClick={() => {
          rememberDismissedRecoveredPath(path)
          setDismissed(true)
        }}
        className="flex h-5 w-6 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

/** Rule 15: the read gate for the SOURCE face — 100 MB, decimal (Spec 大小 口径:
 * 100MB = 100,000,000 bytes, the same wording as the >50 MB confirm gate and
 * the preview render gate). */
const SOURCE_ONLY_MAX_BYTES = 100_000_000

/**
 * POO-304 (D2 / FP-18): the read-only SOURCE face for an HTML-family file
 * outside the web-render scope — one explanatory line, then the file's
 * source as code. The document is never executed or embedded. POO-304 U2
 * (review P3 / rule 15): a file over the 100 MB gate shows the 「文件过大」
 * face instead of attempting a read (`file.READ` has no size cap of its own).
 */
export function SourceOnlyFace({ tab }: { tab: BrowserAreaTabInfo }) {
  const { t } = useTranslation()
  const path = tab.url
  const oversized = typeof tab.sizeBytes === 'number' && tab.sizeBytes > SOURCE_ONLY_MAX_BYTES
  const [read, setRead] = useState<{ content: string | null; error?: string } | null>(null)

  useEffect(() => {
    if (oversized) return
    let cancelled = false
    setRead(null)
    window.electronAPI?.readFile?.(path)
      .then((content) => { if (!cancelled) setRead({ content }) })
      .catch(() => { if (!cancelled) setRead({ content: '', error: t('chat.unknownError') }) })
    return () => { cancelled = true }
  }, [path, t, oversized])

  return (
    <div data-testid="browser-area-file-source-only" className="flex h-full min-h-0 w-full flex-col">
      <div role="status" className="border-b border-border px-3 py-1.5 text-[12px] text-muted-foreground">
        {t('browserArea.file.sourceOnlyNotice')}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {oversized ? (
          <div role="status" className="flex h-full items-center justify-center text-xs text-muted-foreground" data-testid="browser-area-file-source-too-large">
            {t('browserArea.file.tooLarge')}
          </div>
        ) : read === null ? (
          <div role="status" className="text-xs text-muted-foreground">{t('common.loading')}</div>
        ) : read.error ? (
          <div role="alert" className="text-xs"><p>{read.error}</p></div>
        ) : (
          <CodeBlock code={read.content ?? ''} language="html" />
        )}
      </div>
    </div>
  )
}

/**
 * POO-304 (D4): the U2 placeholder for unbound reference tabs — a spinner
 * only (界面题 2 Q2-C: no percent, no text; the accessibility label explains
 * the wait). U3 swaps this for the full download + content components; it
 * stays as the defensive face for a marker address that carries no file
 * sub-state.
 */
export function ReferencePendingFace({ tab }: { tab: BrowserAreaTabInfo }) {
  const { t } = useTranslation()
  const state = tab.file?.state
  if (state !== 'project' && state !== 'entry') return null
  return (
    <div
      role="status"
      aria-label={t('browserArea.file.downloading')}
      data-testid="browser-area-file-ref-pending"
      data-ref-state={state}
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6"
    >
      <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden="true" />
    </div>
  )
}

/**
 * POO-304 (D5/D6, U3): the reference FAILURE face shared by the project-file
 * and fact-entry tab contents — the mapped reason line + 重试, inside the tab
 * (never a window.alert). The reason → copy mapping is the closed set above
 * (`browserArea.file.failure.*`).
 */
export function ReferenceFailureFace({ reason, onRetry, testId = 'browser-area-file-ref-failure' }: {
  reason: ReferenceFailureReason
  onRetry: () => void
  /** Override when the host needs its own assertion hook (the project tab's U3 tests). */
  testId?: string
}) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      data-testid={testId}
      data-failure-reason={reason}
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-auto p-6 text-center"
    >
      {/* POO-383: the signin reason renders the FIRST-CLASS sign-in copy
          (`projectContext.failure.signinRequired.message`) — the same group
          the file page and the members panel render. */}
      <p className="text-[13px] text-muted-foreground">
        {reason === 'signin'
          ? t('projectContext.failure.signinRequired.message')
          : t(`browserArea.file.failure.${reason}`)}
      </p>
      <button
        type="button"
        data-testid={`${testId}-retry`}
        onClick={onRetry}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <RotateCw className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.retry')}
      </button>
    </div>
  )
}
