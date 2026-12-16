/**
 * POO-397 U1 — the shared tabbed big picker panel (技能｜常用提示词).
 *
 * ONE panel for BOTH tabbed surfaces (the 「+」 second layer and the `$`
 * inline panel): a tab header, one search row, a single-column list for the
 * active tab, and ONE tail row rendered by the panel itself — so the footer
 * follows the tab (「添加技能到项目…」 on skills, 「新建常用提示词…」 on
 * prompts) and the two lists stay the PRODUCTION ones (SkillPickerList /
 * PromptPickerList with `showTailRows=false`; the row density lives there,
 * U3). When `hasPromptsRow` is false the whole tab header disappears and the
 * panel degrades to the current single-column skills list (规则 06).
 *
 * Keyboard navigation is OWNED BY THE HOST (the same contract as the mock
 * candidate): the hosts walk their filtered lists with the same pinyin
 * matcher and the same inputs the lists render, so highlight order and
 * ↑↓/Enter order can never drift (306 复查 P1). This component renders and
 * forwards hover/click only.
 *
 * Width is controlled by the host container (default 100%); the `$` panel
 * passes its clamped width explicitly. No preview pane, no recents, no
 * in-place expand (POO-397 有意不做 list).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { NotebookPen, Plus, Zap } from 'lucide-react'

import { cn } from '@/lib/utils'
import { FLOAT_VIEWPORT_MARGIN } from '@/components/ui/viewport-portal'
import { SkillPickerList } from '@/components/ui/SkillPickerList'
import { PromptPickerList } from '@/components/app-shell/input/composer-plus-menu'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

export type PickerPanelMode = 'skills' | 'prompts'

/** The prompt-row shape this panel needs. `id` is optional — it is
 * synthesized from the name inside (prompt names are unique per project,
 * POO-305 CMD-08) and flows back through `onPickPrompt` untouched, so the
 * 「+」 menu's `ComposerPlusPromptTemplate` contract survives the round trip.
 * `description` widens to nullable for the same reason. */
export interface PickerPanelPrompt {
  id?: string
  name: string
  description?: string | null
}

export interface PickerBigPanelProps {
  mode: PickerPanelMode
  onModeChange: (mode: PickerPanelMode) => void
  skills: ProjectCallableSkill[]
  prompts: ReadonlyArray<PickerPanelPrompt>
  /** 无提示词目录时页签整个不出现（回退单列技能列表，规则 06）。 */
  hasPromptsRow: boolean
  selectedSkill: number
  selectedPrompt: number
  onHoverSkill: (index: number) => void
  onHoverPrompt: (index: number) => void
  onPickSkill: (skill: ProjectCallableSkill) => void
  /** Absent → prompt rows render inert (the skills layer's disabled-tail-row
   * discipline; the 「+」 host gates on its own callback). */
  onPickPrompt?: (template: PickerPanelPrompt) => void
  onOpenProjectSkills?: () => void
  onCreatePrompt?: () => void
  /** D4: the skills directory load failed — 暂不可用 + 重试 (规则 06). */
  skillsLoadFailed?: boolean
  onSkillsRetry?: () => void
  /** P2-1: the prompts directory's degradation faces (规则 06, same
   * discipline as the skills faces). */
  promptsLoadFailed?: boolean
  promptsLoading?: boolean
  onPromptsRetry?: () => void
  searchValue: string
  onSearchValueChange: (value: string) => void
  searchInputRef?: React.RefObject<HTMLInputElement | null>
  /** `$` 面板：搜索词在输入框里 — 传入时顶部渲染只读显示行（同现状小标题
   * 样式），面板内不放输入框。 */
  searchDisplay?: string
  /** 缺省 100% — 宽度由宿主容器控制（规则 01 等宽语义）。 */
  width?: number
  /** 缺省 440。 */
  maxHeight?: number
  className?: string
}

/** 规则 01 的等宽 clamp：输入框容器宽度 → `[420, viewport − 2×8]`；拿不到
 * 容器宽度（SSR / markup 测试 / 0 宽）时安全回退 480，永不出 NaN。 */
export function clampComposerPanelWidth(composerWidth: number | undefined): number {
  const fallback = 480
  const min = 420
  if (typeof window === 'undefined') return fallback
  const viewportMax = Math.max(min, window.innerWidth - 2 * FLOAT_VIEWPORT_MARGIN)
  const base = typeof composerWidth === 'number' && Number.isFinite(composerWidth) && composerWidth > 0
    ? composerWidth
    : fallback
  return Math.min(Math.max(min, base), viewportMax)
}

const PANEL_CONTAINER = 'overflow-hidden rounded-[8px] bg-background text-foreground shadow-modal-small'
const PANEL_TAB_ROW = 'flex cursor-pointer select-none items-center gap-1.5 rounded-[6px] px-2.5 py-1.5 text-[14px] outline-none'
const PANEL_FOOTER_ROW = 'flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none hover:bg-foreground/5'

