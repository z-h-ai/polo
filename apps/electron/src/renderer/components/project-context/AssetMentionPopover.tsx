import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Database, FileText, Zap } from 'lucide-react'
import type { PcAssetListResponse, PcSearchResponseCompat } from '@polo-ai/shared/protocol'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
// P2-8: ONE `@` trigger rule everywhere — the constant lives with the generic
// mention menu and both surfaces match the exact same regex (no drifted copy).
import { INLINE_MENTION_TRIGGER, isValidMentionTrigger, type MentionInputElement } from '@/components/ui/mention-menu'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import { ViewportPortal, useCloseOnViewportResize, clampFloatLeft, clampFloatBottom } from '@/components/ui/viewport-portal'
import { cn } from '@/lib/utils'
import {
  FlatFooter,
  FlatPanel,
  FLAT_FOOTER_RESERVE,
  flatBottomAbove,
  flatLeftAligned,
  flatListMaxHeight,
  type FlatRow,
  type FlatSection,
} from '@/components/ui/flat-panel'
import { clampComposerPanelWidth } from '@/components/ui/composer-panel-geometry'

/**
 * POO-196: the @ project-asset mention popover (adjudication D8). Typing `@`
 * in a project session's composer floats the project file list above the
 * caret; ↑/↓ move, Enter/Tab pick, Esc closes (Apple HIG keyboard contract).
 * A pick strips the `@query` token from the text and queues a structured
 * reference chip — the reference rides the send as
 * `SendMessageOptions.projectAssetRefs`, never as message prose.
 *
 * Consensus S-11: the popover is the ONE `@` surface in project sessions — it
 * takes the project file group plus the existing skill/source groups as extra
 * sections, so the plain single-token skill/source mention that pre-dates
 * POO-196 stays reachable (D2).
 *
 * POO-618 定案 Q1/Q3 — the bare `@` opens the 资料货架: with an empty query
 * the hook pulls the project's default list (`listDefault`, view 'active',
 * limit 20) into the same options the search fills; typing swaps to the
 * debounced search as before, clearing back to the bare `@` re-loads the
 * shelf. A failed shelf load silently falls back to the guide face. The
 * three dead-end faces all gain exits (Q3): empty → 「查看全部资料」 jump,
 * error → one-sentence reason + retry, index preparing → say so and point at
 * the library (the signal rides the list response's existing
 * `assets[].current.processing` field; no wire changes).
 */

/** Search debounce shared with the file library (one cadence everywhere). */
export const PC_MENTION_DEBOUNCE_MS = 300

/** POO-618 定案 Q1: the shelf's default-list budget (recent-first order is
 * the wire's active-view order). */
export const PC_MENTION_SHELF_LIMIT = 20

/** Caret-anchor fallback geometry (the flat family's card path replaces it
 * whenever the composer card is measurable). */
const PC_MENTION_POPOVER_MAX_HEIGHT = 280

export interface AssetMentionHit {
  assetId: string
  version: number
  name: string
}

export interface AssetMentionOption extends AssetMentionHit {
  snippet: string | null
}

/** One pickable non-asset row (skill/source) contributed by the composer. */
export interface AssetMentionExtraItemInput {
  id: string
  label: string
  description?: string | null
  /** Fired on pick; the parent closes the popover and runs the legacy select. */
  pick: () => void
}

export interface AssetMentionExtraSection {
  id: string
  /** Localized group header (already resolved — the parent owns the i18n). */
  label: string
  items: AssetMentionExtraItemInput[]
}

export interface AssetMentionExtraItem extends AssetMentionExtraItemInput {
  /** Absolute index in the flattened selectable list (after the asset hits). */
  index: number
}

export interface AssetMentionExtraGroup {
  id: string
  label: string
  items: AssetMentionExtraItem[]
}

/** The four popover faces (consensus X4): guidance / searching / results /
 * no-results / failure are distinct — an empty `@` never claims "no matches". */
export type AssetMentionFace = 'guide' | 'searching' | 'results' | 'empty' | 'error'

