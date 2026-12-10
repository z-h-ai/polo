import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { ProjectRefItem } from './project-refs'

/**
 * POO-261 C7 / D13 「参考了」— the collapsed-by-default reference row under an
 * answer. Collapsed it is a single 「参考了 N 项」 line (Spec 视觉节); expanded
 * it lists every reference: entries as 「［事实］标题」, files as
 * 「［事实｜文件 vN］名称」/「［资料｜文件 vN］名称」. A file click rides
 * `onOpenAsset`, an entry click rides `onOpenEntry` — with no handler
 * (non-project surface) the row renders the same but the items are inert
 * text instead of promising a navigation it cannot keep. A turn with no
 * references renders nothing (the caller checks `count`).
 *
 * POO-304 (D12, U3): the click now PREVIEWS in the right sidebar (the host's
 * callbacks receive the ITEM too — the referenced version and the title ride
 * the openFile ref); per 定案 Q10-B a clickable item's NAME renders in the
 * link color (`text-accent`) with a hover underline, while the type and
 * version markers stay grey.
 */

export interface ProjectReferencesRowProps {
  items: ProjectRefItem[]
  /** Host open: preview this file in the sidebar (the item carries refVersion + title). */
  onOpenAsset?: (assetId: string, item?: ProjectRefItem) => void
  /** Host open: preview this fact entry read-only in the sidebar (same item ride). */
  onOpenEntry?: (entryId: string, item?: ProjectRefItem) => void
}

export function ProjectReferencesRow({ items, onOpenAsset, onOpenEntry }: ProjectReferencesRowProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(false)
  if (items.length === 0) return null

  return (
    <div className="mt-1" data-testid="pc-refs-row">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        data-testid="pc-refs-toggle"
        className="flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {expanded
          ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          : <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
        {t('projectContext.references.title', { count: items.length })}
      </button>
      {expanded && (
        <ul className="mt-0.5 ml-1 space-y-0.5" data-testid="pc-refs-list">
          {items.map(item => {
            const isEntry = item.kind === 'entry'
            const open = isEntry ? onOpenEntry : onOpenAsset
            const kindLabel = isEntry
              ? `［${t('projectContext.references.fact')}］`
              : `［${t(item.layer === 'fact' ? 'projectContext.references.fact' : 'projectContext.references.material')}｜${t('projectContext.references.fileVersion', { version: item.version })}］`
            const clickable = typeof open === 'function'
            return (
              <li key={`${item.kind}:${item.id}`}>
                {clickable ? (
                  <button
                    type="button"
                    onClick={() => open?.(item.id, item)}
                    className="group flex min-w-0 max-w-full items-center gap-1 rounded-[4px] px-1 py-0.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    data-testid={`pc-refs-item-${item.kind}-${item.id}`}
                  >
                    <span className="shrink-0">{kindLabel}</span>
                    {/* Q10-B: the name is the link — accent color, hover underline; the markers stay grey. */}
                    <span className="truncate text-accent group-hover:underline" data-testid={`pc-refs-item-name-${item.kind}-${item.id}`}>{item.name}</span>
                  </button>
                ) : (
                  <span
                    className="flex min-w-0 max-w-full items-center gap-1 px-1 py-0.5 text-[12px] text-muted-foreground"
                    data-testid={`pc-refs-item-${item.kind}-${item.id}`}
                  >
                    <span className="shrink-0">{kindLabel}</span>
                    <span className={cn('truncate')}>{item.name}</span>
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
