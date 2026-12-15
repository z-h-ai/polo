import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Bookmark } from 'lucide-react'
import { Tooltip, TooltipTrigger, TooltipContent } from '@polo-ai/ui'
import type { PcStatusFilter } from './useProjectAssets'

/**
 * POO-328 D3/D5/D6: the merged library's single filter row — the TYPE filter
 * (全部 / 文件 / 事实, single-select), the second-level 「仅看事实源」 toggle
 * chip (POO-368 rule 07, Q7 纯渲染: ON = the production `factsource` kind,
 * OFF = back to the kind chosen before; the retired 事实源文件 chip's wire
 * param is reused verbatim — no state-machine change), the processing-status
 * chips (已就绪 / 正在准备 / 处理失败 — files only, no 全部 chip: the default
 * is nothing selected, clicking again deselects), and the right-end 已归档
 * toggle. With the archived view open — and in the 事实 view — the toggle and
 * the status filters disappear (the wire answers archived entries only).
 * Chips reuse the existing styles; testids per D13: pc-kind-filter-*,
 * pc-filter-factsonly, pc-status-filter-*, pc-filter-row,
 * pc-facts-view-archived.
 */

export type ProjectLibraryKindFilter = 'all' | 'files' | 'factsource' | 'facts'

/** The processing-status chips the bar renders — a subset of PcStatusFilter
 * (the wire's `indexed`/`unsupported` raw values never get chips; `all`
 * remains the "no status filter" state). */
export const PROJECT_LIBRARY_STATUS_CHIPS = ['available', 'processing', 'failed'] as const
export type ProjectLibraryStatusChip = (typeof PROJECT_LIBRARY_STATUS_CHIPS)[number]

// POO-368 rule 07: the retired 事实源文件 chip — the `factsource` KIND stays
// (the toggle rides it); the chip itself is gone from the row.
const KIND_FILTERS: readonly ProjectLibraryKindFilter[] = ['all', 'files', 'facts']

const KIND_TESTIDS: Record<ProjectLibraryKindFilter, string> = {
  all: 'pc-kind-filter-all',
  files: 'pc-kind-filter-files',
  // The retired chip's testid is kept for the Record's completeness only —
  // nothing renders it anymore (rule 15: no testid reuse).
  factsource: 'pc-kind-filter-factsource',
  facts: 'pc-kind-filter-facts',
}

export interface ProjectLibraryFilterBarProps {
  kind: ProjectLibraryKindFilter
  onKindChange: (kind: ProjectLibraryKindFilter) => void
  status: PcStatusFilter
  onStatusChange: (status: PcStatusFilter) => void
  archived: boolean
  onArchivedToggle: () => void
}

/** Chip faces shared with the trash page's 「文件 | 事实」 switch (same chip
 * vocabulary, POO-261 visual adjudication). */
export const PROJECT_LIBRARY_CHIP_SELECTED = 'rounded-full bg-foreground/10 px-2.5 py-0.5 text-[12px] font-medium text-foreground'
export const PROJECT_LIBRARY_CHIP_IDLE = 'rounded-full px-2.5 py-0.5 text-[12px] text-muted-foreground hover:bg-foreground/5'
const CHIP_SELECTED = PROJECT_LIBRARY_CHIP_SELECTED
const CHIP_IDLE = PROJECT_LIBRARY_CHIP_IDLE
const TOGGLE_SELECTED = 'rounded-full border border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-2.5 py-0.5 text-[12px] text-accent'
const TOGGLE_IDLE = 'rounded-full border border-border px-2.5 py-0.5 text-[12px] text-foreground-70 hover:bg-foreground/5'

export function ProjectLibraryFilterBar({ kind, onKindChange, status, onStatusChange, archived, onArchivedToggle }: ProjectLibraryFilterBarProps) {
  const { t } = useTranslation()
  // POO-368 rule 07 (Q7 纯渲染): the 「仅看事实源」 toggle rides the production
  // `factsource` kind. Turning it OFF restores the kind chosen before the
  // toggle went on — UI-local memory in a ref (the kind state machine in the
  // parent is untouched; the wire param shape is the same single-select).
  const lastNonFactSourceKindRef = React.useRef<ProjectLibraryKindFilter>('all')
  React.useEffect(() => {
    if (kind !== 'factsource') lastNonFactSourceKindRef.current = kind
  }, [kind])
  const factSourceOnly = kind === 'factsource'
  const toggleFactSourceOnly = () => {
    onKindChange(factSourceOnly ? lastNonFactSourceKindRef.current : 'factsource')
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="pc-filter-row">
      {!archived && KIND_FILTERS.map((candidate) => {
        const selected = kind === candidate
        return (
          <button
            key={candidate}
            type="button"
            aria-pressed={selected}
            onClick={() => onKindChange(candidate)}
            data-testid={KIND_TESTIDS[candidate]}
            className={selected ? CHIP_SELECTED : CHIP_IDLE}
          >
            {t(candidate === 'all'
              ? 'projectContext.statusFilter.all'
              : candidate === 'files'
                ? 'projectContext.kindFilter.files'
                : 'projectContext.tabs.facts')}
          </button>
        )
      })}
      {!archived && kind !== 'facts' && (
        <>
          <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
          {/* POO-368 rule 07: the second-level toggle chip. aria-label = the
              VISIBLE copy; the long hint rides the Tooltip — the title
              attribute is deliberately not used for the hint (r2 评审对候选
              aria/title 混用的修正). Hidden in the 事实 view and the archived
              view (same conditions as the status chips). */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-pressed={factSourceOnly}
                aria-label={t('projectContext.library.factSourceOnly')}
                onClick={toggleFactSourceOnly}
                data-testid="pc-filter-factsonly"
                className={factSourceOnly ? TOGGLE_SELECTED : TOGGLE_IDLE}
              >
                <span className="inline-flex items-center gap-1">
                  <Bookmark className="h-3.5 w-3.5" aria-hidden="true" fill={factSourceOnly ? 'currentColor' : 'none'} />
                  {t('projectContext.library.factSourceOnly')}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{t('projectContext.library.factSourceOnlyHint')}</TooltipContent>
          </Tooltip>
          <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
          {PROJECT_LIBRARY_STATUS_CHIPS.map((chip) => {
            const selected = status === chip
            return (
              <button
                key={chip}
                type="button"
                aria-pressed={selected}
                // D5 (补定「一行两个全部」): no 全部 chip — clicking the
                // selected chip again deselects it (back to 不限状态).
                onClick={() => onStatusChange(selected ? 'all' : chip)}
                data-testid={`pc-status-filter-${chip}`}
                className={selected ? CHIP_SELECTED : CHIP_IDLE}
              >
                {t(`projectContext.statusFilter.${chip}`)}
              </button>
            )
          })}
        </>
      )}
      <div className="flex-1" />
      <button
        type="button"
        aria-pressed={archived}
        onClick={onArchivedToggle}
        data-testid="pc-facts-view-archived"
        className={archived ? TOGGLE_SELECTED : TOGGLE_IDLE}
      >
        {t('projectContext.facts.archivedView')}
      </button>
    </div>
  )
}
