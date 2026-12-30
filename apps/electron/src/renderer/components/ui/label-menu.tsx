import * as React from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, Plus } from 'lucide-react'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { cn } from '@/lib/utils'
import { LabelIcon } from './label-icon'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatLeft,
  clampFloatBottom,
} from '@/components/ui/viewport-portal'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import type { LabelConfig } from '@polo-ai/shared/labels'
import { createLabelMenuItems, filterItems, segmentScore, type LabelMenuItem } from './label-menu-utils'
import { getStatusLabel, getStatusIconStyle, type SessionStatus } from '@/config/session-status-config'
import {
  FlatFooter,
  FlatPanel,
  FLAT_FOOTER_RESERVE,
  flatBottomAbove,
  flatLeftAligned,
  flatListMaxHeight,
  type FlatRow,
  type FlatSection,
} from './flat-panel'
import { clampComposerPanelWidth } from './composer-panel-geometry'

export { createLabelMenuItems, filterItems, type LabelMenuItem } from './label-menu-utils'

// ============================================================================
// Types
// ============================================================================

export interface InlineLabelMenuProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  items: LabelMenuItem[]
  onSelect: (labelId: string) => void
  /** Called when user picks "Add New Label" (receives the current filter text as prefill) */
  onAddLabel?: (prefill: string) => void
  filter?: string
  position: { x: number; y: number }
  className?: string
  // ── State selection (optional — when provided, shows a "States" section) ──
  /** Available workflow states to show in the menu */
  states?: SessionStatus[]
  /** Currently active state ID (shows checkmark) */
  activeStateId?: string
  /** Callback when a state is selected */
  onSelectState?: (stateId: string) => void
  /**
   * POO-618 规则 12 — the composer card (FreeFormInput's containerRef): the
   * panel pins to its top edge and matches its width; without a card rect
   * the caret anchor (`position`) stays the fallback.
   */
  composerRef?: React.RefObject<HTMLElement | null>
  /** POO-397 规则 01 — the composer container's live width. */
  composerWidth?: number
  /**
   * POO-620 PSH-01 — DOM id for this menu's FlatPanel listbox; the composer
   * input points at it through aria-controls and at the highlighted row
   * through aria-activedescendant. Omit on non-composer surfaces.
   */
  listId?: string
  /**
   * POO-620 PSH-01 — reports the highlighted row's DOM id while the menu is
   * open with selectable rows (`` `${listId}-opt-${selectedIndex}` ``). While
   * OPEN the list id is always reported (POO-620 审查 P3-3: the zero-row faces
   * keep the editor's aria-controls alive) — only optionId may be null there;
   * null (whole report) means closed. The host feeds the list to aria-controls
   * and the row to aria-activedescendant so screen readers follow.
   */
  onActiveOptionChange?: (active: { listId: string; optionId: string | null } | null) => void
}

// ============================================================================
// Shared Styles
// ============================================================================

/** Outer height budget of the scroll list — the caret-anchor fallback's
 *  vertical clamp needs the number as a constant. */
const LABEL_MENU_MAX_HEIGHT = 240

// ============================================================================
// Filter utilities
// ============================================================================

/**
 * Filter states by a simple text match on the state label.
 * Uses the same segmentScore logic for consistency with label filtering.
 */
export function filterSessionStatuses(states: SessionStatus[], filter: string, t?: TFunction): SessionStatus[] {
  if (!filter) return states

  const segments = filter.toLowerCase().split('/').map(s => s.trim()).filter(Boolean)
  if (segments.length === 0) return states

  // States are flat (no hierarchy), so just match the first segment against the label
  const segment = segments[0]
  const scored: { state: SessionStatus; score: number }[] = []

  for (const state of states) {
    const score = Math.max(segmentScore(getStatusLabel(state, t), segment), segmentScore(state.label, segment))
    if (score > 0) {
      scored.push({ state, score })
    }
  }

  scored.sort((a, b) => b.score - a.score || getStatusLabel(a.state, t).localeCompare(getStatusLabel(b.state, t)))
  return scored.map(s => s.state)
}

