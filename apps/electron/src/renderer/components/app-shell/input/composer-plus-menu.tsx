/**
 * POO-306 D1 — the 「+」 composer entry's two-level menu (desktop float) and
 * the compact bottom drawer.
 *
 * Desktop: a short first-level menu floats ABOVE the 「+」 button (same
 * float contract as the slash/mention panels: ViewportPortal + `z-dropdown`,
 * clamped to the viewport, never spilling out of the window). Rows:
 * 上传文件 · 引用项目文件 · 技能 ›. Hovering 技能 PREVIEWS the second layer
 * (no focus steal); clicking it (or → / Enter on it) EXPANDS the panel and
 * moves focus into its search box. Esc collapses the second layer first,
 * then the menu; ← collapses the layer. The skills panel itself is the
 * shared SkillPickerList (D6) — same list, same pinyin matching as `$`.
 *
 * Compact: the same entries in a bottom drawer (CompactSourceSelector's
 * Drawer shape); the skills list expands INSIDE the drawer.
 *
 * POO-305 extension points: the fourth row 「常用提示词 ›」 is POO-305's,
 * wired together with its props (passing `promptTemplates` +
 * `onPickPrompt`/`onCreatePrompt` lights the row and its second layer up).
 * 修正单 2 N5: this file no longer reserves a keyboard slot for it — the
 * row ships WITH POO-305's props, and a reserved invisible row let ↑↓ cycle
 * onto nothing. This card never passes the props.
 *
 * POO-397 U2 — the second layer IS the shared tabbed big panel
 * (PickerBigPanel): 技能› lands on the skills tab, 常用提示词› on the prompts
 * tab; the layer width follows the composer container (规则 01, clamped to
 * `[420, viewport − 16]`), and the keyboard walks the SAME filtered list the
 * highlight renders (the one-memo discipline, 306 复查 P1). ⌘1/⌘2 switch
 * tabs; hover preview / ← / Esc behavior is untouched (Q2-A).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, FileText, NotebookPen, Paperclip, Plus, Zap } from 'lucide-react'

import { cn } from '@/lib/utils'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatLeft,
  FLOAT_VIEWPORT_MARGIN,
} from '@/components/ui/viewport-portal'
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { SkillPickerList } from '@/components/ui/SkillPickerList'
import { PickerBigPanel, clampComposerPanelWidth } from '@/components/ui/PickerBigPanel'
import type { PickerPanelMode } from '@/components/ui/PickerBigPanel'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

// ============================================================================
// Shared prop shapes
// ============================================================================

/** POO-305 extension point — minimal shape this menu needs; POO-305 owns the
 * real template contract and may widen it behind the same prop name. */
export interface ComposerPlusPromptTemplate {
  id: string
  name: string
  description?: string | null
}

export interface ComposerPlusEntriesProps {
  /** 现有的 handleAttachClick — type/size limits unchanged (D1). */
  onUpload: () => void
  /** Insert `@` at the caret and open the existing project-file float (D1). */
  onMentionFile: () => void
  /** D4's composer skills (server-merged callable directory). */
  skills: ProjectCallableSkill[]
  skillsLoadFailed?: boolean
  onSkillsRetry?: () => void
  /** 「添加技能到项目…」 — into the existing project skills page. */
  onOpenProjectSkills?: () => void
  onPickSkill: (skill: ProjectCallableSkill) => void
  // --- POO-305 extension points (all optional; absent = row not rendered) ---
  promptTemplates?: ComposerPlusPromptTemplate[]
  onPickPrompt?: (template: ComposerPlusPromptTemplate) => void
  onCreatePrompt?: () => void
  // --- P2-1: the prompt directory's degradation faces (mirror the skills
  // layer's skillsLoadFailed/onSkillsRetry). Absent = the host does not wire
  // the directory status; an empty list then reads as the plain empty state
  // (the landing page keeps that shape). ---
  promptsLoadFailed?: boolean
  promptsLoading?: boolean
  onPromptsRetry?: () => void
}

type LayerId = 'none' | 'skills' | 'prompts'

// 复查 P3: the 「常用提示词」 preview layer is COLLAPSED to the prop types
// and a minimal placeholder render — the three copy keys were referenced only
// through dynamic construction (`chat.plusMenu.prompts/searchPrompts/
// createPrompt`), which both dodged the i18n coverage gate and was missing
// from the locale files. The real layer (row, keys, search, keyboard) is
// POO-305's; the types below stay as its extension point.

