import * as React from 'react'
import { useTranslation } from 'react-i18next'
import * as Icons from 'lucide-react'
import { toast } from 'sonner'
import type { PcEntryDto, PcEntrySummaryDto } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { useAppShellContext } from '@/context/AppShellContext'
import { useRegisterDismissibleLayer } from '@/context/DismissibleLayerContext'
import { cn } from '@/lib/utils'
import { FactDetailPanel } from './FactDetailPanel'
import { FactListItem } from './FactListItem'
import {
  factsErrorKey,
  useProjectFacts,
  type FactItem,
  type FactKind,
} from './useProjectFacts'
import type { PcScope } from './useProjectAssets'

/**
 * POO-261 D13: the facts page — ONE list with the 全部/条目/文件 segment
 * filter, the search box, and 已归档/回收站 as right-end toggles in the
 * filter row (same position as the files page's trash entry, 视觉定案).
 * Clicking a row opens the detail at its right (wide) or as a list-covering
 * detail with a back button (compact — Esc returns, the state lives HERE in
 * the pane). The 新建事实 button opens the create editor in the same detail
 * spot. Every mutation re-syncs the list through useProjectFacts' refresh.
 */

const FACT_KINDS: readonly FactKind[] = ['all', 'entries', 'files']

export interface ProjectFactsPaneProps {
  scope: PcScope
  /** False pauses the light poll + refreshes while the tab is hidden. */
  active?: boolean
  /** 「在文件页查看」 — switches to the files view (wired from ChatPage's
   * setProjectTab). */
  onOpenInFiles: () => void
  /**
   * POO-261 C7/D12: the 「参考了」 entry jump — a fresh object per click (the
   * nonce-bearing reference ChatPage hands over), so the SAME entry can be
   * re-jumped. The pane first RESETS the page (active view, 全部 segment,
   * cleared search — a jump into a narrowed view would target a row that is
   * not rendered), then opens the entry's detail once the list carries it.
   */
  initialEntryId?: { id: string } | null
  /**
   * POO-261 review fix (F8): acknowledges the jump — the pane has taken the
   * request over (reset issued, open pending), so the host can clear its own
   * jump state.
   */
  onInitialEntryConsumed?: () => void
}

