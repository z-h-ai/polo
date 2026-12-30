/**
 * POO-402 U3 — the inline `$` skill panel as a FLAT panel (rule 11/12/13).
 *
 * This file previously hosted the deprecated pre-POO-196 `@` skill picker
 * (unused anywhere — verified before the POO-306 rewrite); the POO-306 card
 * owns the path now and re-uses the two export names for the new surface.
 *
 * Trigger (D5 / PLUS-03, rule table in the card's Proof): `$` opens the
 * panel only at line start or after whitespace — full-width `＄ ¥ ￥` count
 * as `$`, a `$` glued to a letter/digit (`US$10`) does NOT, and a second
 * `$` restarts the filter. The filter is everything from the trigger to the
 * caret. IME-composing letters ARE part of it (D5/CMD-11, 复查 P2): the
 * editor suppresses its regular `onInput` during composition and forwards
 * the composing value+caret through `onCompositionInput` instead — the
 * `isComposing` guards stop CONFIRMATION keys from selecting, not the text
 * from filtering. No hits → the panel stays closed, Enter sends normally.
 *
 * Selection (D3): the trigger + filter are replaced by ONE skill mention
 * `[skill:<slug>] ` through the SHARED insertion path
 * (`insertMentionText`), so the editor renders its existing badge and one
 * message may carry several.
 *
 * POO-402 — the panel body is the shared flat panel (rule 11): ONE skills
 * group (a single section shows no header) + the 「创建技能…」 tail
 * row only while there is no filter word. No tabs, no search box, no
 * readonly `$filter` line, no prompts group (C1 — `$` lists skills only).
 * Position follows the composer card (rule 12, same geometry as the 「+」
 * panel: bottom on the card's top edge, left edges aligned, card width);
 * without a card ref it keeps the caret anchor. With a filter word the
 * footer hint line and the tail row collapse (rule 13); the keyboard walks
 * the flat list (↑↓ / Enter / Esc — space belongs to the draft here).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Plus } from 'lucide-react'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { cn } from '@/lib/utils'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatBottom,
  clampFloatLeft,
} from '@/components/ui/viewport-portal'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import { usePinyinMatcherRefresh } from '@/hooks/usePinyinMatcherRefresh'
import { usePinyinLandingRerun } from '@/hooks/usePinyinLandingRerun'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import { insertMentionText } from '@/components/ui/mention-menu'
import { clampComposerPanelWidth } from '@/components/ui/composer-panel-geometry'
import {
  FlatFooter,
  FlatPanel,
  FlatSkillIcon,
  FLAT_FOOTER_RESERVE,
  flatBottomAbove,
  flatLeftAligned,
  flatListMaxHeight,
  isSelectableRow,
  scrollFlatSelectionIntoView,
  skillSourceTagKey,
  useFlatPanelKeyboard,
  type FlatRow,
  type FlatSection,
} from '@/components/ui/flat-panel'

// ============================================================================
// Trigger rule (pure — the rule-table test asserts THIS, not the hook)
// ============================================================================

const SKILL_TRIGGER_RE = /(?:^|\s)([$＄¥￥])([^\s$＄¥￥]*)$/

export interface SkillTriggerMatch {
  /** Index of the `$`-family trigger character in the text. */
  triggerStart: number
  /** Filter text between the trigger and the caret (may be empty). */
  filter: string
}

/**
 * Matches the `$` trigger at the end of `textBeforeCursor`. Returns null
 * unless the trigger sits at line start or after whitespace and the text
 * after it contains no whitespace or further `$`-family characters.
 */
export function matchSkillTrigger(textBeforeCursor: string): SkillTriggerMatch | null {
  const match = textBeforeCursor.match(SKILL_TRIGGER_RE)
  if (!match) return null
  const filter = match[2] ?? ''
  const triggerStart = textBeforeCursor.length - filter.length - 1
  if (triggerStart < 0) return null
  return { triggerStart, filter }
}

/** The `$`-family characters recognized as the trigger (full-width included). */
export const SKILL_TRIGGER_CHARS = ['$＄¥￥']

/**
 * Views one callable skill as a LoadedSkill with the project-scope source —
 * the shape the badge renderer and the mention parser consume (POO-306 D3:
 * project tier → bare `[skill:slug]`, no plugin prefix). Used by the `$`
 * selection, the `+` menu pick, and the composer's badge/submit merge.
 */