const MENU_CONTAINER = 'overflow-hidden rounded-[8px] bg-background text-foreground shadow-modal-small'
const MENU_ROW = 'flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none hover:bg-foreground/5'
const ROW_ICON = 'h-4 w-4 shrink-0 text-muted-foreground'
// POO-397 规则 01: the layer width is the composer container's live width
// clamped to [420, viewport − 2×FLOAT_VIEWPORT_MARGIN] — computed per host
// via clampComposerPanelWidth (safe default 480 when the width is unknown).
// 复查 F1: 320 cut the tabbed big panel off — the single source now feeds
// BOTH the layer box and the inner PickerBigPanel's maxHeight.
const LAYER_MAX_HEIGHT = 440

// ============================================================================
// Desktop two-level float
// ============================================================================

export interface ComposerPlusMenuProps extends ComposerPlusEntriesProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The 「+」 button — the menu anchors above its left edge. */
  anchorRef: React.RefObject<HTMLElement | null>
  /** D1 (复查 P3 小项): called when a keyboard action collapses the second
   * layer (←) so the host can return focus to the composer instead of
   * letting it fall to body. Hover-preview collapse never calls this. */
  onRequestComposerFocus?: () => void
  /** POO-397 规则 01 — the composer container's live width (the host
   * measures it). The second layer clamps it to [420, viewport − 16];
   * absent/unknown → safe default 480. */
  composerWidth?: number
}