interface UseAssetMentionOptions {
  /** Wired only in project sessions — absent/False keeps the whole surface off. */
  enabled: boolean
  inputRef: React.RefObject<MentionInputElement | null>
  /** The debounced search call (pcSearchAssets wrapped by the parent).
   * POO-261 review fix (F11): the r1 compat union — the wire answers the
   * legacy frozen shape on an older admin, the scoped shape otherwise. */
  search: (q: string) => Promise<PcSearchResponseCompat>
  /**
   * POO-618 定案 Q1 — the default-list call (pcListAssets wrapped by the
   * parent: view 'active', limit 20). Absent → the bare `@` keeps the plain
   * guide face (non-project hosts, markup tests).
   */
  listDefault?: () => Promise<PcAssetListResponse>
  /** Fired with the picked hit; the parent queues the reference chip. */
  onPick: (hit: AssetMentionHit) => void
  /**
   * Applies the post-pick input text (the `@query` token stripped). Mirrors
   * useInlineLabelMenu.handleSelect's contract.
   */
  applyInputValue: (value: string, cursorPosition: number) => void
  /**
   * Non-asset groups (skills/sources) rendered under their own headers in the
   * SAME popover, keyboard-navigable together with the asset hits (S-11).
   */
  extraSections?: AssetMentionExtraSection[]
}

