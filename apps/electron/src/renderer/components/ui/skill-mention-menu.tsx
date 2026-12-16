/**
 * POO-306 D5 — the inline `$` skill panel and its state hook.
 *
 * This file previously hosted the deprecated pre-POO-196 `@` skill picker
 * (unused anywhere — verified before this rewrite); the POO-306 card owns the
 * path now and re-uses the two export names for the new surface.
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
 * Structure mirrors `useInlineSlashCommand` (slash-command-menu.tsx): the
 * hook owns trigger/filter/caret-anchor state; the component is the float
 * (ViewportPortal + `z-dropdown`), does its own document-level keydown
 * routing while open, and never steals focus from the composer.
 *
 * POO-397 U4 — the panel body IS the shared tabbed big panel
 * (PickerBigPanel): with a prompts directory in (规则 06: absent/empty → no
 * tabs) the 技能｜常用提示词 tabs ride on top, the `$filter` line stays a
 * READONLY display (the search term lives in the composer body), and the
 * panel width follows the composer container (规则 01, clamped). The
 * keyboard walks the CURRENT tab's filtered list; ⌘1/⌘2 switch tabs
 * (IME-composing keys never route); a prompt Enter goes through the host's
 * `onPickPromptName` (the `/名称 ` insertion lives in FreeFormInput — the
 * `/`-trigger strip path must NOT run here, wrong trigger family).
 */
