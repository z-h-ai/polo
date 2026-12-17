import { useTranslation } from 'react-i18next'
import { Archive, Bookmark, FileText, MoreHorizontal, Trash2 } from 'lucide-react'
import type { PcEntrySummaryDto } from '@polo-ai/shared/protocol'
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { cn } from '@/lib/utils'
import { formatAssetDate } from './AssetRow'
import { SourceNoticeIcon } from './SourceNoticeIcon'
import type { FactItem } from './useProjectFacts'

/**
 * POO-261 D13: one row of the facts page's single list — an ENTRY (title +
 * source-notice icon + body preview + provenance line 「最后修改人 · 时间」,
 * plus the trash deadline in the trash view) or a fact-source FILE (name +
 * 「谁标的事实源 · 时间」; the marker info rides the item wrapper, the frozen
 * PcAssetDto is never widened). Clicking a row opens the detail panel.
 * Active-view entry rows carry the 「⋯」 quick menu (归档 / 删除) in the file
 * page's menu style; archived/trash rows are bare — the actions live in the
 * read-only detail.
 */

export interface FactListItemProps {
  item: FactItem
  /** Visual selected state (the detail panel targets this row). */
  selected?: boolean
  busy?: boolean
  onSelect: (item: FactItem) => void
  /** Active-view quick entries (entry rows only; the pane wires the writes). */
  onArchive?: (entry: PcEntrySummaryDto) => void
  onDelete?: (entry: PcEntrySummaryDto) => void
}

export function FactListItem({ item, selected = false, busy = false, onSelect, onArchive, onDelete }: FactListItemProps) {
  const { t } = useTranslation()

  if (item.kind === 'asset') {
    const { asset, markedByName, markedAt } = item
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={() => onSelect(item)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onSelect(item)
          }
        }}
        className={cn(
          'flex cursor-pointer items-center gap-3 rounded-[10px] border bg-surface px-3 py-2 transition-colors hover:bg-foreground/[0.03] focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
          selected ? 'border-accent/60' : 'border-border',
          busy && 'opacity-60',
        )}
        data-testid={`pc-fact-row-asset-${asset.id}`}
        data-selected={selected ? 'true' : 'false'}
      >
        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-medium text-foreground" title={asset.name}>
              {asset.name}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            <span className="truncate">{t('projectContext.facts.markedBy', { name: markedByName ?? asset.uploaderDisplayName ?? asset.uploaderUserId })}</span>
            <span aria-hidden="true">·</span>
            <span>{formatAssetDate(markedAt)}</span>
          </div>
        </div>
        <Bookmark
          className="h-4 w-4 shrink-0 text-accent"
          fill="currentColor"
          aria-hidden="true"
        />
      </div>
    )
  }

  const entry = item.entry
  const trashed = entry.status === 'trashed'
  const editorName = entry.lastEditedByName ?? entry.createdByName ?? entry.lastEditedById ?? entry.createdById

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(item)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(item)
        }
      }}
      className={cn(
        'group flex cursor-pointer items-center gap-3 rounded-[10px] border bg-surface px-3 py-2 transition-colors hover:bg-foreground/[0.03] focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
        selected ? 'border-accent/60' : 'border-border',
        busy && 'opacity-60',
      )}
      data-testid={`pc-fact-row-entry-${entry.id}`}
      data-selected={selected ? 'true' : 'false'}
      data-status={entry.status}
    >
      <div className="min-w-0 flex-1">
        {/* Main line: the source-notice icon BEFORE the title (Spec 规则 05). */}
        <div className="flex items-center gap-1.5">
          {entry.sourceNotice && <SourceNoticeIcon notice={entry.sourceNotice} />}
          <span className="truncate text-[13px] font-medium text-foreground" title={entry.title}>
            {entry.title}
          </span>
        </div>
        {entry.bodyPreview && (
          <p className="m-0 mt-0.5 truncate text-[12px] text-muted-foreground" title={entry.bodyPreview}>
            {entry.bodyPreview}
          </p>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <span className="truncate">{t('projectContext.entry.lastEditedBy', { name: editorName })}</span>
          <span aria-hidden="true">·</span>
          <span>{formatAssetDate(entry.lastEditedAt || entry.createdAt)}</span>
          {trashed && entry.trashExpiresAt && (
            <>
              <span aria-hidden="true">·</span>
              <span>{t('projectContext.trash.expires', { date: formatAssetDate(entry.trashExpiresAt) })}</span>
            </>
          )}
        </div>
      </div>

      {entry.status === 'active' && (onArchive || onDelete) && (
        <div
          className="shrink-0"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('projectContext.row.actionsAria', { name: entry.title })}
                data-testid={`pc-fact-menu-${entry.id}`}
                className="rounded-[8px] p-1 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <StyledDropdownMenuContent align="end" sideOffset={6}>
              {onArchive && (
                <StyledDropdownMenuItem onClick={() => onArchive(entry)} data-testid={`pc-fact-action-archive-${entry.id}`}>
                  <Archive className="h-3.5 w-3.5" />
                  <span className="flex-1">{t('projectContext.actions.archive')}</span>
                </StyledDropdownMenuItem>
              )}
              {onDelete && (
                <>
                  <StyledDropdownMenuSeparator />
                  <StyledDropdownMenuItem onClick={() => onDelete(entry)} variant="destructive" data-testid={`pc-fact-action-delete-${entry.id}`}>
                    <Trash2 className="h-3.5 w-3.5" />
                    <span className="flex-1">{t('projectContext.actions.delete')}</span>
                  </StyledDropdownMenuItem>
                </>
              )}
            </StyledDropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  )
}
