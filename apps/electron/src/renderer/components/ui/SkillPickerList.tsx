/**
 * POO-306 D6 — the shared skill-picker list.
 *
 * ONE list component for BOTH surfaces (the `$` inline panel and the `+`
 * menu's second layer): every row is icon + name + one-line description,
 * space skills carry the 「空间」 tag, and filtering goes through the SAME
 * pinyin matcher (D7). Long text contract (UI Q3-A 备注, confirmed): the name
 * truncates on one line, the description clamps at two, and the row's
 * `title` carries the FULL name + description — search matches full text,
 * never the truncated render. The list scrolls inside the panel, so row
 * height stays content-driven.
 *
 * The last row is always 「添加技能到项目…」 (→ the project skills page with
 * its 导入 / 从我的技能添加 / 在对话中创建 entries). A project with no
 * skills shows the empty state plus that same row.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Zap } from 'lucide-react'

import { cn } from '@/lib/utils'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

export interface SkillPickerListProps {
  /** The project's callable skills (already the server-merged list). */
  skills: ProjectCallableSkill[]
  /** Query from the `$` trigger or the second layer's search box. */
  searchQuery?: string
  /** Show the search box (the `+` second layer); the `$` panel passes false. */
  showSearchBox?: boolean
  /** D4: load failed — keep any previous list visible and offer retry. */
  loadFailed?: boolean
  onRetry?: () => void
  /** 「添加技能到项目…」 — absent renders the row disabled instead. */
  onOpenProjectSkills?: () => void
  onPick?: (skill: ProjectCallableSkill) => void
  /** Keyboard selection owned by the parent (the `$` panel's ↑↓). */
  selectedIndex?: number
  onHoverIndex?: (index: number) => void
  listId?: string
  className?: string
  searchValue?: string
  onSearchValueChange?: (value: string) => void
  searchInputRef?: React.RefObject<HTMLInputElement>
  /** Hide the fixed tail rows (compact drawer composes its own tail). */
  showTailRows?: boolean
}

/** Emoji render as text; http(s)/data URLs render as images; the rest
 * (undefined/empty) fall back to the skills-page Zap. */
function SkillRowIcon({ icon }: { icon: string | null | undefined }) {
  if (icon && /^(https?:\/\/|data:image\/)/.test(icon)) {
    return <img src={icon} alt="" className="h-4 w-4 rounded-[2px] shrink-0 object-cover" />
  }
  if (icon) {
    return <span className="h-4 w-4 flex items-center justify-center text-[14px] leading-none shrink-0">{icon}</span>
  }
  return <Zap className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
}

export function SkillPickerList({
  skills,
  searchQuery = '',
  showSearchBox = false,
  loadFailed = false,
  onRetry,
  onOpenProjectSkills,
  onPick,
  selectedIndex,
  onHoverIndex,
  listId,
  className,
  searchValue,
  onSearchValueChange,
  searchInputRef,
  showTailRows = true,
}: SkillPickerListProps) {
  const { t } = useTranslation()

  // ONE matcher for both surfaces (D6/D7): tier-sorted, stable within tier.
  const filtered = React.useMemo(
    () => filterBySearchQuery(skills, searchQuery, skill => ({ name: skill.name, description: skill.description })),
    [skills, searchQuery],
  )

  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      {showSearchBox && (
        <div className="border-b border-foreground/5 px-3 py-2">
          <input
            ref={searchInputRef}
            type="text"
            value={searchValue ?? ''}
            onChange={(e) => onSearchValueChange?.(e.target.value)}
            placeholder={t('chat.skillPicker.searchPlaceholder')}
            data-testid="skill-picker-search"
            className="w-full bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/50"
          />
        </div>
      )}

      <div id={listId} className="min-h-0 flex-1 overflow-y-auto p-1" data-testid="skill-picker-list">
        {loadFailed && (
          <div
            data-testid="skill-picker-load-failed"
            className="flex items-center justify-between gap-2 px-3 py-2 text-[14px] text-muted-foreground"
          >
            <span className="min-w-0 flex-1">{t('chat.skillPicker.loadFailed')}</span>
            {onRetry && (
              <button
                type="button"
                data-testid="skill-picker-retry"
                onClick={onRetry}
                className="shrink-0 rounded-[6px] px-2 py-1 text-[14px] font-medium text-foreground hover:bg-foreground/5"
              >
                {t('chat.skillPicker.retry')}
              </button>
            )}
          </div>
        )}

        {!loadFailed && skills.length === 0 && (
          <div
            data-testid="skill-picker-empty"
            className="px-3 py-3 text-[14px] leading-[1.5] text-muted-foreground"
          >
            {t('chat.skillPicker.empty')}
          </div>
        )}

        {!loadFailed && skills.length > 0 && filtered.length === 0 && (
          <div className="px-3 py-2 text-[14px] text-muted-foreground/60">{t('chat.noResults')}</div>
        )}

        {filtered.map((skill, index) => {
          const isSelected = selectedIndex === index
          const fullTitle = skill.description
            ? `${skill.name} — ${skill.description}`
            : skill.name
          return (
            <button
              key={`${skill.source}:${skill.slug}`}
              type="button"
              data-testid="skill-picker-row"
              data-slug={skill.slug}
              data-selected={isSelected}
              title={fullTitle}
              onClick={() => onPick?.(skill)}
              onMouseEnter={() => onHoverIndex?.(index)}
              className={cn(
                'flex w-full cursor-pointer select-none items-start gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none',
                isSelected && 'bg-foreground/5',
              )}
            >
              <span className="mt-0.5 shrink-0">
                <SkillRowIcon icon={skill.icon} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate font-medium">{skill.name}</span>
                  {skill.source === 'space' && (
                    <span
                      data-testid="skill-picker-space-tag"
                      className="shrink-0 rounded bg-foreground/5 px-1 py-0.5 text-[12px] leading-none text-muted-foreground"
                    >
                      {t('chat.skillPicker.spaceTag')}
                    </span>
                  )}
                </span>
                {skill.description && (
                  // Long-description contract: at most two lines, then clamp.
                  // POO-397 规则 08: NO display utility beside `line-clamp-2` —
                  // the built CSS orders `.block` AFTER `.line-clamp-2`, so
                  // `block` overrode `-webkit-box` and the clamp never fired.
                  <span className="mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50">
                    {skill.description}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>

      {showTailRows && (
        <div className="border-t border-foreground/5 p-1">
          <button
            type="button"
            data-testid="skill-picker-add"
            onClick={onOpenProjectSkills}
            disabled={!onOpenProjectSkills}
            title={t('chat.skillPicker.addSkill')}
            className={cn(
              'flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none hover:bg-foreground/5',
              !onOpenProjectSkills && 'cursor-not-allowed opacity-50 hover:bg-transparent',
            )}
          >
            <Zap className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 truncate">{t('chat.skillPicker.addSkill')}</span>
          </button>
        </div>
      )}
    </div>
  )
}
