/**
 * POO-450 (U13): the project-sync cards in the anchored layer (the file
 * area's own DOM — never a body portal), rendered by FileEditorMount beside
 * the U9 result layer:
 *
 * - publish CAS conflict (`pc_revision_conflict`) → the remote-update
 *   three-option card: 保留我的并合并 / 用新版本 / 看看差别. 「看看差别」
 *   opens the diff panel — markdown renders the unified diff through
 *   LazyMarkdownDiffBlock, office lists the change records (改动记录清单).
 * - a newer server version + unwritten edits (the tab recheck's Q4-A
 *   finding) → the assistant-version card: 保留我的并合并 / 用助手的版本 /
 *   两份都留.
 *
 * Every resolution clears its card; a failed merge/fetch keeps the card up
 * with the error line so the user can pick another option.
 */

import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { LazyMarkdownDiffBlock } from '@polo-ai/ui/markdown'
import { useViewerChromeLayout } from '@polo-ai/ui'
import { AnchoredLayer, useAnchoredLayerRect } from './AnchoredLayer'
import { ThreeOptionCard } from './ThreeOptionCard'
import { formatChangeLocate, flattenActiveChangeRecords } from './ai-change-model'
import { useFileEditorContext } from './FileEditorContext'
import { closeDiffView, publishNow, useProjectFileSyncState } from './useProjectFileSync'
import type { FileEditorRegistrySnapshot } from './fileEditorRegistry'
import { cn } from '@/lib/utils'

const CARD_WIDTH = 400

export function ProjectFileSyncCards({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const editor = useFileEditorContext()
  const sync = editor.sync
  const snapshot = sync.snapshot
  const conflict = snapshot?.conflict ?? null
  const incoming = snapshot?.incoming ?? null
  const diff = snapshot?.diff ?? null
  const merging = snapshot?.phase === 'merging'
  if (!snapshot?.hasProject) return null
  if (!conflict && !incoming && !diff) return null

  return (
    <AnchoredLayer containerRef={containerRef}>
      {(layerRect) => (
        <div
          data-file-editor-sync-layer=""
          className="pointer-events-auto absolute right-2 top-2 z-10 flex w-[min(420px,calc(100%-16px))] flex-col gap-2"
          style={{ top: 8, right: 8, maxWidth: Math.max(280, (layerRect?.width ?? 400) - 16) }}
        >
          {conflict ? (
            <PublishConflictCard editor={editor} merging={merging} />
          ) : null}
          {!conflict && incoming ? <IncomingVersionCard editor={editor} merging={merging} /> : null}
          {diff ? <DiffPanel editor={editor} snapshot={editor.snapshot} /> : null}
        </div>
      )}
    </AnchoredLayer>
  )
}

type Editor = ReturnType<typeof useFileEditorContext>

/** The failure line under the card (merge/fetch failures keep the card up). */
function SyncErrorLine({ failed }: { failed: boolean }) {
  const { t } = useTranslation()
  if (!failed) return null
  return <div className="px-1 pt-1 text-[12px] text-destructive">{t('fileEditor.sync.actionFailed')}</div>
}

function MergingLine() {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-2 px-1 pt-1 text-[12px] text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      <span>{t('fileEditor.sync.merging')}</span>
    </div>
  )
}

function PublishConflictCard({ editor, merging }: { editor: Editor; merging: boolean }) {
  const sync = editor.sync
  const conflict = sync.snapshot?.conflict ?? null
  const diff = sync.snapshot?.diff ?? null
  return (
    <div data-testid="file-editor-publish-conflict-card">
      <ThreeOptionCard
        variant="remote-update"
        fileName={editor.fileName}
        actions={{
          onKeepMineAndMerge: () => { void sync.keepMineAndMerge() },
          onUseTheirs: () => { void sync.useNewVersion() },
          onInspect: () => { void sync.inspectDiff() },
        }}
      />
      {merging && !diff ? <MergingLine /> : null}
      <SyncErrorLine failed={conflict !== null && (sync.snapshot?.lastError ?? null) !== null} />
    </div>
  )
}

