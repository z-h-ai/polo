import { useTranslation } from 'react-i18next'
import type { PcStatusFilter } from './useProjectAssets'

/**
 * POO-328 D3/D5/D6: the merged library's single filter row — the TYPE filter
 * (全部 / 文件 / 事实源文件 / 事实, single-select), the processing-status
 * chips (已就绪 / 正在准备 / 处理失败 — files only, no 全部 chip: the default
 * is nothing selected, clicking again deselects), and the right-end 已归档
 * toggle. With the archived view open the type and status filters disappear
 * (the wire answers archived entries only). Chips reuse the existing styles;
 * testids per D13: pc-kind-filter-*, pc-status-filter-*, pc-filter-row,
 * pc-facts-view-archived.
 */

export type ProjectLibraryKindFilter = 'all' | 'files' | 'factsource' | 'facts'

/** The processing-status chips the bar renders — a subset of PcStatusFilter
 * (the wire's `indexed`/`unsupported` raw values never get chips; `all`
 * remains the "no status filter" state). */
export const PROJECT_LIBRARY_STATUS_CHIPS = ['available', 'processing', 'failed'] as const
export type ProjectLibraryStatusChip = (typeof PROJECT_LIBRARY_STATUS_CHIPS)[number]

const KIND_FILTERS: readonly ProjectLibraryKindFilter[] = ['all', 'files', 'factsource', 'facts']

const KIND_TESTIDS: Record<ProjectLibraryKindFilter, string> = {
  all: 'pc-kind-filter-all',
  files: 'pc-kind-filter-files',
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
                : candidate === 'factsource'
                  ? 'projectContext.kindFilter.factSourceFiles'
                  : 'projectContext.tabs.facts')}
          </button>
        )
      })}
      {!archived && kind !== 'facts' && (
        <>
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