// ============================================================================
// InlineLabelMenu Component
// ============================================================================

/**
 * Inline autocomplete menu for labels and states, triggered by # in the input.
 * When states are provided, shows a "States" section above the labels section.
 * Appears above the cursor position and allows keyboard navigation across both sections.
 */
export function InlineLabelMenu({
  open,
  onOpenChange,
  items,
  onSelect,
  onAddLabel,
  filter = '',
  position,
  className,
  states = [],
  activeStateId,
  onSelectState,
  composerRef,
  composerWidth,
  listId,
  onActiveOptionChange,
}: InlineLabelMenuProps) {
  const menuRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  // POO-449 U2: the caret float portals to body (ViewportPortal) — the
  // surface owner closes it through the host's own open contract.
  useRegisterBodyLayer(open, () => onOpenChange(false), 'LabelMenu')
  const filteredItems = filterItems(items, filter)
  const filteredStates_ = filterSessionStatuses(states, filter, t)

  // Build a unified flat index for keyboard navigation:
  // [0..filteredStates_.length-1] = states, [filteredStates_.length..] = labels
  const totalItemCount = filteredStates_.length + filteredItems.length

  // When no items exist at all but onAddLabel is provided, show the "Add New Label" row
  const showAddLabel = totalItemCount === 0 && !!onAddLabel

  // POO-620 PSH-01 — keep the composer's aria-activedescendant on the row the
  // keyboard highlight sits on. While open the LIST id is always reported
  // (POO-620 审查 P3-3: the zero-row faces still own aria-controls) — only
  // optionId drops when nothing is selectable. Closed → null. Only fires when
  // the host wired `listId`.
  React.useEffect(() => {
    if (!open || !listId) {
      onActiveOptionChange?.(null)
      return
    }
    const hasSelectableRow = totalItemCount > 0 || showAddLabel
    onActiveOptionChange?.({ listId, optionId: hasSelectableRow ? `${listId}-opt-${selectedIndex}` : null })
  }, [open, listId, selectedIndex, totalItemCount, showAddLabel, onActiveOptionChange])

  // Reset selection when filter changes
  React.useEffect(() => {
    setSelectedIndex(0)
  }, [filter])

  // Scroll selected item into view
  React.useEffect(() => {
    if (!listRef.current) return
    const selectedEl = listRef.current.querySelector('[data-selected="true"]')
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  // Keyboard navigation (unified across states and labels)
  React.useEffect(() => {
    if (!open) return
    if (totalItemCount === 0 && !showAddLabel) return

    const handleKeyDown = (e: KeyboardEvent) => {
      // R-AT: IME composition keys belong to the input method (see mention-menu).
      if (e.isComposing) return
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          if (!showAddLabel) {
            setSelectedIndex(prev => (prev < totalItemCount - 1 ? prev + 1 : 0))
          }
          break
        case 'ArrowUp':
          e.preventDefault()
          if (!showAddLabel) {
            setSelectedIndex(prev => (prev > 0 ? prev - 1 : totalItemCount - 1))
          }
          break
        case 'Enter':
        case 'Tab':
          // POO-618 Q5 (useFlatPanelKeyboard L4 同款): modifier combos belong
          // to app/system shortcuts (⌘Enter sends) — never a row pick.
          if (e.metaKey || e.ctrlKey || e.altKey) return
          // POO-619 COR-03: Shift+Enter inserts a newline in the draft (and
          // Shift+Tab is focus traversal) — never a row pick.
          if (e.shiftKey) return
          e.preventDefault()
          if (showAddLabel) {
            onAddLabel?.(filter)
            onOpenChange(false)
          } else if (selectedIndex < filteredStates_.length) {
            // Selected item is a state
            onSelectState?.(filteredStates_[selectedIndex].id)
            onOpenChange(false)
          } else {
            // Selected item is a label
            const labelIndex = selectedIndex - filteredStates_.length
            if (filteredItems[labelIndex]) {
              onSelect(filteredItems[labelIndex].id)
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
  }, [open, filteredStates_, filteredItems, totalItemCount, selectedIndex, onSelect, onSelectState, onAddLabel, onOpenChange, showAddLabel, filter])

  // Close on click outside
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

  // R-AT: registered unconditionally (rules of hooks); self-gates on `open`.
  useCloseOnViewportResize(open, () => onOpenChange(false))

  // POO-618 规则 12 — card-following geometry, the same set as the slash/$
  // panels; without a card rect the caret anchor stays the fallback.
  const [panelPos, setPanelPos] = React.useState<{ left: number; bottom: number; width: number; listMax: number } | null>(null)
  React.useLayoutEffect(() => {
    if (!open) {
      setPanelPos(null)
      return
    }
    const reserve = filter === '' ? FLAT_FOOTER_RESERVE : 0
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
      bottom: clampFloatBottom(position.y, LABEL_MENU_MAX_HEIGHT),
      width,
      listMax: flatListMaxHeight(position.y, reserve),
    })
  }, [open, filter, composerRef, composerWidth, position.x, position.y])

  // Hide if not open, or if no items and no "Add New Label" fallback
  if (!open || (totalItemCount === 0 && !showAddLabel) || !panelPos) return null

  // POO-618 规则 11 — the panel body is the shared flat panel. PURE form
  // migration: the keyboard contract above and every selection callback keep
  // their previous behavior; only the rendering layer changed.
  const flatSections: FlatSection[] = []
  if (showAddLabel) {
    flatSections.push({
      id: 'labels',
      title: '',
      rows: [{
        kind: 'tail',
        id: 'add-new-label',
        testid: 'label-menu-add-new',
        icon: <Plus className="h-4 w-4" aria-hidden="true" />,
        name: t('sidebarMenu.addNewLabel'),
        run: () => {
          onAddLabel?.(filter)
          onOpenChange(false)
        },
      }],
    })
  } else {
    if (filteredStates_.length > 0) {
      flatSections.push({
        id: 'states',
        title: t('sidebar.statuses'),
        rows: filteredStates_.map((state): FlatRow => {
          const isActive = state.id === activeStateId
          return {
            kind: 'item',
            id: `state:${state.id}`,
            icon: (
              <span
                className="flex h-4 w-4 items-center [&>svg]:h-full [&>svg]:w-full [&>img]:h-full [&>img]:w-full [&>span]:text-sm"
                style={getStatusIconStyle(state)}
              >
                {state.icon}
              </span>
            ),
            name: getStatusLabel(state, t),
            trailing: isActive
              ? <Check className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              : undefined,
            run: () => {
              onSelectState?.(state.id)
              onOpenChange(false)
            },
          }
        }),
      })
    }
    if (filteredItems.length > 0) {
      flatSections.push({
        id: 'labels',
        title: t('sidebar.labels'),
        rows: filteredItems.map((item): FlatRow => ({
          kind: 'item',
          id: `label:${item.id}`,
          icon: <LabelIcon label={item.config} size="lg" />,
          name: item.label,
          description: item.parentPath || undefined,
          run: () => {
            onSelect(item.id)
            onOpenChange(false)
          },
        })),
      })
    }
  }

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-inline-menu
        data-testid="inline-label-menu"
        className={cn('fixed z-dropdown', className)}
        style={{
          left: panelPos.left,
          bottom: panelPos.bottom,
          width: panelPos.width,
        }}
      >
        <FlatPanel
          listRef={listRef}
          sections={flatSections}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
          footer={filter === '' ? <FlatFooter /> : undefined}
          listMaxHeight={panelPos.listMax}
          listId={listId}
        />
      </div>
    </ViewportPortal>
  )
}

// ============================================================================
// Hook: useInlineLabelMenu
// ============================================================================

/** Interface for elements compatible with this hook */
export interface LabelMenuInputElement {
  getBoundingClientRect: () => DOMRect
  getCaretRect?: () => DOMRect | null
  value: string
  selectionStart: number
}

export interface UseInlineLabelMenuOptions {
  /** Ref to the input element */
  inputRef: React.RefObject<LabelMenuInputElement | null>
  /** Available labels (tree structure) */
  labels: LabelConfig[]
  /** Already-applied labels on the session (to exclude from menu) */
  sessionLabels?: string[]
  /** Callback when a label is selected */
  onSelect: (labelId: string) => void
  // ── State selection (optional — enables states in the # menu) ──
  /** Available workflow states */
  sessionStatuses?: SessionStatus[]
  /** Currently active state ID */
  activeStateId?: string
}

export interface UseInlineLabelMenuReturn {
  isOpen: boolean
  filter: string
  position: { x: number; y: number }
  items: LabelMenuItem[]
  /** Workflow states passed through for the menu component */
  states: SessionStatus[]
  /** Currently active state ID */
  activeStateId?: string
  handleInputChange: (value: string, cursorPosition: number) => void
  close: () => void
  /** Returns the cleaned input text after removing the #trigger text */
  handleSelect: (labelId: string) => string
}

/**
 * Hook that manages inline label/state menu state.
 * Detects # trigger in input text and shows a filterable menu of available labels and states.
 * Already-applied labels are excluded from the menu to prevent duplicates.
 */
export function useInlineLabelMenu({
  inputRef,
  labels,
  sessionLabels = [],
  onSelect,
  sessionStatuses = [],
  activeStateId,
}: UseInlineLabelMenuOptions): UseInlineLabelMenuReturn {
  const [isOpen, setIsOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [position, setPosition] = React.useState({ x: 0, y: 0 })
  const [hashStart, setHashStart] = React.useState(-1)
  // Store current input state for handleSelect
  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })

  // Build flat menu items from label tree, excluding already-applied labels
  const items = React.useMemo(
    () => createLabelMenuItems(labels, sessionLabels),
    [labels, sessionLabels],
  )

  const handleInputChange = React.useCallback((value: string, cursorPosition: number) => {
    // Store current state for handleSelect
    currentInputRef.current = { value, cursorPosition }

    const textBeforeCursor = value.slice(0, cursorPosition)
    // Match # at start of input or after whitespace, followed by optional filter text
    const hashMatch = textBeforeCursor.match(/(?:^|\s)#([\p{L}\p{M}\p{N}_\-\/]*)$/u)

    if (hashMatch) {
      const filterText = hashMatch[1] || ''

      const matchStart = textBeforeCursor.lastIndexOf('#')
      setHashStart(matchStart)
      setFilter(filterText)

      if (inputRef.current) {
        // POO-619 COR-01 — ONE caret-anchor cadence with every composer float:
        // the shared resolver (real caret measurement first, container
        // fallback with the ACTUAL computed line-height, empty-rect defense,
        // container clamp). Replaces the old hand-copied fallback that
        // hardcoded a 20px line-height and had no zero-rect guard.
        const anchor = resolveComposerFloatAnchor(inputRef.current, textBeforeCursor)
        if (anchor) {
          setPosition(anchor)
        }
      }

      setIsOpen(true)
    } else {
      setIsOpen(false)
      setFilter('')
      setHashStart(-1)
    }
  }, [inputRef, items])

  // Handle label selection: remove #trigger text from input, call onSelect
  const handleSelect = React.useCallback((labelId: string): string => {
    let result = ''
    if (hashStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      const before = currentValue.slice(0, hashStart)
      const after = currentValue.slice(cursorPosition)
      result = (before + after).trim()
    }

    onSelect(labelId)
    setIsOpen(false)

    return result
  }, [onSelect, hashStart])

  const close = React.useCallback(() => {
    setIsOpen(false)
    setFilter('')
    setHashStart(-1)
  }, [])

  return {
    isOpen,
    filter,
    position,
    items,
    states: sessionStatuses,
    activeStateId,
    handleInputChange,
    close,
    handleSelect,
  }
}