export function composerSkillAsLoadedSkill(skill: ProjectCallableSkill) {
  return {
    slug: skill.slug,
    metadata: {
      name: skill.name,
      description: skill.description,
      // 复查 P3: keep the wire icon (emoji / URL) — without it the badge
      // renderer can't show the emoji and each skill costs 2 unreadable IPC
      // icon lookups per keystroke batch.
      icon: skill.icon ?? undefined,
    },
    content: '',
    path: '',
    source: 'project' as const,
  }
}

/**
 * Builds the MentionItem the SHARED insertion path consumes for a picked
 * composer skill. Project-scope source → `insertMentionText` writes the bare
 * `[skill:slug]` (D3). Used by BOTH the `$` selection and the `+` menu pick.
 */
export function composerSkillMentionItem(skill: ProjectCallableSkill) {
  return {
    id: skill.slug,
    type: 'skill' as const,
    label: skill.name,
    description: skill.description || undefined,
    skill: composerSkillAsLoadedSkill(skill),
  }
}

// ============================================================================
// Hook
// ============================================================================

/** Shape shared with the slash hook — any composer float anchor source. */
export interface SkillMentionInputElement {
  getBoundingClientRect: () => DOMRect
  getCaretRect?: () => DOMRect | null
  /** Underlying editable element, when the handle exposes it. */
  element?: Element | null
  value: string
  selectionStart: number
  /** POO-414 review: what the editor draws RIGHT NOW (DOM text + caret) —
   * during IME composition `value`/`selectionStart` still hold the last
   * COMMITTED frame, so readers that must see composing text prefer this.
   * Present on the real RichTextInputHandle; plain fixtures may omit it. */
  getRenderedInput?: () => { value: string; selectionStart: number }
}

export interface UseInlineSkillMentionOptions {
  inputRef: React.RefObject<SkillMentionInputElement | null>
  /** The project's callable skills (D4) — the ONLY list this panel shows. */
  skills: ProjectCallableSkill[]
}

export interface UseInlineSkillMentionReturn {
  isOpen: boolean
  filter: string
  position: { x: number; y: number }
  filtered: ProjectCallableSkill[]
  handleInputChange: (value: string, cursorPosition: number) => void
  close: () => void
  /** Replaces the trigger + filter with the mention; returns the new value
   * and the caret position right after the inserted badge text.
   * POO-619 COR-04: `triggerStart` rides along so the composer can insert
   * the badge through the editor's undo-able execCommand path. */
  handleSelect: (skill: ProjectCallableSkill) => { value: string; cursorPosition: number; triggerStart: number }
}