import * as React from 'react'
import { cn } from '@/lib/utils'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatBottom,
  clampFloatLeft,
} from '@/components/ui/viewport-portal'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import { insertMentionText } from '@/components/ui/mention-menu'
import { PickerBigPanel, clampComposerPanelWidth } from '@/components/ui/PickerBigPanel'
import type { PickerPanelMode, PickerPanelPrompt } from '@/components/ui/PickerBigPanel'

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
   * and the caret position right after the inserted badge text. */
  handleSelect: (skill: ProjectCallableSkill) => { value: string; cursorPosition: number }
  /** 复查 F2 — splices the ACTIVE trigger..caret range out of the hook's
   * STORED value+caret snapshot (never reads the live DOM): the prompt pick's
   * strip path uses this so a program-moved caret cannot re-scope the removal.
   * `start` is the trigger index in the ORIGINAL value; `cursorPosition` is
   * the caret position in the RETURNED value (the removal point). Null when
   * no trigger is active — the caller must NOT strip anything then. */
  stripActiveTrigger: () => { value: string; cursorPosition: number; start: number } | null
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

  const filtered = React.useMemo(
    () => filterBySearchQuery(skills, filter, skill => ({ name: skill.name, description: skill.description })),
    [skills, filter],
  )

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
      setIsOpen(false)
      setFilter('')
      setTriggerStart(-1)
    }
  }, [inputRef, skills])

  const handleSelect = React.useCallback((skill: ProjectCallableSkill): { value: string; cursorPosition: number } => {
    let result = { value: '', cursorPosition: 0 }
    if (triggerStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      // D3: ONE insertion path for every skill mention — build the same
      // MentionItem the `@` menu builds (project-scope source → bare slug)
      // and let insertMentionText do the splice.
      result = insertMentionText(currentValue, cursorPosition, triggerStart, composerSkillMentionItem(skill))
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

  const close = React.useCallback(() => {
    setIsOpen(false)
    setFilter('')
    setTriggerStart(-1)
  }, [])

  // 复查 F2 — the stored-snapshot strip for the PROMPT pick (mirror of the
  // slash hook's slashStart strip, slash-command-menu.tsx). Every path that
  // closes the hook resets triggerStart to −1, so `triggerStart < 0` is
  // exactly "no active trigger"; stripping then would cut the draft before
  // the caret (帮我整理 $周报 → 「帮我整理 」丢失). The range comes from the
  // snapshot `currentInputRef` — NOT a live DOM re-match, which a
  // program-moved caret turns into the wrong interval.
  const stripActiveTrigger = React.useCallback((): { value: string; cursorPosition: number; start: number } | null => {
    if (triggerStart < 0) return null
    const { value, cursorPosition } = currentInputRef.current
    return {
      value: `${value.slice(0, triggerStart)}${value.slice(cursorPosition)}`,
      cursorPosition: triggerStart,
      start: triggerStart,
    }
  }, [triggerStart])

  return {
    isOpen,
    filter,
    position,
    filtered,
    handleInputChange,
    close,
    handleSelect,
    stripActiveTrigger,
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
  position: { x: number; y: number }
  onSelect: (skill: ProjectCallableSkill) => void
  /** 「添加技能到项目…」 tail row; absent renders the row disabled. */
  onOpenProjectSkills?: () => void
  className?: string
  // --- POO-397 U4 extension props (absent → the current single-column
  // behavior: no tabs, skills keyboard only) ---
  /** The project's prompts directory — absent/empty renders NO tab header
   * (规则 06: the panel falls back to the current single column). */
  promptTemplates?: ReadonlyArray<PickerPanelPrompt>
  /** A prompt row's pick — the host inserts `/名称 ` (POO-305 D3 semantics
   * over the `$` trigger, NOT the `/` strip path). */
  onPickPromptName?: (name: string) => void
  /** The prompts tab's 「新建常用提示词…」 tail row; absent renders disabled. */
  onCreatePrompt?: () => void
  /** POO-397 规则 01 — the composer container's live width; the panel clamps
   * it to [420, viewport − 16] (safe default 480). */
  composerWidth?: number
}

const PANEL_MAX_HEIGHT = 440

export function InlineSkillMention({
  open,
  onOpenChange,
  skills,
  filter = '',
  position,
  onSelect,
  onOpenProjectSkills,
  className,
  promptTemplates,
  onPickPromptName,
  onCreatePrompt,
  composerWidth,
}: InlineSkillMentionProps) {
  const menuRef = React.useRef<HTMLDivElement>(null)
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  // POO-397 规则 03: the panel's active tab. `$` always opens on the skills
  // tab (reset below); ⌘1/⌘2 and the tab header switch it.
  const [mode, setMode] = React.useState<PickerPanelMode>('skills')

  const filtered = React.useMemo(
    () => filterBySearchQuery(skills, filter, skill => ({ name: skill.name, description: skill.description })),
    [skills, filter],
  )

  // 规则 06: no directory (or an empty one) → no tab header, single column.
  const hasPromptsRow = !!promptTemplates && promptTemplates.length > 0
  // The prompts tab's own filtered list — the SAME matcher the list renders.
  const promptsFiltered = React.useMemo(
    () => (hasPromptsRow
      ? filterBySearchQuery([...promptTemplates], filter, prompt => ({ name: prompt.name, description: prompt.description ?? '' }))
      : []),
    [promptTemplates, filter, hasPromptsRow],
  )

  // `$` opens on the skills tab — every open transition re-anchors it.
  React.useEffect(() => {
    if (open) setMode('skills')
  }, [open])

  // Reset selection when the filter moves OR the tab switches (selection
  // 归 0 — the new tab's walk restarts on its first row, 306 复查 P1).
  React.useEffect(() => {
    setSelectedIndex(0)
  }, [filter, mode])

  // Keyboard navigation while the panel floats. ↑↓/Enter/Tab walk the
  // CURRENT tab's filtered list — the same memo the highlight renders. IME
  // composition keys belong to the input method — never select with them
  // (R-AT, same as the other inline menus).
  React.useEffect(() => {
    if (!open || filtered.length === 0) return

    const activeLen = mode === 'skills' ? filtered.length : promptsFiltered.length
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      // POO-397 规则 03: ⌘1/⌘2 switch tabs (⌘2 only when the prompts tab
      // exists).
      if ((e.metaKey || e.ctrlKey) && e.key === '1') {
        e.preventDefault()
        setMode('skills')
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '2') {
        e.preventDefault()
        if (hasPromptsRow) setMode('prompts')
        return
      }
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          if (activeLen > 0) setSelectedIndex(prev => (prev + 1) % activeLen)
          break
        case 'ArrowUp':
          e.preventDefault()
          if (activeLen > 0) setSelectedIndex(prev => (prev - 1 + activeLen) % activeLen)
          break
        case 'Enter':
        case 'Tab':
          e.preventDefault()
          if (mode === 'skills') {
            if (filtered[selectedIndex]) {
              onSelect(filtered[selectedIndex]!)
              onOpenChange(false)
            }
          } else {
            const pickedPrompt = promptsFiltered[selectedIndex]
            if (pickedPrompt) {
              onPickPromptName?.(pickedPrompt.name)
              onOpenChange(false)
            }
          }
          break
        case 'Escape':
          e.preventDefault()
          onOpenChange(false)
          break
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, filtered, promptsFiltered, mode, selectedIndex, onSelect, onOpenChange, onPickPromptName, hasPromptsRow])

  // Close on click outside.
  React.useEffect(() => {
    if (!open) return

    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onOpenChange(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [open, onOpenChange])

  // Scroll the keyboard selection into view.
  React.useEffect(() => {
    if (!menuRef.current) return
    const selectedEl = menuRef.current.querySelector('[data-selected="true"]')
    if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  // R-AT: viewport-anchored floats close on viewport/layout change.
  useCloseOnViewportResize(open && filtered.length > 0, () => onOpenChange(false))

  if (!open || filtered.length === 0) return null

  // POO-397 规则 01: the panel is composer-equal-width, clamped to the
  // viewport (safe default 480 — never NaN in markup/SSR contexts). The
  // anchor stays the caret.
  const panelWidth = clampComposerPanelWidth(composerWidth)
  const bottomPosition = clampFloatBottom(position.y, PANEL_MAX_HEIGHT)
  const leftPosition = clampFloatLeft(position.x, panelWidth)

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-testid="inline-skill-mention"
        className={cn(
          'fixed z-dropdown flex flex-col overflow-hidden rounded-[8px] bg-background text-foreground shadow-modal-small',
          className,
        )}
        style={{
          left: leftPosition,
          bottom: bottomPosition,
          width: panelWidth,
          maxHeight: PANEL_MAX_HEIGHT,
        }}
      >
        <PickerBigPanel
          mode={mode}
          onModeChange={setMode}
          hasPromptsRow={hasPromptsRow}
          skills={skills}
          prompts={promptTemplates ?? []}
          selectedSkill={selectedIndex}
          selectedPrompt={selectedIndex}
          onHoverSkill={setSelectedIndex}
          onHoverPrompt={setSelectedIndex}
          onPickSkill={(skill) => {
            onSelect(skill)
            onOpenChange(false)
          }}
          onPickPrompt={(template) => {
            onPickPromptName?.(template.name)
            onOpenChange(false)
          }}
          onOpenProjectSkills={onOpenProjectSkills}
          onCreatePrompt={onCreatePrompt}
          // The search term lives in the composer body — the panel shows the
          // READONLY `$filter` line (same display as the old small header).
          searchValue={filter}
          onSearchValueChange={() => {}}
          searchDisplay={filter ? `$${filter}` : '$'}
        />
      </div>
    </ViewportPortal>
  )
}
