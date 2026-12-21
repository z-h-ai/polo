/**
 * POO-450 (U11) — the file area's 「历史版本」 panel for LOCAL/SESSION file
 * tabs. The ⋯ menu's last item flips `fileTabHistoryPanelAtomFamily(tab.id)`;
 * FileTabContent overlays this panel INSIDE the file area's own DOM — never a
 * body portal (Plan invariant 6) — and FileDocSlot withdraws the native embed
 * while it is up (same POO-198 layering discipline as the source overlay).
 *
 * List = one version per save (SC/file-edit/file-history through
 * `file:edit history list`, newest first) with a source label per entry
 * (自己保存 / 助手改的 / 撤销 / 回到这一版 / 合并), the 「当前」 marker and
 * 「回到这一版」 on every older entry — `history restore` rides the SAME
 * write pipeline (reason 'restore'); when the file still has unwritten
 * changes a confirm dialog comes first (a restore must not silently discard
 * them). Entries over FILE_HISTORY_LARGE_ENTRY_BYTES are disabled with the
 * explanation up front; a non-UTF-8 blob is refused by the pipeline and the
 * mapped copy explains it (the list carries no decode verdict).
 *
 * PROJECT file tabs never render this panel (裁决 3: they keep the existing
 * read-only/download project version records) — the guard below refuses to
 * even read local history for one.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { toast } from 'sonner'
import type { FileEditRequest, FileEditResponse, FileHistoryEntry, FileWriteTextResult } from '@polo-ai/shared/protocol'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import * as fileEditorRegistry from './fileEditorRegistry'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { fileTabPathFromUrl, isFileTabUnboundReference } from '../browser/file-tab-menu-items'

/** History keeps only the initial snapshot past this size; restoring such a
 * blob would blow the write cap anyway — the row is disabled up front (U11). */
export const FILE_HISTORY_LARGE_ENTRY_BYTES = 25 * 1024 * 1024

/** P2 (确认): office/pdf files are stored as BLOBS — the pipeline refuses a
 * restore with `not-utf8`, so the button is disabled up front with the same
 * explanation (回到这一版 for these formats never worked). */
const HISTORY_NOT_UTF8_EXTENSIONS = /\.(docx?|xlsx?|pptx?|pdf|pages|numbers|key|odt|ods|odp)$/i

function isOfficeEntryPath(path: string): boolean {
  return HISTORY_NOT_UTF8_EXTENSIONS.test(path)
}

/** The i18n key per history reason (U11 source labels — the wire's closed
 * reason set; 「当前」 marks the current entry instead of an initial row). */
export const HISTORY_REASON_LABEL_KEYS: Record<FileHistoryEntry['reason'], string> = {
  'self-save': 'fileEditor.history.source.selfSave',
  'ai-edit': 'fileEditor.history.source.aiEdit',
  undo: 'fileEditor.history.source.undo',
  restore: 'fileEditor.history.source.restore',
  merge: 'fileEditor.history.source.merge',
  revert: 'fileEditor.history.source.revert',
}

interface HistoryVersionsPanelProps {
  tab: BrowserAreaTabInfo
  onClose: () => void
}

interface PanelState {
  loading: boolean
  error: boolean
  entries: FileHistoryEntry[]
  currentId: string | null
}

const INITIAL_STATE: PanelState = { loading: true, error: false, entries: [], currentId: null }

/** Time label: month/day + hh:mm in the UI language (history is time-of-day
 * granular — one version per save). */