export function useInlineSkillMention({
  inputRef,
  skills,
}: UseInlineSkillMentionOptions): UseInlineSkillMentionReturn {
  const [isOpen, setIsOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [position, setPosition] = React.useState({ x: 0, y: 0 })
  const [triggerStart, setTriggerStart] = React.useState(-1)
  // Current input state for handleSelect (no stale closures).
  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })

  // POO-414: while pinyin-pro is still loading, a pinyin-only filter (`$fb`)
  // screens to zero rows and the no-hits branch below closes the panel with
  // the filter reset — the activation condition of usePinyinMatcherRefresh
  // never fires for that query, so nothing re-evaluates it once the module
  // lands. The shared hook arms on that zero-row trigger, kicks the
  // idempotent preload, and re-runs the LIVE input through handleInputChange
  // on landing (see usePinyinLandingRerun).
  const { armLandingRerun, disarmLandingRerun, handleInputChangeRef } = usePinyinLandingRerun({
    inputRef,
    lastInputRef: currentInputRef,
  })

  // POO-414 review fix: if the startup idle prefetch failed, opening the panel
  // (or typing a filter) retries the preload; the bump recomputes `filtered`
  // once the pinyin tiers land so results typed during the load window upgrade.
  const pinyinReadyBump = usePinyinMatcherRefresh(isOpen || filter !== '')

  const filtered = React.useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    return filterBySearchQuery(skills, filter, skill => ({ name: skill.name, description: skill.description }))
  }, [skills, filter, pinyinReadyBump])

  const handleInputChange = React.useCallback((value: string, cursorPosition: number) => {
    currentInputRef.current = { value, cursorPosition }

    const textBeforeCursor = value.slice(0, cursorPosition)
    const trigger = matchSkillTrigger(textBeforeCursor)
    // Same "no hits → closed" cadence as the slash menu: with nothing to
    // pick, Enter must reach the SEND path, not a phantom selection.
    const nextFilter = trigger?.filter ?? ''
    const hasHits = !!trigger && skills.length > 0
      && filterBySearchQuery(skills, nextFilter, skill => ({ name: skill.name, description: skill.description })).length > 0

    if (trigger && hasHits) {
      disarmLandingRerun()
      setTriggerStart(trigger.triggerStart)
      setFilter(nextFilter)
      if (inputRef.current) {
        // Same caret anchor contract as the slash/mention floats
        // (composer-float-anchor.ts): real caret rect first, container
        // fallback with the real line height.
        const anchor = resolveComposerFloatAnchor(inputRef.current, textBeforeCursor)
        if (anchor) setPosition(anchor)
      }
      setIsOpen(true)
    } else {
      if (trigger && skills.length > 0) armLandingRerun()
      else disarmLandingRerun()
      setIsOpen(false)
      setFilter('')
      setTriggerStart(-1)
    }
  }, [inputRef, skills, armLandingRerun, disarmLandingRerun])

  // The shared rerun fires from an effect gated on the landing tick only —
  // keep its ref on the freshest handler closure (see usePinyinLandingRerun).
  handleInputChangeRef.current = handleInputChange

  const handleSelect = React.useCallback((skill: ProjectCallableSkill): { value: string; cursorPosition: number; triggerStart: number } => {
    let result = { value: '', cursorPosition: 0, triggerStart: -1 }
    if (triggerStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      // D3: ONE insertion path for every skill mention — build the same
      // MentionItem the `@` menu builds (project-scope source → bare slug)
      // and let insertMentionText do the splice.
      const inserted = insertMentionText(currentValue, cursorPosition, triggerStart, composerSkillMentionItem(skill))
      result = { ...inserted, triggerStart }
    }

    // NOTE: no side-effect callback here — the PANEL layer owns the pick
    // action (its onSelect prop), which applies the returned value and then
    // closes. Calling back into the composer from inside the hook would
    // recurse (composer → handleSelect → composer → …).
    setIsOpen(false)
    setFilter('')
    setTriggerStart(-1)

    return result
  }, [triggerStart])

  // POO-414 review: an explicit dismiss must also disarm the pinyin-landing
  // rerun — Esc while a zero-row query waits for the module otherwise lets
  // the landing pop the panel anyway.
  const close = React.useCallback(() => {
    disarmLandingRerun()
    setIsOpen(false)
    setFilter('')
    setTriggerStart(-1)
  }, [disarmLandingRerun])

  return {
    isOpen,
    filter,
    position,
    filtered,
    handleInputChange,
    close,
    handleSelect,
  }
}

// ============================================================================
// Panel component
// ============================================================================

export interface InlineSkillMentionProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  skills: ProjectCallableSkill[]
  filter?: string
  /** Caret anchor (the hook's position) — the fallback when no composer
   * card ref is available. */
  position: { x: number; y: number }
  onSelect: (skill: ProjectCallableSkill) => void
  /** POO-403 U4: the 「创建技能…」 tail row — the shell opens a new session
   * prefilled with the system skill-creator mention (no panel of its own);
   * absent renders the row disabled. */
  onCreateSkill?: () => void
  className?: string
  /** POO-397 规则 01 — the composer container's live width; the panel clamps
   * it to [420, viewport − 16] (safe default 480). */
  composerWidth?: number
  /** POO-402 规则 12 — the composer card (FreeFormInput's containerRef): the
   * panel pins to its top edge and matches its width instead of the caret. */
  composerRef?: React.RefObject<HTMLElement | null>
}

const PANEL_MAX_HEIGHT = 440