export interface UseAssetMentionResult {
  isOpen: boolean
  options: AssetMentionOption[]
  isLoading: boolean
  /** True when the index answered with metadata-only matching (degraded). */
  degraded: boolean
  /**
   * POO-618 定案 Q3 — true when the SHELF answer carried files whose current
   * version is still parsing (`assets[].current.processing === 'processing'`,
   * the existing wire field — no invented signal). Drives the 索引准备中
   * exit face on top of the results.
   */
  indexPreparing: boolean
  selectedIndex: number
  position: { x: number; y: number }
  /** The live `@query` text (empty right after the bare `@`). */
  query: string
  /** Which face the popover should render. */
  face: AssetMentionFace
  /** Skill/source groups with their flattened (absolute) indices. */
  extraGroups: AssetMentionExtraGroup[]
  /** asset hits + extra items — the whole keyboard-reachable set. */
  selectableCount: number
  /** Feed every composer input change; detects/updates/closes the trigger.
   *  Returns true while the `@` trigger is active (popover owns the caret). */
  handleInputChanged: (value: string, cursorPosition: number) => boolean
  /** Route keydowns here FIRST; true = consumed (popover owns this key). */
  handleKeyDown: (event: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => boolean
  /** POO-618 Q3 — replays the LAST non-empty search (the error face's exit). */
  retry: () => void
  /** Pick the highlighted option (Enter/click). */
  chooseActive: () => void
  /** Pick a specific option (pointer). */
  choose: (hit: AssetMentionHit) => void
  close: () => void
}

export function useAssetMention({
  enabled,
  inputRef,
  search,
  listDefault,
  onPick,
  applyInputValue,
  extraSections,
}: UseAssetMentionOptions): UseAssetMentionResult {
  const [isOpen, setIsOpen] = React.useState(false)
  const [options, setOptions] = React.useState<AssetMentionOption[]>([])
  const [isLoading, setIsLoading] = React.useState(false)
  const [degraded, setDegraded] = React.useState(false)
  const [searchFailed, setSearchFailed] = React.useState(false)
  const [indexPreparing, setIndexPreparing] = React.useState(false)
  // P2-7: whether the LAST shelf load SUCCEEDED (vs no listDefault wired, or
  // the load failed). A bare `@` over a confirmed-empty shelf is the empty
  // face (with the 查看全部资料 exit); without a shelf it stays the guide face.
  const [shelfLoaded, setShelfLoaded] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const [position, setPosition] = React.useState({ x: 0, y: 0 })

  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })
  const triggerStartRef = React.useRef(-1)
  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestSeqRef = React.useRef(0)
  // P1-3: the LIVE `@query` (not the debounced search's snapshot). The shelf
  // request fires immediately on the bare `@` while typing only schedules a
  // debounced search — so a shelf response that lands mid-typing must check
  // the live query, not just the request sequence, or the stale shelf rows
  // render as if they matched the query the user is typing.
  const latestQueryRef = React.useRef('')

  const close = React.useCallback(() => {
    setIsOpen(false)
    setOptions([])
    setDegraded(false)
    setSearchFailed(false)
    setIndexPreparing(false)
    setShelfLoaded(false)
    setQuery('')
    setSelectedIndex(0)
    triggerStartRef.current = -1
    latestQueryRef.current = ''
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  React.useEffect(() => {
    if (!enabled) close()
  }, [enabled, close])

  React.useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
  }, [])

  const runSearch = React.useCallback((query: string) => {
    const seq = ++requestSeqRef.current
    setIsLoading(true)
    setSearchFailed(false)
    search(query)
      .then((response) => {
        if (seq !== requestSeqRef.current) return
        setDegraded(response.degraded)
        // The scoped wire shape also carries fact ENTRIES (kind:'entry') —
        // the @ menu mentions FILES, so those hits fold out here.
        setOptions(response.hits.flatMap((hit) => (
          'assetId' in hit
            ? [{
              assetId: hit.assetId,
              version: hit.version,
              name: hit.name,
              snippet: hit.snippet,
            }]
            : []
        )))
        // P3-9: the preparing signal belongs to the SHELF answer — a search
        // path must clear it or the stale preparing row lingers under the
        // query's results.
        setIndexPreparing(false)
        setSelectedIndex(0)
      })
      .catch(() => {
        if (seq !== requestSeqRef.current) return
        // A mention search failure is never a blocker: the popover shows its
        // failure face and the user can still send plain text.
        setOptions([])
        setDegraded(false)
        setSearchFailed(true)
        setIndexPreparing(false)
        setSelectedIndex(0)
      })
      .finally(() => {
        if (seq === requestSeqRef.current) setIsLoading(false)
      })
  }, [search])

  // POO-618 定案 Q1 — the 资料货架 load. Folds the list response into the
  // SAME options the search fills (recent-first wire order, shelf budget);
  // an in-flight parsing file flips the preparing exit on. Failure is SILENT
  // (定案: 不打扰，用户仍可打字) — back to the guide face, no error surface.
  //
  // P1-3: the shelf fires IMMEDIATELY on the bare `@`, while typing only
  // schedules a debounced search — the request seq alone cannot see "the user
  // already moved on". Every settle therefore ALSO requires the live query to
  // still be empty; a response that lands after the first keystroke is
  // dropped, never rendered as the query's results.
  const runDefaultList = React.useCallback(() => {
    if (!listDefault) return
    const seq = ++requestSeqRef.current
    setIsLoading(true)
    setSearchFailed(false)
    listDefault()
      .then((response) => {
        if (seq !== requestSeqRef.current || latestQueryRef.current !== '') return
        setDegraded(false)
        // The existing per-asset signal — no wire field invented.
        setIndexPreparing(response.assets.some((asset) => asset.current?.processing === 'processing'))
        setOptions(response.assets.slice(0, PC_MENTION_SHELF_LIMIT).map((asset) => ({
          assetId: asset.id,
          version: asset.currentVersion,
          name: asset.name,
          snippet: null,
        })))
        // P2-7: the shelf answered — a zero-asset shelf is a REAL empty face,
        // not the guide face.
        setShelfLoaded(true)
        setSelectedIndex(0)
      })
      .catch(() => {
        if (seq !== requestSeqRef.current || latestQueryRef.current !== '') return
        setOptions([])
        setDegraded(false)
        setIndexPreparing(false)
        setSearchFailed(false)
        setShelfLoaded(false)
        setSelectedIndex(0)
      })
      .finally(() => {
        if (seq === requestSeqRef.current && latestQueryRef.current === '') setIsLoading(false)
      })
  }, [listDefault])

  const handleInputChanged = React.useCallback((value: string, cursorPosition: number): boolean => {
    currentInputRef.current = { value, cursorPosition }
    if (!enabled) {
      if (isOpen) close()
      return false
    }

    const textBeforeCursor = value.slice(0, cursorPosition)
    // P2-8: the SAME shared trigger constant the generic @ menu matches — one
    // `@` rule everywhere (CJK queries, space ends the query).
    const atMatch = textBeforeCursor.match(INLINE_MENTION_TRIGGER)
    // P1-3: the live query updates on EVERY feed — the shelf responses check
    // it, not the debounced search's snapshot. The PREVIOUS value drives the
    // empty→non-empty transition below.
    const prevQuery = latestQueryRef.current
    latestQueryRef.current = atMatch ? atMatch[1] : ''
    if (!atMatch) {
      if (isOpen) close()
      return false
    }

    // POO-619 COR-02: the SAME validity gate the generic @ menu applies —
    // the @ must be a real mention trigger (start of input, or preceded by
    // whitespace/bracket). Without it, typing an email address
    // (name@example.com) floated the 资料面板 behind every keystroke.
    const triggerStart = textBeforeCursor.length - atMatch[0].length
    if (!isValidMentionTrigger(textBeforeCursor, triggerStart)) {
      if (isOpen) close()
      return false
    }
    triggerStartRef.current = triggerStart

    if (inputRef.current) {
      // POO-619 COR-01 — ONE caret-anchor cadence with every composer float:
      // the shared resolver (real caret measurement first, container fallback
      // with the ACTUAL computed line-height, empty-rect defense, container
      // clamp). The old hand-copied fallback hardcoded a 20px line-height,
      // had no zero-rect defense and no clamp — it drifted onto the wrong row
      // on long multi-line drafts and could anchor outside the input box.
      const anchor = resolveComposerFloatAnchor(inputRef.current, textBeforeCursor)
      if (anchor) {
        setPosition(anchor)
      }
    }

    setIsOpen(true)
    setQuery(atMatch[1])
    if (debounceRef.current) clearTimeout(debounceRef.current)
    const nextQuery = atMatch[1]
    if (!nextQuery) {
      // POO-618 定案 Q1: a fresh bare `@` opens the 资料货架 — the default
      // list loads into the same options (searching face while in flight,
      // guide face on failure/empty). Clearing back to the bare `@` returns
      // to the shelf (SHF-02). Without a wired listDefault (non-project
      // hosts, tests) this stays the plain guidance face (consensus X4).
      setDegraded(false)
      setSearchFailed(false)
      setIndexPreparing(false)
      setSelectedIndex(0)
      if (!listDefault) {
        setOptions([])
        setIsLoading(false)
        return true
      }
      runDefaultList()
      return true
    }
    if (searchFailed) setSearchFailed(false)
    if (prevQuery === '') {
      // P1-3: the empty→non-empty transition retires the shelf AT ONCE — the
      // rows clear and the searching face holds until the debounced search
      // lands, so a shelf response in flight can neither render nor hold the
      // panel (its settle checks the live query and drops). It also gives a
      // fresh query the searching face instead of a momentary empty flash.
      setOptions([])
      setDegraded(false)
      setIndexPreparing(false)
      setIsLoading(true)
      setSelectedIndex(0)
    }
    debounceRef.current = setTimeout(() => runSearch(nextQuery), PC_MENTION_DEBOUNCE_MS)
    return true
  }, [enabled, inputRef, isOpen, close, runSearch, runDefaultList, listDefault, searchFailed])

  // Flattened keyboard model: asset hits first, then every extra item.
  const extraGroups = React.useMemo<AssetMentionExtraGroup[]>(() => {
    let index = options.length
    return (extraSections ?? [])
      .filter((section) => section.items.length > 0)
      .map((section) => ({
        id: section.id,
        label: section.label,
        items: section.items.map((item) => ({ ...item, index: index++ })),
      }))
  }, [options.length, extraSections])

  const selectableCount = options.length
    + extraGroups.reduce((total, group) => total + group.items.length, 0)

  const pickHit = React.useCallback((hit: AssetMentionHit) => {
    const triggerStart = triggerStartRef.current
    const { value: currentValue, cursorPosition } = currentInputRef.current
    if (triggerStart >= 0) {
      const before = currentValue.slice(0, triggerStart)
      const after = currentValue.slice(cursorPosition)
      // The trigger text never becomes message prose — it becomes a chip.
      const nextValue = before + after
      applyInputValue(nextValue, before.length)
    }
    triggerStartRef.current = -1
    setIsOpen(false)
    setOptions([])
    setIndexPreparing(false)
    onPick(hit)
  }, [applyInputValue, onPick])

  const chooseActive = React.useCallback(() => {
    if (selectedIndex < options.length) {
      const hit = options[selectedIndex]
      if (hit) pickHit(hit)
      return
    }
    // An extra (skill/source) row: hand the pick back to its owner, which
    // closes this popover and runs the legacy mention insertion.
    for (const group of extraGroups) {
      const item = group.items.find((candidate) => candidate.index === selectedIndex)
      if (item) {
        item.pick()
        return
      }
    }
  }, [options, selectedIndex, pickHit, extraGroups])

  const choose = React.useCallback((hit: AssetMentionHit) => {
    pickHit(hit)
  }, [pickHit])

  const handleKeyDown = React.useCallback((event: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => {
    if (!isOpen) return false
    switch (event.key) {
      case 'ArrowDown':
        setSelectedIndex((prev) => (selectableCount === 0 ? 0 : (prev + 1) % selectableCount))
        return true
      case 'ArrowUp':
        setSelectedIndex((prev) => (selectableCount === 0 ? 0 : (prev - 1 + selectableCount) % selectableCount))
        return true
      case 'Enter':
      case 'Tab':
        // POO-618 Q5: modifier combos belong to the send shortcut — never a
        // row pick, even over a full shelf.
        if (event.metaKey || event.ctrlKey) return false
        // POO-619 COR-03: Shift+Enter inserts a newline in the draft (and
        // Shift+Tab is focus traversal) — never a row pick.
        if (event.shiftKey) return false
        // Enter only consumes when a row is highlighted-and-available; with
        // zero rows the send must keep working.
        if (selectableCount > 0) {
          chooseActive()
          return true
        }
        return false
      case 'Escape':
        close()
        return true
      default:
        return false
    }
  }, [isOpen, selectableCount, chooseActive, close])

  // POO-618 Q3 — the error face's exit: replay the last non-empty search
  // (the error face only exists after a real query, so query is the replay
  // source; an empty query means no search ever failed).
  const retry = React.useCallback(() => {
    if (!isOpen) return
    if (query) runSearch(query)
  }, [isOpen, query, runSearch])

  const face: AssetMentionFace = !isOpen
    ? 'guide'
    : searchFailed && options.length === 0
      ? 'error'
      : selectableCount > 0
        ? 'results'
        : isLoading
          ? 'searching'
          : query.length === 0
            // P2-7: a bare `@` distinguishes a CONFIRMED-empty shelf (the
            // shelf answered with zero assets → empty face + the library
            // exit) from no shelf at all (no listDefault wired, or the load
            // failed → the plain guide face, unchanged).
            ? (listDefault && shelfLoaded ? 'empty' : 'guide')
            : 'empty'

  return {
    isOpen,
    options,
    isLoading,
    degraded,
    indexPreparing,
    selectedIndex,
    position,
    query,
    face,
    extraGroups,
    selectableCount,
    handleInputChanged,
    handleKeyDown,
    retry,
    chooseActive,
    choose,
    close,
  }
}

