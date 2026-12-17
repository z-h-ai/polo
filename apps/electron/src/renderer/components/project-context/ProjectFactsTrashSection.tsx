import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, RefreshCw, Trash2 } from 'lucide-react'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { useAppShellContext } from '@/context/AppShellContext'
import { useRegisterDismissibleLayer } from '@/context/DismissibleLayerContext'
import { Button } from '@/components/ui/button'
import { FactDetailPanel } from './FactDetailPanel'
import { FactListItem } from './FactListItem'
import { fileCopyInterpolation } from './project-failure-copy'
import { useProjectFacts, type FactItem } from './useProjectFacts'
import type { PcScope } from './useProjectAssets'

/**
 * POO-328 D7: the FACTS half of the unified trash. The toolbar has ONE 回收站
 * entry; inside, the 「文件 | 事实」 switch (rendered by ProjectFileLibrary)
 * picks the page — this component is the 事实 page: the facts hook's
 * `view: 'trash'` (own hook instance — unmounting resets it), FactListItem
 * rows without the quick menu (trashed rows are bare; the actions live in the
 * detail), and the FactDetailPanel detail carrying 恢复 and 彻底删除. The
 * in-page 「← 返回」 hands the user back to the library (ProjectFileLibrary
 * resets both sources to their active views on the way out).
 */

export interface ProjectFactsTrashSectionProps {
  scope: PcScope
  /** False pauses refreshes while the pane is hidden (the library's active). */
  active?: boolean
  /** 「← 返回」 — back to the merged list (the library resets both sources). */
  onBack: () => void
  /** After any restore/purge/refresh here: the HOST's merged list re-syncs
   * too (its facts hook never left the active view, so a restored entry must
   * not wait for the light poll to rejoin it). */
  onEntryMutated?: () => void
}

export function ProjectFactsTrashSection({ scope, active = true, onBack, onEntryMutated }: ProjectFactsTrashSectionProps) {
  const { t } = useTranslation()
  const appShell = useAppShellContext()
  const isCompactMode = appShell.isCompactMode ?? false
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const facts = useProjectFacts({ scope, enabled: true, active, initialView: 'trash' })
  const [selected, setSelected] = React.useState<FactItem | null>(null)

  const closeDetail = React.useCallback(() => {
    setSelected(null)
  }, [])

  const detailOpen = selected !== null

  // Compact: the detail covers the list and owns Esc through the shared
  // dismissible-layer bridge (same contract as the merged list's detail).
  useRegisterDismissibleLayer(
    isCompactMode && active && detailOpen
      ? { id: 'pc-facts-trash-compact-detail', type: 'custom' as const, isOpen: true, close: closeDetail }
      : null,
  )

  const refresh = React.useCallback(() => {
    void facts.refresh()
    onEntryMutated?.()
  }, [facts, onEntryMutated])

  const detailPanel = (variant: 'wide' | 'compact') => (
    <FactDetailPanel
      scope={scope}
      selection={selected}
      onBack={variant === 'compact' ? closeDetail : undefined}
      onClose={variant === 'wide' ? closeDetail : undefined}
      onChanged={refresh}
      onOpenInFiles={onBack}
    />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="pc-facts-trash-section">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          className="h-7 gap-1 px-2 text-[12px] text-muted-foreground"
          onClick={onBack}
          data-testid="pc-facts-trash-back"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          {t('projectContext.facts.backToList')}
        </Button>
        <span className="text-[12px] text-muted-foreground">{t('projectContext.facts.trashEmptyHint')}</span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          className="h-7 gap-1 px-2 text-[12px] text-muted-foreground"
          onClick={refresh}
          disabled={facts.loading}
          data-testid="pc-facts-trash-refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('projectContext.trash.refresh')}
        </Button>
      </div>

      {facts.errorKey && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-[10px] border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
          role="alert"
          data-testid="pc-facts-error"
        >
          {/* POO-383 review F2: list-level face with no single-file context —
              the classified file-family copy renders with the empty-name
              params (the same form the merged-library banners use), so the
              raw `{{name}}` placeholder never reaches the screen. */}
          <span className="flex-1">{t(facts.errorKey, fileCopyInterpolation(''))}</span>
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
          <div className="flex min-h-0 flex-1 flex-col min-w-0">
            {facts.loading && facts.items.length === 0 && (
              <p className="py-6 text-center text-[13px] text-muted-foreground" role="status" data-testid="pc-facts-loading">
                {t('projectContext.facts.loading')}
              </p>
            )}

            {!facts.loading && !facts.errorKey && facts.items.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-2 rounded-[16px] border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty">
                <Trash2 className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                <p className="text-[13px] text-foreground">{t('projectContext.facts.trashEmptyTitle')}</p>
                <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.trashEmptyHint')}</p>
              </div>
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
                    onSelect={(next) => setSelected(next)}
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

          {/* Wide: the detail opens beside the list (restore + purge inside). */}
          {!isCompactMode && detailOpen && (
            <div
              className="flex w-[380px] shrink-0 flex-col rounded-[12px] border border-border p-3"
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