export function InlineSkillMention({
  open,
  onOpenChange,
  skills,
  filter = '',
  position,
  onSelect,
  onCreateSkill,
  className,
  composerWidth,
  composerRef,
}: InlineSkillMentionProps) {
  const { t } = useTranslation()
  const menuRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const [panelPos, setPanelPos] = React.useState<{ left: number; bottom: number; width: number; listMax: number } | null>(null)
  // POO-449 U2: the caret panel portals to body (ViewportPortal) — the
  // surface owner closes it through the host's own open contract.
  useRegisterBodyLayer(open, () => onOpenChange(false), 'SkillMentionMenu')

  // POO-414 review fix: fallback preload retry + recompute bump (see
  // useInlineSkillMention above).
  const pinyinReadyBump = usePinyinMatcherRefresh(open || filter !== '')

  const filtered = React.useMemo(() => {
    void pinyinReadyBump // recompute trigger once the lazy module lands
    return filterBySearchQuery(skills, filter, skill => ({ name: skill.name, description: skill.description }))
  }, [skills, filter, pinyinReadyBump])

  const isOpen = open && filtered.length > 0
  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])
  // C1（规则 11）: with a filter word the tail row AND the footer collapse.
  const showTail = filter === ''

  // 技能一组（单组不显示标题）；行 = 图标 + 名称 + 描述（+ 空间标签）。
  const sections = React.useMemo<FlatSection[]>(() => {
    const skillRows: FlatRow[] = filtered.map((skill) => {
      const tagKey = skillSourceTagKey(skill.source)
      return {
        kind: 'item',
        id: `skill:${skill.slug}`,
        testid: 'skill-picker-row',
        icon: <FlatSkillIcon icon={skill.icon} />,
        name: skill.name,
        tag: tagKey
          ? (
              <span
                data-testid="skill-picker-space-tag"
                className="shrink-0 rounded bg-foreground/5 px-1 py-0.5 text-[12px] leading-none text-muted-foreground"
              >
                {t(tagKey)}
              </span>
            )
          : undefined,
        description: skill.description || undefined,
        title: skill.description ? `${skill.name} — ${skill.description}` : skill.name,
        run: () => {
          onSelect(skill)
          onOpenChange(false)
        },
      }
    })
    if (showTail) {
      skillRows.push({
        kind: 'tail',
        id: 'skills-add',
        testid: 'skill-picker-add',
        icon: <Plus className="h-4 w-4" aria-hidden="true" />,
        // POO-403 U4: the tail row is the guided create entry — the shell
        // opens a new session prefilled with the system skill-creator mention.
        name: t('chat.skillPicker.createSkill'),
        // 宿主没传回调 → 该行置灰、不可选（规则 06）。
        run: onCreateSkill
          ? () => {
              onCreateSkill()
              onOpenChange(false)
            }
          : undefined,
      })
    }
    return [{ id: 'skills', title: t('chat.plusMenu.skills'), rows: skillRows }]
  }, [t, filtered, showTail, onSelect, onOpenChange, onCreateSkill])

  // 键盘按扁平列表序号（规则 08 的 ↑↓/Enter/Esc；空格属于正在输入的草稿，
  // 不路由——这是输入中的浮层，与「+」面板不同）。
  const selectableRows = React.useMemo(
    () => sections.flatMap(section => section.rows.filter(isSelectableRow)),
    [sections],
  )
  const { selectedIndex, setSelectedIndex } = useFlatPanelKeyboard({
    open: isOpen,
    rows: selectableRows,
    onClose: close,
    spaceActivates: false,
  })

  // 筛选词变化 → 高亮回到第一行（306 复查 P1：序号与渲染同源）。
  React.useEffect(() => {
    setSelectedIndex(0)
  }, [filter, setSelectedIndex])

  // 位置与宽度（规则 12，与「+」面板同一套几何）：贴输入框卡片上沿、等宽、
  // 左缘对齐；有底部提示行时列表高扣掉预留，没有时不扣。没有卡片 rect
  // （markup 测试 / 未接线）时维持贴光标的现状锚点。
  React.useLayoutEffect(() => {
    if (!isOpen) {
      setPanelPos(null)
      return
    }
    const reserve = showTail ? FLAT_FOOTER_RESERVE : 0
    const rect = composerRef?.current?.getBoundingClientRect()
    if (rect) {
      const width = clampComposerPanelWidth(rect.width > 0 ? rect.width : composerWidth)
      setPanelPos({
        left: flatLeftAligned(rect.left, width),
        bottom: flatBottomAbove(rect.top),
        width,
        listMax: flatListMaxHeight(rect.top, reserve),
      })
      return
    }
    const width = clampComposerPanelWidth(composerWidth)
    setPanelPos({
      left: clampFloatLeft(position.x, width),
      bottom: clampFloatBottom(position.y, PANEL_MAX_HEIGHT),
      width,
      listMax: flatListMaxHeight(position.y, reserve),
    })
  }, [isOpen, showTail, composerRef, composerWidth, position.x, position.y])

  React.useEffect(() => {
    scrollFlatSelectionIntoView(listRef.current)
  }, [selectedIndex, isOpen])

  // Close on click outside.
  React.useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onOpenChange(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen, onOpenChange])

  // R-AT: viewport-anchored floats close on viewport/layout change.
  useCloseOnViewportResize(isOpen, close)

  if (!isOpen || !panelPos) return null

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-testid="inline-skill-mention"
        className={cn('fixed z-dropdown', className)}
        style={{
          left: panelPos.left,
          bottom: panelPos.bottom,
          width: panelPos.width,
        }}
      >
        <FlatPanel
          listRef={listRef}
          sections={sections}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
          footer={showTail ? <FlatFooter /> : undefined}
          listMaxHeight={panelPos.listMax}
        />
      </div>
    </ViewportPortal>
  )
}