export function ComposerPlusMenu({
  open,
  onOpenChange,
  anchorRef,
  onRequestComposerFocus,
  composerWidth,
  onUpload,
  onMentionFile,
  skills,
  skillsLoadFailed,
  onSkillsRetry,
  onOpenProjectSkills,
  onPickSkill,
  promptTemplates,
  onPickPrompt,
  onCreatePrompt,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
}: ComposerPlusMenuProps) {
  const { t } = useTranslation()
  const menuRef = React.useRef<HTMLDivElement>(null)
  const layerRef = React.useRef<HTMLDivElement | null>(null)
  const searchInputRef = React.useRef<HTMLInputElement | null>(null)
  const [activeRow, setActiveRow] = React.useState(0)
  const [layer, setLayer] = React.useState<LayerId>('none')
  const [search, setSearch] = React.useState('')
  const [selectedSkillIndex, setSelectedSkillIndex] = React.useState(0)
  // POO-305 D4: the prompts layer walks its own filtered list with the same
  // ↑↓/Enter contract as the skills layer.
  const [selectedPromptIndex, setSelectedPromptIndex] = React.useState(0)
  /** True once the layer was expanded EXPLICITLY (click / → / Enter) — a
   * hover preview collapses on mouse leave; an expanded layer stays. */
  const expandedRef = React.useRef(false)
  /** Focus the layer's search box ONLY on explicit expansion (D1). */
  const focusSearchPendingRef = React.useRef(false)
  /** Bumped on every EXPLICIT expansion so the focus effect re-runs even
   * when a hover preview had already opened the same layer. */
  const [focusTick, setFocusTick] = React.useState(0)
  const [menuPosition, setMenuPosition] = React.useState<{ left: number; bottom: number } | null>(null)
  const [layerPosition, setLayerPosition] = React.useState<{ left: number; top: number } | null>(null)

  const hasSkillsLayer = layer === 'skills'
  const hasPromptsLayer = layer === 'prompts'
  // 修正单 2 N5: the fourth row ships WITH POO-305's props — the row renders
  // only when the host actually passes `promptTemplates`, and the keyboard
  // row count follows the RENDERED rows (↑↓ must never land on an invisible
  // row).
  const hasPromptsRow = promptTemplates !== undefined
  const rowCount = hasPromptsRow ? 4 : 3
  // POO-397 规则 01: the second layer is composer-equal-width, clamped to
  // the viewport (safe default 480 — never NaN in markup/SSR contexts).
  const layerWidth = clampComposerPanelWidth(composerWidth)

  // 复查 P1-2: the keyboard index and the highlighted row must live on the
  // SAME list. The SkillPickerList highlights `filterBySearchQuery(skills,
  // search)[index]` — so the ↑↓/Enter keys walk exactly that list (one
  // matcher, shared with the `$` panel; empty search = the original list).
  const filteredSkills = React.useMemo(
    () => filterBySearchQuery(skills, search, skill => ({ name: skill.name, description: skill.description })),
    [skills, search],
  )

  // POO-305 D4 (CMD-11): the prompts layer screens through the SAME pinyin
  // matcher — name verbatim → initials → full pinyin, description verbatim.
  const filteredPrompts = React.useMemo(
    () => filterBySearchQuery(promptTemplates ?? [], search, prompt => ({ name: prompt.name, description: prompt.description ?? '' })),
    [promptTemplates, search],
  )

  // Reset transient state on close.
  React.useEffect(() => {
    if (open) return
    setActiveRow(0)
    setLayer('none')
    setSearch('')
    setSelectedSkillIndex(0)
    setSelectedPromptIndex(0)
    setLayerPosition(null)
    expandedRef.current = false
    focusSearchPendingRef.current = false
  }, [open])

  // First-layer placement: above the 「+」 button, left-aligned with it,
  // clamped so the menu never exits the window (D1).
  React.useLayoutEffect(() => {
    if (!open) {
      setMenuPosition(null)
      return
    }
    const rect = anchorRef.current?.getBoundingClientRect()
    if (!rect) return
    setMenuPosition({
      left: clampFloatLeft(rect.left + 10, 240),
      bottom: Math.max(FLOAT_VIEWPORT_MARGIN, window.innerHeight - rect.top + 8),
    })
  }, [open, anchorRef])

  // Explicit expansion moves focus into the layer's search box. Fired from
  // the expand action itself (not an effect keyed on `layer`): a hover
  // preview may already have set the same layer, and the effect must run
  // exactly when the user EXPANDS (D1 — preview never steals focus).
  React.useEffect(() => {
    if (layer === 'none' || !focusSearchPendingRef.current) return
    focusSearchPendingRef.current = false
    const timer = setTimeout(() => searchInputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [layer, focusTick])

  // Second-layer placement: right of the first layer, top-aligned; shifted
  // up when it would exit below, flipped left when it would exit right (D1).
  // 复查 F1: the fallback is LAYER_MAX_HEIGHT — the first frame runs BEFORE
  // the layer mounts (it renders only once a position exists), so there is
  // no measured height yet and the estimate must err on the TALLER side;
  // clamping with a smaller guess let a 440px layer hang past the window
  // bottom. The re-clamp effect below measures the real box once it exists.
  React.useLayoutEffect(() => {
    if (!open || layer === 'none') {
      setLayerPosition(null)
      return
    }
    const menuRect = menuRef.current?.getBoundingClientRect()
    if (!menuRect) return
    const margin = FLOAT_VIEWPORT_MARGIN
    const height = layerRef.current?.offsetHeight ?? LAYER_MAX_HEIGHT
    let left = menuRect.right + 8
    if (left + layerWidth > window.innerWidth - margin) {
      left = Math.max(margin, menuRect.left - layerWidth - 8)
    }
    let top = menuRect.top
    if (top + height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - height - margin)
    }
    setLayerPosition({ left, top })
  }, [open, layer, search, filteredSkills.length, filteredPrompts.length, skillsLoadFailed, layerWidth])

  // 复查 F1: once the layer IS in the DOM, re-measure its real offsetHeight
  // and re-clamp `top` when the first-frame estimate missed. A shorter-than-
  // estimated layer settles back down toward the viewport bottom; a taller
  // one can never — the clamp keeps it inside the window either way.
  React.useLayoutEffect(() => {
    if (!open || layer === 'none' || !layerPosition) return
    const realHeight = layerRef.current?.offsetHeight
    if (!realHeight) return
    const margin = FLOAT_VIEWPORT_MARGIN
    const clampedTop = Math.max(margin, window.innerHeight - realHeight - margin)
    if (layerPosition.top !== clampedTop) {
      setLayerPosition(prev => (prev ? { ...prev, top: clampedTop } : prev))
    }
  }, [open, layer, layerPosition])

  const collapseLayer = React.useCallback(() => {
    expandedRef.current = false
    setLayer('none')
    setSearch('')
    setSelectedSkillIndex(0)
    setSelectedPromptIndex(0)
  }, [])

  const expandLayer = React.useCallback((id: LayerId) => {
    expandedRef.current = true
    focusSearchPendingRef.current = true
    setFocusTick(t => t + 1)
    setLayer(id)
    setSearch('')
    setSelectedSkillIndex(0)
    setSelectedPromptIndex(0)
  }, [])

  // POO-397 规则 03: a tab switch INSIDE the open layer (tab click or
  // ⌘1/⌘2). The layer stays expanded; the shared search box keeps focus;
  // the search and both keyboard selections re-anchor (selection 归 0) so
  // ↑↓/Enter restart on the new tab's filtered list (306 复查 P1 discipline).
  const changeMode = React.useCallback((mode: PickerPanelMode) => {
    const next: LayerId = mode === 'prompts' ? 'prompts' : 'skills'
    if (next === layer) return
    setSearch('')
    setSelectedSkillIndex(0)
    setSelectedPromptIndex(0)
    setLayer(next)
  }, [layer])

  // A filter keystroke re-anchors the keyboard selection on the filtered list.
  React.useEffect(() => {
    setSelectedSkillIndex(0)
    setSelectedPromptIndex(0)
  }, [search])

  // 复查 P3 小项: keep the keyboard-highlighted row visible — the same
  // contract as the `$` panel's own selection scroller.
  React.useEffect(() => {
    if (!layerRef.current) return
    const selectedEl = layerRef.current.querySelector('[data-selected="true"]')
    if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' })
  }, [selectedSkillIndex, selectedPromptIndex, layer, search, filteredSkills.length, filteredPrompts.length, skillsLoadFailed])

  const runRow = React.useCallback((row: number) => {
    switch (row) {
      case 0:
        onOpenChange(false)
        onUpload()
        break
      case 1:
        onOpenChange(false)
        onMentionFile()
        break
      case 2:
        expandLayer('skills')
        break
      // POO-305 D4 (CMD-12): the fourth row expands the prompts layer.
      case 3:
        expandLayer('prompts')
        break
    }
  }, [onOpenChange, onUpload, onMentionFile, expandLayer])

  // Keyboard contract (D1) — document-level while the menu floats, the same
  // pattern as the other inline menus. IME composition keys never route.
  React.useEffect(() => {
    if (!open) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (layer !== 'none') {
        // D1 (复查 P2): a HOVER PREVIEW is not an expansion — Enter / → / Tab
        // act as the expand action; previewed content never acts on keys (no
        // pick without an explicit expansion). 修正单 2 N3: Tab joined the
        // expand set — on the pick branch below it would otherwise pick the
        // highlighted row straight out of the hover preview.
        if (!expandedRef.current && (e.key === 'Enter' || e.key === 'ArrowRight' || e.key === 'Tab')) {
          e.preventDefault()
          expandLayer(layer)
          return
        }
        // POO-397 规则 03: ⌘1/⌘2 switch the big panel's tabs (⌘2 only when
        // the prompts tab exists — the tab header follows hasPromptsRow).
        // IME composition keys never route (guard above).
        if ((e.metaKey || e.ctrlKey) && e.key === '1') {
          e.preventDefault()
          changeMode('skills')
          return
        }
        if ((e.metaKey || e.ctrlKey) && e.key === '2') {
          e.preventDefault()
          if (hasPromptsRow) changeMode('prompts')
          return
        }
        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault()
            if (layer === 'skills' && filteredSkills.length > 0) {
              setSelectedSkillIndex(prev => (prev + 1) % filteredSkills.length)
            } else if (layer === 'prompts' && filteredPrompts.length > 0) {
              setSelectedPromptIndex(prev => (prev + 1) % filteredPrompts.length)
            }
            break
          case 'ArrowUp':
            e.preventDefault()
            if (layer === 'skills' && filteredSkills.length > 0) {
              setSelectedSkillIndex(prev => (prev - 1 + filteredSkills.length) % filteredSkills.length)
            } else if (layer === 'prompts' && filteredPrompts.length > 0) {
              setSelectedPromptIndex(prev => (prev - 1 + filteredPrompts.length) % filteredPrompts.length)
            }
            break
          case 'Enter':
          case 'Tab':
            e.preventDefault()
            if (layer === 'skills') {
              // 复查 P1-2: pick from the FILTERED list — the same list the
              // highlight renders (an unfiltered `skills[index]` pick ignores
              // the search box entirely).
              const picked = filteredSkills[selectedSkillIndex]
              if (picked) {
                onOpenChange(false)
                onPickSkill(picked)
              }
            } else if (layer === 'prompts') {
              // POO-305 D4: the same filtered-list pick discipline as the
              // skills layer. The 「新建常用提示词…」 tail row is click-only
              // (same as the skills layer's 添加 row) — Enter acts only on a
              // highlighted prompt row.
              const pickedPrompt = filteredPrompts[selectedPromptIndex]
              if (pickedPrompt) {
                onOpenChange(false)
                onPickPrompt?.(pickedPrompt)
              }
            }
            break
          case 'ArrowLeft':
          case 'Escape':
            e.preventDefault()
            collapseLayer()
            // 复查 P3 小项: ← 收起第二层后焦点不能落 body —— 回输入框
            // （悬停预览的收起走 onMouseLeave，不会到这里，不抢焦点）。
            if (e.key === 'ArrowLeft') onRequestComposerFocus?.()
            break
        }
        return
      }

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setActiveRow(prev => (prev + 1) % rowCount)
          break
        case 'ArrowUp':
          e.preventDefault()
          setActiveRow(prev => (prev - 1 + rowCount) % rowCount)
          break
        case 'ArrowRight':
          e.preventDefault()
          if (activeRow === 2) expandLayer('skills')
          // POO-305 D4: → on the fourth row expands the prompts layer.
          else if (activeRow === 3 && hasPromptsRow) expandLayer('prompts')
          break
        case 'Enter':
          e.preventDefault()
          runRow(activeRow)
          break
        case 'Escape':
          e.preventDefault()
          onOpenChange(false)
          break
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, layer, activeRow, rowCount, selectedSkillIndex, filteredSkills, selectedPromptIndex, filteredPrompts, hasPromptsRow, onPickSkill, onPickPrompt, onOpenChange, onRequestComposerFocus, runRow, expandLayer, changeMode, collapseLayer])

  // Click outside closes; the anchor button's own pointer-down is excluded
  // (it toggles through its onClick). The second layer is a SIBLING portal
  // node — pointer-downs inside it are part of the menu (复查 P1-1: without
  // this check a mousedown on a layer row closed the menu under the pointer
  // and the following click was lost).
  React.useEffect(() => {
    if (!open) return
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (menuRef.current?.contains(target)) return
      if (layerRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onOpenChange(false)
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [open, onOpenChange, anchorRef])

  // Viewport-anchored float: a viewport change invalidates the anchor.
  useCloseOnViewportResize(open, () => onOpenChange(false))

  if (!open || !menuPosition) return null

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-testid="composer-plus-menu"
        className={cn('fixed z-dropdown', MENU_CONTAINER, 'p-1')}
        style={{ left: menuPosition.left, bottom: menuPosition.bottom }}
      >
        <button
          type="button"
          data-testid="composer-plus-upload"
          data-selected={activeRow === 0}
          onClick={() => runRow(0)}
          onMouseEnter={() => setActiveRow(0)}
          className={cn(MENU_ROW, activeRow === 0 && 'bg-foreground/5')}
        >
          <Paperclip className={ROW_ICON} aria-hidden="true" />
          <span className="min-w-0 truncate">{t('chat.plusMenu.upload')}</span>
        </button>
        <button
          type="button"
          data-testid="composer-plus-mention-file"
          data-selected={activeRow === 1}
          onClick={() => runRow(1)}
          onMouseEnter={() => setActiveRow(1)}
          className={cn(MENU_ROW, activeRow === 1 && 'bg-foreground/5')}
        >
          <FileText className={ROW_ICON} aria-hidden="true" />
          <span className="min-w-0 truncate">{t('chat.plusMenu.mentionFile')}</span>
        </button>
        <button
          type="button"
          data-testid="composer-plus-skills"
          data-selected={activeRow === 2}
          aria-expanded={hasSkillsLayer}
          onClick={() => (hasSkillsLayer && expandedRef.current ? collapseLayer() : runRow(2))}
          onMouseEnter={() => {
            setActiveRow(2)
            // Hover PREVIEWS the layer — no focus steal, no search reset.
            if (!expandedRef.current) setLayer('skills')
          }}
          onMouseLeave={() => {
            // A hover preview collapses; an explicitly expanded layer stays
            // until ← / Esc / a pick.
            if (!expandedRef.current) collapseLayer()
          }}
          className={cn(MENU_ROW, (activeRow === 2 || hasSkillsLayer) && 'bg-foreground/5')}
        >
          <Zap className={ROW_ICON} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t('chat.plusMenu.skills')}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
        {/* POO-305 D4 (CMD-12): the fourth row — only when the host passes
            `promptTemplates` (修正单 2 N5 discipline: the keyboard row count
            follows the RENDERED rows). Built-ins never appear in this layer. */}
        {hasPromptsRow && (
          <button
            type="button"
            data-testid="composer-plus-prompts"
            data-selected={activeRow === 3}
            aria-expanded={hasPromptsLayer}
            onClick={() => (hasPromptsLayer && expandedRef.current ? collapseLayer() : runRow(3))}
            onMouseEnter={() => {
              setActiveRow(3)
              // Hover PREVIEWS the layer — no focus steal, no search reset.
              if (!expandedRef.current) setLayer('prompts')
            }}
            onMouseLeave={() => {
              // A hover preview collapses; an explicitly expanded layer stays
              // until ← / Esc / a pick.
              if (!expandedRef.current) collapseLayer()
            }}
            className={cn(MENU_ROW, (activeRow === 3 || hasPromptsLayer) && 'bg-foreground/5')}
          >
            <NotebookPen className={ROW_ICON} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t('chat.plusMenu.prompts')}</span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        )}
      </div>

      {layer !== 'none' && layerPosition && (
        <div
          ref={layerRef}
          data-testid="composer-plus-layer"
          className={cn('fixed z-dropdown flex flex-col', MENU_CONTAINER)}
          style={{
            left: layerPosition.left,
            top: layerPosition.top,
            width: layerWidth,
            maxHeight: LAYER_MAX_HEIGHT,
          }}
        >
          {/* POO-397 U2: the layer content IS the shared tabbed panel. The
              layer id doubles as the initial tab (技能› → skills, 常用提示词›
              → prompts); the keyboard walks the SAME memos the lists render
              (one matcher, one order — 306 复查 P1). P2-1: the prompts
              degradation faces ride along (规则 06). */}
          <PickerBigPanel
            mode={layer === 'prompts' ? 'prompts' : 'skills'}
            onModeChange={changeMode}
            hasPromptsRow={hasPromptsRow}
            skills={skills}
            prompts={promptTemplates ?? []}
            selectedSkill={selectedSkillIndex}
            selectedPrompt={selectedPromptIndex}
            onHoverSkill={setSelectedSkillIndex}
            onHoverPrompt={setSelectedPromptIndex}
            onPickSkill={(skill) => {
              onOpenChange(false)
              onPickSkill(skill)
            }}
            onPickPrompt={onPickPrompt
              ? (template) => {
                onOpenChange(false)
                // The id rides the panel's round trip; fall back to the name
                // (unique per project, CMD-08) if a host ever omits it.
                onPickPrompt?.({ ...template, id: template.id ?? template.name })
              }
              : undefined}
            onOpenProjectSkills={onOpenProjectSkills}
            onCreatePrompt={onCreatePrompt
              ? () => {
                onOpenChange(false)
                onCreatePrompt?.()
              }
              : undefined}
            skillsLoadFailed={skillsLoadFailed}
            onSkillsRetry={onSkillsRetry}
            promptsLoadFailed={promptsLoadFailed}
            promptsLoading={promptsLoading}
            onPromptsRetry={onPromptsRetry}
            searchValue={search}
            onSearchValueChange={setSearch}
            searchInputRef={searchInputRef}
            // 复查 F1: single height source — the layer box and the panel
            // inside it share LAYER_MAX_HEIGHT.
            maxHeight={LAYER_MAX_HEIGHT}
          />
        </div>
      )}
    </ViewportPortal>
  )
}