export function AssetMentionPopover({ state, onChoose, onChooseExtra, onClose, onOpenLibrary, composerRef, composerWidth, className, listId, onActiveOptionChange }: {
  state: UseAssetMentionResult
  onChoose: (hit: AssetMentionHit) => void
  /** Fired for a picked skill/source row (extra sections). */
  onChooseExtra?: (item: AssetMentionExtraItem) => void
  /** Outside-pointer dismiss; close never touches the composer text (X2). */
  onClose?: () => void
  /**
   * POO-618 定案 Q3 — the 查看全部资料 exit (empty face and 索引准备中 face).
   * Rides the host's existing project-files view switch; absent renders the
   * rows without the exit button.
   */
  onOpenLibrary?: () => void
  /** POO-618 规则 12 — the composer card ref (equal-width anchoring). */
  composerRef?: React.RefObject<HTMLElement | null>
  /** POO-397 规则 01 — the composer container's live width. */
  composerWidth?: number
  /**
   * POO-620 PSH-01 — DOM id for this popover's FlatPanel listbox; the
   * composer input points at it through aria-controls and at the highlighted
   * row through aria-activedescendant. Omit on non-composer surfaces.
   */
  listId?: string
  /**
   * POO-620 PSH-01 — reports the highlighted row's DOM id while the popover
   * is open with selectable rows (`` `${listId}-opt-${selectedIndex}` ``).
   * While OPEN the list id is always reported (POO-620 审查 P3-3: the status
   * faces keep the editor's aria-controls alive) — only optionId may be null
   * there; null (whole report) means closed. The host feeds the list to
   * aria-controls and the row to aria-activedescendant so screen readers
   * follow.
   */
  onActiveOptionChange?: (active: { listId: string; optionId: string | null } | null) => void
  className?: string
}) {
  const { t } = useTranslation()
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)

  const isOpen = state.isOpen

  // POO-449 U2: the @-mention float (ViewportPortal body float) registers
  // while open — the surface owner closes through the hook's own close
  // (which also resets the composer-side trigger state).
  useRegisterBodyLayer(isOpen, () => state.close(), 'AssetMentionPopover')

  // Click-outside closes the popover (consensus X2); FlatRow handles the
  // mousedown focus-keep itself.
  React.useEffect(() => {
    if (!isOpen) return
    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        ;(onClose ?? state.close)()
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [isOpen, onClose, state.close])

  // Keep the highlighted row visible while the keyboard walks a long list
  // (consensus X3) — FlatRow carries the selection via data-selected.
  React.useEffect(() => {
    if (!isOpen) return
    const selectedEl = listRef.current?.querySelector('[data-selected="true"]')
    selectedEl?.scrollIntoView({ block: 'nearest' })
  }, [isOpen, state.selectedIndex, state.options.length, state.extraGroups])

  // R-AT: viewport/layout changes invalidate the stored caret anchor — close
  // instead of drifting (registered unconditionally; self-gates on isOpen).
  useCloseOnViewportResize(isOpen, () => state.close())

  // POO-620 PSH-01 — keep the composer's aria-activedescendant on the row the
  // keyboard highlight sits on. While open the LIST id is always reported
  // (POO-620 审查 P3-3: the status faces still own aria-controls) — only
  // optionId drops when nothing is selectable. Closed → null. Only fires when
  // the host wired `listId`.
  React.useEffect(() => {
    if (!isOpen || !listId) {
      onActiveOptionChange?.(null)
      return
    }
    onActiveOptionChange?.({
      listId,
      optionId: state.selectableCount > 0 ? `${listId}-opt-${state.selectedIndex}` : null,
    })
  }, [isOpen, listId, state.selectedIndex, state.selectableCount, onActiveOptionChange])

  // POO-618 规则 12 — card-following geometry, the same set as the slash/$
  // panels; without a card rect the caret anchor stays the fallback (with the
  // old top-clamp kept: `bottom` positions the lower edge, so a caret near
  // the window top must not push the list off-screen — review R-12).
  const [panelPos, setPanelPos] = React.useState<{ left: number; bottom: number; width: number; listMax: number } | null>(null)
  React.useLayoutEffect(() => {
    if (!isOpen) {
      setPanelPos(null)
      return
    }
    const rect = composerRef?.current?.getBoundingClientRect()
    if (rect) {
      const width = clampComposerPanelWidth(rect.width > 0 ? rect.width : composerWidth)
      setPanelPos({
        left: flatLeftAligned(rect.left, width),
        bottom: flatBottomAbove(rect.top),
        width,
        listMax: flatListMaxHeight(rect.top, FLAT_FOOTER_RESERVE),
      })
      return
    }
    const width = clampComposerPanelWidth(composerWidth)
    setPanelPos({
      left: clampFloatLeft(state.position.x - 10, width),
      bottom: Math.min(
        clampFloatBottom(state.position.y, PC_MENTION_POPOVER_MAX_HEIGHT),
        Math.max(8, window.innerHeight - PC_MENTION_POPOVER_MAX_HEIGHT - 8),
      ),
      width,
      listMax: flatListMaxHeight(state.position.y, FLAT_FOOTER_RESERVE),
    })
  }, [isOpen, composerRef, composerWidth, state.position.x, state.position.y])

  const face = state.face

  // POO-618 规则 11 — the panel body is the shared flat panel. Faces become
  // status rows (the retry slot carries the exits); keyboard routing stays in
  // the hook (handleKeyDown), untouched.
  const openLibrary = React.useCallback(() => {
    // The jump lands on the project files view — close the popover first so
    // it does not float over the new pane (same beat as the row picks).
    state.close()
    onOpenLibrary?.()
  }, [state, onOpenLibrary])

  const flatSections = React.useMemo<FlatSection[]>(() => {
    const sections: FlatSection[] = []
    if (face === 'guide' || face === 'searching') {
      sections.push({
        id: 'face',
        title: '',
        rows: [{
          kind: 'status',
          id: `pc-mention-${face}`,
          testid: face === 'guide' ? 'pc-mention-guide' : 'pc-mention-searching',
          text: t(face === 'guide' ? 'projectContext.mention.guide' : 'projectContext.mention.searching'),
          retryLabel: '',
        }],
      })
      return sections
    }
    if (face === 'error') {
      sections.push({
        id: 'face',
        title: '',
        rows: [{
          kind: 'status',
          id: 'pc-mention-error',
          testid: 'pc-mention-error',
          // 定案 Q3: one plain-language reason, then the retry exit.
          text: t('projectContext.mention.errorReason'),
          retryLabel: t('common.retry'),
          retry: state.retry,
        }],
      })
      return sections
    }

    // results / empty share the asset rows + extra groups.
    if (state.options.length > 0) {
      sections.push({
        id: 'assets',
        title: t('projectContext.mention.groupAssets'),
        rows: state.options.map((option) => ({
          kind: 'item' as const,
          id: `asset:${option.assetId}:${option.version}`,
          testid: `pc-mention-option-${option.assetId}`,
          icon: <FileText className="h-4 w-4 text-accent" aria-hidden="true" />,
          name: option.name,
          tag: <span className="shrink-0 text-[11px] leading-none text-muted-foreground">v{option.version}</span>,
          description: option.snippet ?? undefined,
          title: option.snippet ? `${option.name} — ${option.snippet}` : option.name,
          run: () => onChoose(option),
        })),
      })
    }
    for (const group of state.extraGroups) {
      sections.push({
        id: group.id,
        title: group.label,
        rows: group.items.map((item) => ({
          kind: 'item' as const,
          id: `extra:${item.id}`,
          testid: `pc-mention-extra-${item.id}`,
          icon: item.id.startsWith('skill:')
            ? <Zap className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            : <Database className="h-4 w-4 text-muted-foreground" aria-hidden="true" />,
          name: item.label,
          description: item.description ?? undefined,
          run: () => (onChooseExtra ?? (() => item.pick()))(item),
        })),
      })
    }
    if (face === 'empty') {
      sections.push({
        id: 'face',
        title: '',
        rows: [{
          kind: 'status',
          id: 'pc-mention-empty',
          testid: 'pc-mention-empty',
          text: t('projectContext.mention.empty'),
          // 定案 Q3: the empty face's exit — pointer-only (the status row is
          // not keyboard-selectable, so a zero-result Enter still sends).
          retryLabel: t('projectContext.mention.viewAll'),
          retry: onOpenLibrary ? openLibrary : undefined,
          // P3-12: the exit's action is 查看全部资料, not a retry — the
          // testid names the action instead of the generic `-retry` suffix.
          retryTestid: 'pc-mention-empty-view-all',
        }],
      })
    } else if (state.indexPreparing) {
      // 定案 Q3: the preparing signal rides the shelf response's existing
      // `current.processing` field — say so and point at the library.
      sections.push({
        id: 'face',
        title: '',
        rows: [{
          kind: 'status',
          id: 'pc-mention-preparing',
          testid: 'pc-mention-preparing',
          text: t('projectContext.mention.indexPreparing'),
          retryLabel: t('projectContext.mention.viewAll'),
          retry: onOpenLibrary ? openLibrary : undefined,
        }],
      })
    }
    if (state.degraded) {
      sections.push({
        id: 'degraded',
        title: '',
        rows: [{
          kind: 'status',
          id: 'pc-mention-degraded',
          testid: 'pc-mention-degraded',
          text: t('projectContext.mention.degraded'),
          retryLabel: '',
        }],
      })
    }
    return sections
  }, [face, t, state.options, state.extraGroups, state.indexPreparing, state.degraded, state.retry, onChoose, onChooseExtra, onOpenLibrary, openLibrary])

  if (!isOpen || !panelPos) return null

  return (
    <ViewportPortal>
      <div
        ref={containerRef}
        aria-label={t('projectContext.mention.listAria')}
        className={cn('fixed z-dropdown', className)}
        style={{ left: panelPos.left, bottom: panelPos.bottom, width: panelPos.width }}
        data-testid="pc-mention-popover"
        data-open="true"
        data-face={face}
      >
        <FlatPanel
          listRef={listRef}
          sections={flatSections}
          selectedIndex={state.selectedIndex}
          // Behavior keep: the popover's highlight is keyboard-driven only —
          // hover never moves it (as before the migration).
          onHoverIndex={() => {}}
          footer={<FlatFooter />}
          listMaxHeight={panelPos.listMax}
          listId={listId}
        />
      </div>
    </ViewportPortal>
  )
}