export function PickerBigPanel({
  mode,
  onModeChange,
  skills,
  prompts,
  hasPromptsRow,
  selectedSkill,
  selectedPrompt,
  onHoverSkill,
  onHoverPrompt,
  onPickSkill,
  onPickPrompt,
  onOpenProjectSkills,
  onCreatePrompt,
  skillsLoadFailed,
  onSkillsRetry,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
  searchValue,
  onSearchValueChange,
  searchInputRef,
  searchDisplay,
  width,
  maxHeight = 440,
  className,
}: PickerBigPanelProps) {
  const { t } = useTranslation()
  const inSkills = mode === 'skills'

  // PromptPickerList's row contract keys by id — synthesize it from the name
  // (unique per project, CMD-08) so both hosts can pass their directory verbatim.
  const promptTemplates = React.useMemo(
    () => prompts.map(prompt => ({ id: prompt.name, name: prompt.name, description: prompt.description ?? '' })),
    [prompts],
  )

  const tabButton = (m: PickerPanelMode, label: string, icon: React.ReactNode) => (
    <button
      type="button"
      data-testid={`picker-tab-${m}`}
      aria-selected={mode === m}
      onClick={() => onModeChange(m)}
      // 复查 F3: Chromium focuses a button on pointer-down. A tab click that
      // moves focus off the composer body reads as "focus left the input" to
      // the host's outside-click close logic — the `$` panel died under the
      // mouse mid-flow. preventDefault keeps focus where it is; the click
      // still fires the mode change.
      onMouseDown={(e) => e.preventDefault()}
      className={cn(
        PANEL_TAB_ROW,
        mode === m ? 'bg-foreground/5 font-medium' : 'text-muted-foreground hover:bg-foreground/5',
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  )

  const footer = (
    <div className="border-t border-foreground/5 p-1">
      {inSkills ? (
        <button
          type="button"
          data-testid="skill-picker-add"
          onClick={onOpenProjectSkills}
          disabled={!onOpenProjectSkills}
          title={t('chat.skillPicker.addSkill')}
          className={cn(
            PANEL_FOOTER_ROW,
            !onOpenProjectSkills && 'cursor-not-allowed opacity-50 hover:bg-transparent',
          )}
        >
          <Zap className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate">{t('chat.skillPicker.addSkill')}</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="prompt-picker-create"
          onClick={onCreatePrompt}
          disabled={!onCreatePrompt}
          title={t('chat.plusMenu.createPrompt')}
          className={cn(
            PANEL_FOOTER_ROW,
            !onCreatePrompt && 'cursor-not-allowed opacity-50 hover:bg-transparent',
          )}
        >
          <Plus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 truncate">{t('chat.plusMenu.createPrompt')}</span>
        </button>
      )}
    </div>
  )

  return (
    <div
      data-testid="picker-big-panel"
      className={cn('flex flex-col', PANEL_CONTAINER, className)}
      style={{ width: width ?? '100%', maxHeight }}
    >
      {hasPromptsRow && (
        <div className="flex items-center gap-1 border-b border-foreground/5 px-2 py-1.5">
          {tabButton('skills', t('chat.plusMenu.skills'), <Zap className="h-3.5 w-3.5" aria-hidden="true" />)}
          {tabButton('prompts', t('chat.plusMenu.prompts'), <NotebookPen className="h-3.5 w-3.5" aria-hidden="true" />)}
        </div>
      )}

      {/* One search row above both tabs. The `$` panel renders the READONLY
          `$filter` line (the search term lives in the composer body, same as
          the current small header); the 「+」 layer renders the real input. */}
      {searchDisplay !== undefined ? (
        <div
          data-testid="picker-search-display"
          className="px-3 py-1.5 text-[14px] font-medium text-muted-foreground border-b border-foreground/5"
        >
          {searchDisplay}
        </div>
      ) : (
        <div className="border-b border-foreground/5 px-3 py-2">
          <input
            // Hosts create `useRef<HTMLInputElement | null>(null)`; the DOM
            // ref contract wants the non-null RefObject — a host-provided
            // panel search ref is always a real object by the time it lands.
            ref={searchInputRef as React.RefObject<HTMLInputElement>}
            type="text"
            value={searchValue}
            onChange={(e) => onSearchValueChange(e.target.value)}
            placeholder={inSkills ? t('chat.skillPicker.searchPlaceholder') : t('chat.plusMenu.searchPrompts')}
            // The search testid follows the tab so the existing layer-level
            // test surface (search focus / filtering) keeps one name per tab.
            data-testid={inSkills ? 'skill-picker-search' : 'prompt-picker-search'}
            className="w-full bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/50"
          />
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {inSkills ? (
          <SkillPickerList
            skills={skills}
            searchQuery={searchValue}
            loadFailed={skillsLoadFailed}
            onRetry={onSkillsRetry}
            onOpenProjectSkills={onOpenProjectSkills}
            onPick={onPickSkill}
            selectedIndex={selectedSkill}
            onHoverIndex={onHoverSkill}
            showTailRows={false}
            className="min-h-0 flex-1"
          />
        ) : (
          <PromptPickerList
            templates={promptTemplates}
            searchValue={searchValue}
            selectedIndex={selectedPrompt}
            onHoverIndex={onHoverPrompt}
            showTailRows={false}
            loadFailed={promptsLoadFailed}
            loading={promptsLoading}
            onRetry={onPromptsRetry}
            // The id flows back untouched — the 「+」 menu's pick contract
            // (ComposerPlusPromptTemplate, keyed by id) survives the round trip.
            onPickPrompt={(template) => onPickPrompt?.({ id: template.id, name: template.name, description: template.description })}
            className="min-h-0 flex-1"
          />
        )}
      </div>

      {footer}
    </div>
  )
}