export function ProjectFactsPane({ scope, active = true, onOpenInFiles, initialEntryId, onInitialEntryConsumed }: ProjectFactsPaneProps) {
  const { t } = useTranslation()
  const appShell = useAppShellContext()
  const isCompactMode = appShell.isCompactMode ?? false
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const facts = useProjectFacts({ scope, enabled: true, active })
  const [selected, setSelected] = React.useState<FactItem | null>(null)
  const [creating, setCreating] = React.useState(false)
  const onInitialEntryConsumedRef = React.useRef(onInitialEntryConsumed)
  onInitialEntryConsumedRef.current = onInitialEntryConsumed

  // POO-261 review fix (F8): the jump RESETS the page first (active view, 全部
  // segment, cleared search) and then waits for the target in the re-read
  // list. The request object reference is the guard — a second click on the
  // SAME entry hands over a fresh object and jumps again. Consumed here (the
  // pending open lives in the state below), so the host's copy can be cleared.
  const [pendingEntryRequest, setPendingEntryRequest] = React.useState<{ id: string } | null>(null)
  const lastHandledRequestRef = React.useRef<{ id: string } | null>(null)
  React.useEffect(() => {
    if (!initialEntryId || initialEntryId === lastHandledRequestRef.current) return
    lastHandledRequestRef.current = initialEntryId
    setPendingEntryRequest(initialEntryId)
    if (facts.view !== 'active') facts.setView('active')
    if (facts.kind !== 'all') facts.setKind('all')
    if (facts.q !== '') facts.setQ('')
    onInitialEntryConsumedRef.current?.()
  }, [initialEntryId, facts.view, facts.kind, facts.q])

  // Honor the pending jump once the list has settled and carries the entry
  // (a later list refresh never re-opens it — the pending state is cleared).
  React.useEffect(() => {
    if (!pendingEntryRequest) return
    if (facts.loading) return
    const hit = facts.items.find(item => item.kind === 'entry' && item.entry.id === pendingEntryRequest.id)
    if (hit && hit.kind === 'entry') {
      setPendingEntryRequest(null)
      setCreating(false)
      setSelected(hit)
    }
  }, [pendingEntryRequest, facts.loading, facts.items])

  const closeDetail = React.useCallback(() => {
    setCreating(false)
    setSelected(null)
  }, [])

  // A view/segment switch re-targets the list — the open detail may no longer
  // belong to what is shown (e.g. an entry selected in active, now in trash).
  React.useEffect(() => {
    closeDetail()
  }, [facts.view, facts.kind, closeDetail])

  const detailOpen = creating || selected !== null

  // Compact: the detail covers the list, so it owns Esc through the shared
  // dismissible-layer bridge — the action registry's projectContextBack
  // yields while the layer is open (PanelStackContainer's overlay contract),
  // and the history popover's own capture-phase listener still wins first.
  useRegisterDismissibleLayer(
    isCompactMode && active && detailOpen
      ? { id: 'pc-facts-compact-detail', type: 'custom' as const, isOpen: true, close: closeDetail }
      : null,
  )

  const refresh = React.useCallback(() => {
    void facts.refresh()
  }, [facts])

  const handleQuickArchive = (entry: PcEntrySummaryDto) => {
    window.electronAPI.pcArchiveEntry({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: entry.id,
      input: { expectedRevision: entry.revision },
    }).then(() => {
      toast.success(t('projectContext.toast.entryArchived'))
      refresh()
    }).catch((error: unknown) => {
      toast.error(t(factsErrorKey(error)))
    })
  }

  // Destructive move to trash: the explicit second ask (Apple HIG) names the
  // entry and the retention semantics before anything is sent.
  const handleQuickDelete = (entry: PcEntrySummaryDto) => {
    void requestConfirm({
      testId: 'pc-entry-delete-confirm',
      title: t('projectContext.entryDelete.title', { title: entry.title }),
      description: t('projectContext.entryDelete.description'),
      confirmLabel: t('projectContext.entryDelete.confirm'),
      cancelLabel: t('projectContext.entry.cancel'),
      onConfirm: async () => {
        try {
          await window.electronAPI.pcDeleteEntry({
            workspaceId: scope.workspaceId,
            productSpaceId: scope.productSpaceId,
            projectId: scope.projectId,
            entryId: entry.id,
            input: { expectedRevision: entry.revision },
          })
          toast.success(t('projectContext.toast.trashed'))
          refresh()
        } catch (error) {
          throw new Error(t(factsErrorKey(error)))
        }
      },
    })
  }

  const handleCreated = (created: PcEntryDto) => {
    // The created entry becomes the open detail; the list re-syncs.
    setCreating(false)
    setSelected({ kind: 'entry', entry: created })
    refresh()
  }

  const filtered = facts.debouncedQ.length > 0 || facts.kind !== 'all'

  const detailPanel = (variant: 'wide' | 'compact') => (
    <FactDetailPanel
      scope={scope}
      selection={selected}
      createMode={creating}
      onBack={variant === 'compact' ? closeDetail : undefined}
      onClose={variant === 'wide' ? closeDetail : undefined}
      onChanged={refresh}
      onCreated={handleCreated}
      onOpenInFiles={onOpenInFiles}
    />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2" data-testid="pc-facts-pane">
      {/* Toolbar: search / new fact */}
      <div className="flex items-center gap-2">
        <div className="relative min-w-[180px] flex-1">
          <Icons.Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={facts.q}
            onChange={(event) => facts.setQ(event.target.value)}
            placeholder={t('projectContext.facts.searchPlaceholder')}
            className="h-8 pl-8"
            data-testid="pc-facts-search"
          />
        </div>
        <Button
          className="h-8 gap-1.5 px-3 text-[12px]"
          onClick={() => {
            closeDetail()
            setCreating(true)
          }}
          data-testid="pc-facts-new"
        >
          <Icons.Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t('projectContext.facts.newEntry')}
        </Button>
      </div>

      {/* Filter row: segments left, 已归档/回收站 right (视觉定案). */}
      <div className="flex flex-wrap items-center gap-1.5" data-testid="pc-facts-filter-row">
        {facts.view === 'active' && FACT_KINDS.map((candidate) => {
          const isSelected = facts.kind === candidate
          return (
            <button
              key={candidate}
              type="button"
              aria-pressed={isSelected}
              onClick={() => facts.setKind(candidate)}
              data-testid={`pc-facts-kind-${candidate}`}
              className={
                isSelected
                  ? 'rounded-full bg-foreground/10 px-2.5 py-0.5 text-[12px] font-medium text-foreground'
                  : 'rounded-full px-2.5 py-0.5 text-[12px] text-muted-foreground hover:bg-foreground/5'
              }
            >
              {t(`projectContext.facts.kind${candidate === 'all' ? 'All' : candidate === 'entries' ? 'Entries' : 'Files'}`)}
            </button>
          )
        })}
        <div className="flex-1" />
        <button
          type="button"
          aria-pressed={facts.view === 'archived'}
          onClick={() => facts.setView(facts.view === 'archived' ? 'active' : 'archived')}
          data-testid="pc-facts-view-archived"
          className={
            facts.view === 'archived'
              ? 'rounded-full border border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-2.5 py-0.5 text-[12px] text-accent'
              : 'rounded-full border border-border px-2.5 py-0.5 text-[12px] text-foreground-70 hover:bg-foreground/5'
          }
        >
          {t('projectContext.facts.archivedView')}
        </button>
        <button
          type="button"
          aria-pressed={facts.view === 'trash'}
          onClick={() => facts.setView(facts.view === 'trash' ? 'active' : 'trash')}
          data-testid="pc-facts-view-trash"
          className={
            facts.view === 'trash'
              ? 'rounded-full border border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-2.5 py-0.5 text-[12px] text-accent'
              : 'rounded-full border border-border px-2.5 py-0.5 text-[12px] text-foreground-70 hover:bg-foreground/5'
          }
        >
          {t('projectContext.facts.trashView')}
        </button>
      </div>

      {facts.errorKey && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-[10px] border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
          role="alert"
          data-testid="pc-facts-error"
        >
          <span className="flex-1">{t(facts.errorKey)}</span>
          <Button variant="ghost" className="h-6 px-2 text-[12px] text-destructive" onClick={refresh} data-testid="pc-facts-error-retry">
            {t('projectContext.library.retry')}
          </Button>
        </div>
      )}

      {isCompactMode && detailOpen ? (
        /* Compact: the detail covers the list (back button + Esc return). */
        <div className="flex min-h-0 flex-1 flex-col" data-testid="pc-facts-detail-overlay">
          {detailPanel('compact')}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-2">
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Loading / empty / list — the three required faces. */}
            {facts.loading && facts.items.length === 0 && (
              <p className="py-6 text-center text-[13px] text-muted-foreground" role="status" data-testid="pc-facts-loading">
                {t('projectContext.facts.loading')}
              </p>
            )}

            {!facts.loading && !facts.errorKey && facts.items.length === 0 && (
              filtered ? (
                <div className="flex flex-col items-center justify-center gap-1 rounded-[16px] border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty-filtered">
                  <Icons.SearchX className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  <p className="text-[13px] text-foreground">{t('projectContext.facts.noMatchesTitle')}</p>
                  <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.noMatchesHint')}</p>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 rounded-[16px] border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty">
                  {facts.view === 'active' && <Icons.BookmarkCheck className="h-5 w-5 text-muted-foreground" aria-hidden="true" />}
                  {facts.view === 'archived' && <Icons.Archive className="h-5 w-5 text-muted-foreground" aria-hidden="true" />}
                  {facts.view === 'trash' && <Icons.Trash2 className="h-5 w-5 text-muted-foreground" aria-hidden="true" />}
                  <p className="text-[13px] text-foreground">
                    {t(facts.view === 'active'
                      ? 'projectContext.facts.emptyTitle'
                      : facts.view === 'archived'
                        ? 'projectContext.facts.archivedEmptyTitle'
                        : 'projectContext.facts.trashEmptyTitle')}
                  </p>
                  <p className="text-[12px] text-muted-foreground">
                    {t(facts.view === 'active'
                      ? 'projectContext.facts.emptyHint'
                      : facts.view === 'archived'
                        ? 'projectContext.facts.archivedEmptyHint'
                        : 'projectContext.facts.trashEmptyHint')}
                  </p>
                </div>
              )
            )}

            {facts.items.length > 0 && (
              <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pb-2" data-testid="pc-facts-list">
                {facts.items.map((item) => (
                  <FactListItem
                    key={item.kind === 'entry' ? `entry-${item.entry.id}` : `asset-${item.asset.id}`}
                    item={item}
                    selected={selected !== null
                      && item.kind === selected.kind
                      && (item.kind === 'entry'
                        ? selected.kind === 'entry' && item.entry.id === selected.entry.id
                        : selected.kind === 'asset' && item.asset.id === selected.asset.id)}
                    onSelect={(next) => {
                      setCreating(false)
                      setSelected(next)
                    }}
                    onArchive={facts.view === 'active' && item.kind === 'entry' ? handleQuickArchive : undefined}
                    onDelete={facts.view === 'active' && item.kind === 'entry' ? handleQuickDelete : undefined}
                  />
                ))}
                {facts.hasMore && (
                  <Button
                    variant="ghost"
                    className="h-8 text-[12px] text-muted-foreground"
                    onClick={() => void facts.loadMore()}
                    disabled={facts.loadingMore}
                    data-testid="pc-facts-load-more"
                  >
                    {facts.loadingMore ? t('projectContext.library.loadingMore') : t('projectContext.library.loadMore')}
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Wide: the detail opens beside the list. */}
          {!isCompactMode && detailOpen && (
            <div
              className={cn('flex w-[380px] shrink-0 flex-col rounded-[12px] border border-border p-3')}
              data-testid="pc-facts-detail-column"
            >
              {detailPanel('wide')}
            </div>
          )}
        </div>
      )}

      {confirmElement}
    </div>
  )
}