/** POO-305 D4 (CMD-12) — the 「常用提示词」 picker list, shared by the
 * desktop second layer and the compact drawer. One row = name + description
 * (name first, D5 list-row discipline; long description clamps at two lines,
 * the SkillPickerList long-text contract). Search goes through the SAME
 * pinyin matcher (CMD-11). The tail row 「新建常用提示词…」 always renders;
 * a project with no prompts shows the empty state above that same row. */
export function PromptPickerList({
  templates,
  searchValue,
  onSearchValueChange,
  searchInputRef,
  selectedIndex,
  onHoverIndex,
  showSearchBox = false,
  showTailRows = true,
  loadFailed = false,
  loading = false,
  onRetry,
  onPickPrompt,
  onCreatePrompt,
  className,
}: {
  templates: ComposerPlusPromptTemplate[]
  searchValue?: string
  onSearchValueChange?: (value: string) => void
  searchInputRef?: React.RefObject<HTMLInputElement>
  /** Keyboard selection owned by the parent (the desktop layer's ↑↓). */
  selectedIndex?: number
  onHoverIndex?: (index: number) => void
  showSearchBox?: boolean
  showTailRows?: boolean
  /** P2-1: the latest directory load failed — 暂不可用 + 重试 (any previous
   * list stays visible), never the plain empty state. */
  loadFailed?: boolean
  /** P2-1: a load is in flight and nothing is cached yet — the loading face. */
  loading?: boolean
  onRetry?: () => void
  onPickPrompt?: (template: ComposerPlusPromptTemplate) => void
  onCreatePrompt?: () => void
  className?: string
}) {

  const { t } = useTranslation()

  // ONE matcher for both surfaces (CMD-11): tier-sorted, stable within tier.
  const filtered = React.useMemo(
    () => filterBySearchQuery(templates, searchValue ?? '', prompt => ({ name: prompt.name, description: prompt.description ?? '' })),
    [templates, searchValue],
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
            placeholder={t('chat.plusMenu.searchPrompts')}
            data-testid="prompt-picker-search"
            className="w-full bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/50"
          />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1" data-testid="prompt-picker-list">
        {loadFailed && (
          <div
            data-testid="prompt-picker-load-failed"
            className="flex items-center justify-between gap-2 px-3 py-2 text-[14px] text-muted-foreground"
          >
            <span className="min-w-0 flex-1">{t('projectPrompts.unavailable')}</span>
            {onRetry && (
              <button
                type="button"
                data-testid="prompt-picker-retry"
                onClick={onRetry}
                className="shrink-0 rounded-[6px] px-2 py-1 text-[14px] font-medium text-foreground hover:bg-foreground/5"
              >
                {t('projectPrompts.retry')}
              </button>
            )}
          </div>
        )}

        {/* P2-1: 加载中 only when nothing is cached yet — a previous list keeps
            rendering above the failure/loading faces. */}
        {!loadFailed && loading && templates.length === 0 && (
          <div
            data-testid="prompt-picker-loading"
            className="px-3 py-3 text-[14px] leading-[1.5] text-muted-foreground"
          >
            {t('common.loading')}
          </div>
        )}

        {!loadFailed && !loading && templates.length === 0 && (
          <div
            data-testid="prompt-picker-empty"
            className="px-3 py-3 text-[14px] leading-[1.5] text-muted-foreground"
          >
            {t('projectPrompts.empty')}
          </div>
        )}

        {templates.length > 0 && filtered.length === 0 && (
          <div className="px-3 py-2 text-[14px] text-muted-foreground/60">{t('chat.noResults')}</div>
        )}

        {filtered.map((template, index) => {
          const isSelected = selectedIndex === index
          const fullTitle = template.description ? `${template.name} — ${template.description}` : template.name
          return (
            <button
              key={template.id}
              type="button"
              data-testid="prompt-picker-row"
              data-name={template.name}
              data-selected={isSelected}
              title={fullTitle}
              onClick={() => onPickPrompt?.(template)}
              onMouseEnter={() => onHoverIndex?.(index)}
              className={cn(
                'flex w-full cursor-pointer select-none items-start gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none',
                isSelected && 'bg-foreground/5',
              )}
            >
              <span className="mt-0.5 shrink-0">
                <NotebookPen className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block min-w-0 truncate font-medium">{template.name}</span>
                {template.description && (
                  // Long-description contract: at most two lines, then clamp.
                  // POO-397 规则 08: NO display utility beside `line-clamp-2` —
                  // the built CSS orders `.block` AFTER `.line-clamp-2`, so
                  // `block` overrode `-webkit-box` and the clamp never fired.
                  <span className="mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50">
                    {template.description}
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
            data-testid="prompt-picker-create"
            onClick={onCreatePrompt}
            disabled={!onCreatePrompt}
            title={t('chat.plusMenu.createPrompt')}
            className={cn(
              'flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-left text-[14px] outline-none hover:bg-foreground/5',
              !onCreatePrompt && 'cursor-not-allowed opacity-50 hover:bg-transparent',
            )}
          >
            <Plus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 truncate">{t('chat.plusMenu.createPrompt')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

// ============================================================================
// Compact bottom drawer
// ============================================================================

export interface ComposerPlusDrawerProps extends ComposerPlusEntriesProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 修正单 2 N2: vaul/Radix hands focus back only AFTER the close animation
   * settles (FocusScope unmount) — and to the trigger, not the composer. The
   * drawer forwards that exact beat to the host through onCloseAutoFocus so
   * the composer re-takes focus (same pattern as ActiveOptionBadges'
   * PopoverContent onCloseAutoFocus). */
  onRequestComposerFocus?: () => void
}

/** Compact (narrow-screen) form: the same entries in a bottom drawer; the
 * skills list expands INSIDE the drawer (D8). */
export function ComposerPlusDrawer({
  open,
  onOpenChange,
  onRequestComposerFocus,
  onUpload,
  onMentionFile,
  skills,
  skillsLoadFailed,
  onSkillsRetry,
  onOpenProjectSkills,
  onPickSkill,
  promptTemplates,
  onPickPrompt,
  onCreatePrompt,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
}: ComposerPlusDrawerProps) {
  const { t } = useTranslation()
  const [view, setView] = React.useState<'menu' | 'skills' | 'prompts'>('menu')
  const hasPromptsRow = promptTemplates !== undefined
  // 复查 P2: the drawer's search box is a CONTROLLED input — without the
  // value/onChange pair it cannot receive typing (same wiring as the desktop
  // second layer). Reset with the view on close.
  const [search, setSearch] = React.useState('')

  React.useEffect(() => {
    if (!open) {
      setView('menu')
      setSearch('')
    }
  }, [open])

  const rowClass = 'flex w-full items-center gap-3 px-3 py-3 rounded-[10px] text-left text-base hover:bg-foreground/5 transition-colors'

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        // 修正单 2 N2: the refocus beat IS the close animation's end — Radix
        // fires this when the content unmounts after the animation, so one
        // hook covers every close path (Esc/swipe via onOpenChange AND the
        // drawer's own rows' direct setPlusDrawerOpen(false)). The previous
        // immediate + 350ms timer raced vaul's 0.5s close animation and
        // lost; keeping the immediate focus would also pull focus back on
        // the same tick the drawer is still open.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onRequestComposerFocus?.()
        }}
      >
        {view === 'menu' ? (
          <>
            <DrawerHeader>
              <DrawerTitle>{t('chat.plusButton')}</DrawerTitle>
            </DrawerHeader>
            <div className="px-2 pb-6 flex flex-col gap-0.5">
              <button
                type="button"
                data-testid="composer-plus-drawer-upload"
                onClick={() => {
                  onOpenChange(false)
                  onUpload()
                }}
                className={rowClass}
              >
                <Paperclip className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden="true" />
                <span className="truncate">{t('chat.plusMenu.upload')}</span>
              </button>
              <button
                type="button"
                data-testid="composer-plus-drawer-mention-file"
                onClick={() => {
                  onOpenChange(false)
                  onMentionFile()
                }}
                className={rowClass}
              >
                <FileText className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden="true" />
                <span className="truncate">{t('chat.plusMenu.mentionFile')}</span>
              </button>
              <button
                type="button"
                data-testid="composer-plus-drawer-skills"
                onClick={() => setView('skills')}
                className={rowClass}
              >
                <Zap className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{t('chat.plusMenu.skills')}</span>
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
              </button>
              {/* POO-305 D4 (CMD-12): the drawer's fourth row — only when the
                  host passes `promptTemplates`, same gate as the desktop menu. */}
              {hasPromptsRow && (
                <button
                  type="button"
                  data-testid="composer-plus-drawer-prompts"
                  onClick={() => setView('prompts')}
                  className={rowClass}
                >
                  <NotebookPen className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('chat.plusMenu.prompts')}</span>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>
          </>
        ) : view === 'skills' ? (
          <>
            <DrawerHeader>
              <DrawerTitle className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="composer-plus-drawer-back"
                  aria-label={t('common.back')}
                  onClick={() => setView('menu')}
                  className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-foreground/5"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <span>{t('chat.plusMenu.skills')}</span>
              </DrawerTitle>
            </DrawerHeader>
            <div className="px-2 pb-6 max-h-[55vh] flex">
              <SkillPickerList
                skills={skills}
                searchQuery={search}
                showSearchBox
                searchValue={search}
                onSearchValueChange={setSearch}
                loadFailed={skillsLoadFailed}
                onRetry={onSkillsRetry}
                onOpenProjectSkills={onOpenProjectSkills}
                onPick={(skill) => {
                  onOpenChange(false)
                  onPickSkill(skill)
                }}
                className="min-h-0 flex-1"
              />
            </div>
          </>
        ) : (
          <>
            <DrawerHeader>
              <DrawerTitle className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="composer-plus-drawer-back"
                  aria-label={t('common.back')}
                  onClick={() => setView('menu')}
                  className="inline-flex size-7 items-center justify-center rounded-[6px] hover:bg-foreground/5"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <span>{t('chat.plusMenu.prompts')}</span>
              </DrawerTitle>
            </DrawerHeader>
            <div className="px-2 pb-6 max-h-[55vh] flex">
              {/* POO-305 D4 (CMD-12): the same picker list as the desktop
                  layer — search (CMD-11), prompt rows, and the always-present
                  「新建常用提示词…」 tail row over the empty state. P2-1: the
                  degradation faces ride the same props as the desktop layer. */}
              <PromptPickerList
                templates={promptTemplates ?? []}
                showSearchBox
                searchValue={search}
                onSearchValueChange={setSearch}
                loadFailed={promptsLoadFailed}
                loading={promptsLoading}
                onRetry={onPromptsRetry}
                onPickPrompt={(template) => {
                  onOpenChange(false)
                  onPickPrompt?.(template)
                }}
                onCreatePrompt={() => {
                  onOpenChange(false)
                  onCreatePrompt?.()
                }}
                className="min-h-0 flex-1"
              />
            </div>
          </>
        )}
      </DrawerContent>
    </Drawer>
  )
}