function formatSavedAt(savedAt: number, language: string | undefined): string {
  const date = new Date(savedAt)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(language || undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

/** Byte label in the shared project-context format (the same vocabulary the
 * version records use). */
function formatEntrySize(t: (key: string, options?: Record<string, unknown>) => string, sizeBytes: number): string {
  if (sizeBytes < 1024) return t('projectContext.size.bytes', { value: sizeBytes })
  if (sizeBytes < 1024 * 1024) return t('projectContext.size.kilobytes', { value: Math.round(sizeBytes / 1024) })
  return t('projectContext.size.megabytes', { value: Math.round((sizeBytes / (1024 * 1024)) * 10) / 10 })
}

/** U11 guard (裁决 3): reference/project/entry tabs never get the LOCAL
 * history panel; a `missing` tab's menu offers no history item either
 * (defensive null). A `source-only` tab IS a local file with history — its
 * menu offers the item, so the panel serves it like any other. */
export function historyPanelPathFor(tab: BrowserAreaTabInfo): string | null {
  if (tab.kind !== 'file-html') return null
  const state = tab.file?.state
  if (state === 'project' || state === 'entry' || state === 'missing') return null
  if (isFileTabUnboundReference(tab.url)) return null
  return fileTabPathFromUrl(tab.url)
}

function bridge(): {
  fileEdit(request: FileEditRequest): Promise<FileEditResponse>
} | null {
  const api = (window as unknown as { electronAPI?: { fileEdit?: unknown } }).electronAPI
  if (!api || typeof api.fileEdit !== 'function') return null
  return api as unknown as { fileEdit(request: FileEditRequest): Promise<FileEditResponse> }
}

export function HistoryVersionsPanel({ tab, onClose }: HistoryVersionsPanelProps) {
  const { t, i18n } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const path = historyPanelPathFor(tab)
  const [state, setState] = useState<PanelState>(INITIAL_STATE)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    if (!path) return
    const request = ++seqRef.current
    const api = bridge()
    if (!api) {
      setState({ loading: false, error: true, entries: [], currentId: null })
      return
    }
    setState((prev) => ({ ...prev, loading: true, error: false }))
    try {
      const response = await api.fileEdit({ op: 'history', action: 'list', path })
      if (request !== seqRef.current || response.op !== 'history') return
      if (!('entries' in response.result)) return
      // Store order is oldest-first; the panel reads newest first.
      const entries = [...response.result.entries].reverse()
      setState({ loading: false, error: false, entries, currentId: response.result.currentId })
    } catch (error) {
      if (request !== seqRef.current) return
      console.error('History list failed:', error)
      setState({ loading: false, error: true, entries: [], currentId: null })
    }
  }, [path])

  useEffect(() => {
    if (!path) return
    void refresh()
    return () => { seqRef.current += 1 }
  }, [path, refresh])

  const restore = useCallback(async (entry: FileHistoryEntry) => {
    if (!path || restoringId) return
    // 还没写回的修改 → confirm first: the restore overwrites the file with the
    // chosen version, so pending editor content would be silently lost.
    const dirty = fileEditorRegistry.hasUnwrittenChanges(
      fileEditorRegistry.getWrittenBaseline(path)?.content ?? null,
      fileEditorRegistry.getPendingContent(path),
    )
    if (dirty) {
      const confirmed = await requestConfirm({
        testId: 'file-history-restore-confirm',
        title: t('fileEditor.history.restoreConfirmTitle'),
        description: t('fileEditor.history.restoreConfirmBody'),
        confirmLabel: t('fileEditor.history.restore'),
        destructive: true,
      })
      if (!confirmed) return
    }
    setRestoringId(entry.id)
    try {
      const api = bridge()
      if (!api) return
      // P2: the restore rides the SAME CAS guard as every write — the
      // registry's known rev (the current disk bytes). A file changed
      // externally since the last write/read answers `conflict` instead of
      // silently overwriting the external change (冲突分支可达).
      const baseRev = fileEditorRegistry.getWriteMeta(path).baseRev
      const response = await api.fileEdit({
        op: 'history', action: 'restore', path, id: entry.id,
        ...(baseRev ? { baseRev } : {}),
      })
      if (response.op !== 'history') return
      const result = response.result as FileWriteTextResult
      if (result.status === 'written') {
        toast.success(t('fileEditor.history.restoredToast', { time: formatSavedAt(entry.savedAt, i18n.resolvedLanguage) }))
        // P2: adopt the restored bytes as the clean baseline so a mounted
        // editor face re-seeds from the RESTORED content (the next save does
        // not resurrect the discarded content through a stale baseline).
        try {
          const read = await api.fileEdit({ op: 'readText', path })
          if (read.op === 'readText' && read.result.status === 'ok') {
            fileEditorRegistry.resyncWrittenBaseline(path, {
              content: read.result.content,
              rev: read.result.rev,
              eol: read.result.eol,
              bom: read.result.bom,
            })
          }
        } catch {
          // The bump below still lets the faces re-read the disk themselves.
        }
        // POO-450 (U13): 还原 → 立即上传 — the write went through the
        // pipeline directly (not the autosave engine), so the sync
        // controller learns about it through the reason-carrying bump.
        fileEditorRegistry.bumpContentRevision(path, 'restore')
      } else if (result.status === 'refused' && result.reason === 'too-large') {
        toast.error(t('fileEditor.history.refusedTooLarge'))
      } else if (result.status === 'refused' && result.reason === 'not-utf8') {
        toast.error(t('fileEditor.history.refusedNotUtf8'))
      } else if (result.status === 'conflict') {
        fileEditorRegistry.reportConflict(path, result.currentRev)
        toast.error(t('fileEditor.history.restoreConflict'))
      } else {
        toast.error(t('fileEditor.history.restoreFailed'))
      }
    } catch (error) {
      console.error('History restore failed:', error)
      toast.error(t('fileEditor.history.restoreFailed'))
    } finally {
      setRestoringId(null)
      void refresh()
    }
  }, [path, restoringId, requestConfirm, t, i18n.resolvedLanguage, refresh])

  // 裁决 3 guard: a project/entry tab renders NOTHING and never reads local
  // history (the ⋯ menu never offers the item there either).
  if (!path) return null

  return (
    <div
      role="dialog"
      aria-label={t('fileEditor.history.title')}
      data-testid="file-history-panel"
      className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background"
    >
      {confirmElement}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="truncate text-[13px] font-medium text-foreground">{t('fileEditor.history.title')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          data-testid="file-history-panel-close"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2" data-testid="file-history-list">
        {state.loading && (
          <p role="status" className="px-2 py-4 text-center text-[12px] text-muted-foreground" data-testid="file-history-loading">
            {t('common.loading')}
          </p>
        )}
        {state.error && (
          <p role="alert" className="px-2 py-4 text-center text-[12px] text-destructive" data-testid="file-history-error">
            {t('fileEditor.history.loadFailed')}
          </p>
        )}
        {!state.loading && !state.error && state.entries.length === 0 && (
          <p className="px-2 py-4 text-center text-[12px] text-muted-foreground" data-testid="file-history-empty">
            {t('fileEditor.history.empty')}
          </p>
        )}
        {!state.loading && !state.error && state.entries.map((entry) => {
          const current = entry.id === state.currentId
          const tooLarge = entry.sizeBytes > FILE_HISTORY_LARGE_ENTRY_BYTES
          // P2: office/pdf history blobs never restore (not-utf8) — disabled
          // up front with the same explanation the refusal would toast.
          const notUtf8 = isOfficeEntryPath(path ?? '')
          const notRestorable = tooLarge || notUtf8
          // P3 (轮 A added `initial`): the file's FIRST snapshot shows the
          // 「初始」 source label whatever write created it.
          const sourceLabel = entry.initial
            ? t('fileEditor.history.source.initial')
            : t(HISTORY_REASON_LABEL_KEYS[entry.reason])
          return (
            <div
              key={entry.id}
              data-testid={`file-history-row-${entry.id}`}
              data-current={current ? 'true' : 'false'}
              className={cn(
                'flex items-center gap-2 rounded-[8px] px-2 py-1.5 text-[12px]',
                current && 'bg-foreground/[0.03]',
              )}
            >
              <span className={cn('shrink-0 font-medium', current ? 'text-accent' : 'text-foreground')}>
                {sourceLabel}
              </span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {formatSavedAt(entry.savedAt, i18n.resolvedLanguage)}
                <span aria-hidden="true"> · </span>
                {formatEntrySize(t, entry.sizeBytes)}
              </span>
              {current ? (
                <span className="shrink-0 text-[11px] text-muted-foreground/70" data-testid="file-history-current-marker">
                  {t('fileEditor.history.current')}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={notRestorable || restoringId !== null}
                  title={tooLarge
                    ? t('fileEditor.history.refusedTooLarge')
                    : notUtf8
                      ? t('fileEditor.history.refusedNotUtf8')
                      : undefined}
                  onClick={() => { void restore(entry) }}
                  data-testid={`file-history-restore-${entry.id}`}
                  className="shrink-0 rounded-[8px] border border-border px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-foreground/5 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('fileEditor.history.restore')}
                </button>
              )}
            </div>
          )
        })}
        {!state.loading && !state.error && state.entries.some((entry) => entry.sizeBytes > FILE_HISTORY_LARGE_ENTRY_BYTES) && (
          <p className="px-2 pt-1 text-[11px] text-muted-foreground/70" data-testid="file-history-large-hint">
            {t('fileEditor.history.largeEntryHint')}
          </p>
        )}
      </div>
    </div>
  )
}