function IncomingVersionCard({ editor, merging }: { editor: Editor; merging: boolean }) {
  const sync = editor.sync
  const incoming = sync.snapshot?.incoming ?? null
  return (
    <div data-testid="file-editor-incoming-version-card">
      <ThreeOptionCard
        variant="assistant-version"
        fileName={editor.fileName}
        actions={{
          onKeepMineAndMerge: () => { void sync.keepMineAndMerge() },
          onUseTheirs: () => { void sync.useNewVersion() },
          onInspect: () => { void sync.keepBoth() },
        }}
      />
      {merging ? <MergingLine /> : null}
      <SyncErrorLine failed={incoming !== null && (sync.snapshot?.lastError ?? null) !== null} />
    </div>
  )
}

/** 「看看差别」 — the unified diff (markdown) or the record list (office). */
function DiffPanel({ editor, snapshot }: { editor: Editor; snapshot: FileEditorRegistrySnapshot | null }) {
  const { t } = useTranslation()
  const diff = editor.sync.snapshot?.diff ?? null
  if (!diff) return null
  const records = snapshot ? flattenActiveChangeRecords(snapshot.changeSets) : []
  return (
    <div
      data-testid="file-editor-sync-diff-panel"
      className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-surface p-3 shadow-minimal"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-foreground">{t('fileEditor.conflict.inspectDiff')}</span>
        <button
          type="button"
          data-testid="file-editor-sync-diff-close"
          onClick={() => closeDiffView(editor.realPath)}
          className="flex h-5 w-5 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05]"
          aria-label={t('common.close')}
        >
          ✕
        </button>
      </div>
      {diff.diffText ? (
        <div data-testid="file-editor-sync-diff-markdown" className="max-h-[50vh] overflow-auto text-left">
          <LazyMarkdownDiffBlock code={diff.diffText} />
        </div>
      ) : (
        <ul data-testid="file-editor-sync-diff-records" className="flex flex-col gap-1.5 text-left">
          {records.slice(0, 50).map((record, index) => (
            <li key={`${record.id}-${index}`} className="rounded-md border border-border px-2 py-1.5 text-[12px]">
              <span className="text-muted-foreground">{formatChangeLocate(record, (key, values) => t(key, values))}</span>
              <span className="ml-2 text-foreground">{record.before}</span>
              <span className="mx-1 text-muted-foreground">→</span>
              <span className="text-foreground">{record.after}</span>
            </li>
          ))}
          {records.length === 0 ? (
            <li className="text-[12px] text-muted-foreground">{t('fileEditor.sync.noRecords')}</li>
          ) : null}
        </ul>
      )}
    </div>
  )
}

/**
 * 「未同步到项目 · 重试」 — the project sync header chip (Plan 接口 F), the
 * sibling of the save-status chip in the editor faces. Renders nothing while
 * the file is synced/uploading. POO-585 (U11, plan §2.3): inside a tabbed
 * host the layout ladder's syncChipCompact flag swaps it to the compact
 * 「未同步」 form (new key fileEditor.sync.notSyncedCompact) — still clickable.
 */
export function SyncStatusChip({ realPath, className }: { realPath: string; className?: string }) {
  const { t } = useTranslation()
  const snapshot = useProjectFileSyncState(realPath)
  const viewerChromeLayout = useViewerChromeLayout()
  const compact = viewerChromeLayout?.syncChipCompact === true
  if (!snapshot?.hasProject) return null
  if (snapshot.phase !== 'failed' || snapshot.conflict || snapshot.incoming) return null
  return (
    <button
      type="button"
      data-testid="file-editor-sync-status"
      data-sync-state="failed"
      onClick={() => publishNow(realPath, 'self-save')}
      className={cn('text-[11px] text-destructive underline-offset-2 hover:underline', className)}
    >
      {compact ? (
        t('fileEditor.sync.notSyncedCompact')
      ) : (
        <>
          {t('fileEditor.sync.notSynced')}
          <span className="mx-1">·</span>
          {t('fileEditor.sync.retry')}
        </>
      )}
    </button>
  )
}
