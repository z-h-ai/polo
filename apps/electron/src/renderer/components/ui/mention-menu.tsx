import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen } from 'lucide-react'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { cn } from '@/lib/utils'
import { SkillAvatar } from '@/components/ui/skill-avatar'
import { SourceAvatar } from '@/components/ui/source-avatar'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatLeft,
  clampFloatBottom,
} from '@/components/ui/viewport-portal'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import { creatorSkillHasStaleSafetyStatus } from '@/lib/creator-skill-safety-display'
import {
  FlatFooter,
  FlatPanel,
  FlatSkillIcon,
  FLAT_FOOTER_RESERVE,
  flatBottomAbove,
  flatLeftAligned,
  flatListMaxHeight,
  type FlatRow,
  type FlatSection,
} from '@/components/ui/flat-panel'
import { clampComposerPanelWidth } from '@/components/ui/composer-panel-geometry'
import type { LoadedSkill, LoadedSource, FileSearchResult } from '../../../shared/types'
import { AGENTS_PLUGIN_NAME } from '@polo-ai/shared/skills/types'

// ============================================================================
// Types
// ============================================================================

export type MentionItemType = 'skill' | 'source' | 'file' | 'folder'

export interface MentionItem {
  id: string
  type: MentionItemType
  label: string
  description?: string
  // Type-specific data
  skill?: LoadedSkill
  source?: LoadedSource
  file?: { path: string; type: 'file' | 'directory'; relativePath: string }
}

export interface MentionSection {
  id: string
  label: string
  items: MentionItem[]
}

export interface InlineMentionMenuProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sections: MentionSection[]
  onSelect: (item: MentionItem) => void
  filter?: string
  position: { x: number; y: number }
  workspaceId?: string
  className?: string
  /**
   * POO-618 规则 12 — the composer card (FreeFormInput's containerRef): the
   * panel pins to its top edge and matches its width. Without a card rect
   * the caret anchor (`position`) is the fallback.
   */
  composerRef?: React.RefObject<HTMLElement | null>
  /** POO-397 规则 01 — the composer container's live width. */
  composerWidth?: number
  /**
   * POO-618 定案 Q2 — the working-directory base path the file search runs
   * against. With zero rows it decides the starting face: present → a
   * non-clickable 「输入名称搜索文件」 hint; absent → the clickable
   * 「设置工作目录后可搜文件」 entry (onOpenWorkingDirectory).
   */
  basePath?: string
  /**
   * POO-618 定案 Q2 — opens the toolbar working-directory badge popover.
   * The host closes this menu first; the badge opens through a controlled
   * open signal (no global DOM queries).
   */
  onOpenWorkingDirectory?: () => void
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
const MENTION_MENU_MAX_HEIGHT = 240
// Type badge shown beside each skill/source label (e.g. "Skill", "Source")
const MENU_TYPE_BADGE = 'rounded-sm shadow-minimal bg-background px-1.5 py-0.5 text-[12px] leading-none text-muted-foreground shrink-0'
const MENU_REVOKED_BADGE = 'bg-destructive/10 text-destructive'

// ============================================================================
// Path utilities
// ============================================================================

/** Extract parent directory from a relative path (e.g. "src/components/Button.tsx" → "src/components/") */
function getParentDir(relativePath: string): string {
  const lastSlash = relativePath.lastIndexOf('/')
  if (lastSlash <= 0) return ''
  return relativePath.slice(0, lastSlash + 1)
}

/** Check if query characters appear in order within target.
 *  Returns true if all characters of query are found sequentially in target.
 *  Note: comparison is literal — pass lowercased inputs for case-insensitive matching. */
function subsequenceMatch(target: string, query: string): boolean {
  let qi = 0
  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (target[ti] === query[qi]) qi++
  }
  return qi === query.length
}

/** Filter cached FileSearchResults by query and convert to MentionItems.
 *  Uses substring matching first (score 2), then subsequence matching as
 *  fallback (score 1) so queries like "appav" find "app availability.md". */
function filterCacheResults(cache: FileSearchResult[], query: string): MentionItem[] {
  const lowerQuery = query.trimEnd().toLowerCase()
  if (!lowerQuery) return []

  const scored = cache
    .map(f => {
      const name = f.name.toLowerCase()
      const path = f.relativePath.toLowerCase()
      let score = 0
      if (name.includes(lowerQuery) || path.includes(lowerQuery)) {
        score = 2
      } else if (subsequenceMatch(name, lowerQuery) || subsequenceMatch(path, lowerQuery)) {
        score = 1
      }
      return { f, score }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)

  return scored.map(({ f }) => ({
    id: f.path,
    type: f.type === 'directory' ? 'folder' as const : 'file' as const,
    label: f.name,
    description: f.relativePath,
    file: { path: f.path, type: f.type, relativePath: f.relativePath },
  }))
}

// ============================================================================
// Filter utilities
// ============================================================================

/**
 * Get match priority score for filtering (higher = better match)
 * 3 = starts with filter (first word)
 * 2 = word boundary match (2nd+ word after space/hyphen/underscore)
 * 1 = contains filter (mid-word)
 * 0 = no match
 */
function getMatchScore(text: string, filter: string): number {
  const lowerText = text.toLowerCase()
  // Best: starts with filter (first word)
  if (lowerText.startsWith(filter)) return 3
  // Good: word boundary match (after space/hyphen/underscore)
  const escapedFilter = filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const wordBoundaryPattern = new RegExp(`[\\s\\-_]${escapedFilter}`)
  if (wordBoundaryPattern.test(lowerText)) return 2
  // OK: contains filter anywhere
  if (lowerText.includes(filter)) return 1
  return 0
}

/** Filter + rank sections by the mention query. Exported for the POO-196
 * unified @ popover, which renders the same skill/source rows in its own
 * grouped surface and must match identically. */
export function filterSections(sections: MentionSection[], filter: string): MentionSection[] {
  if (!filter) return sections
  const lowerFilter = filter.trimEnd().toLowerCase()
  if (!lowerFilter) return sections

  // Collect all matching items across sections
  const allItems = sections.flatMap(section => section.items)
  const matchingItems = allItems.filter(item =>
    item.label?.toLowerCase().includes(lowerFilter) ||
    item.id?.toLowerCase().includes(lowerFilter) ||
    item.description?.toLowerCase().includes(lowerFilter)
  )

  // Sort by match priority: first word > later word > contains
  matchingItems.sort((a, b) => {
    const aLabelScore = getMatchScore(a.label, lowerFilter)
    const bLabelScore = getMatchScore(b.label, lowerFilter)
    const aIdScore = getMatchScore(a.id, lowerFilter)
    const bIdScore = getMatchScore(b.id, lowerFilter)

    // Compare by best score (label or id)
    const aScore = Math.max(aLabelScore, aIdScore)
    const bScore = Math.max(bLabelScore, bIdScore)
    if (aScore !== bScore) return bScore - aScore

    // Same score tier: alphabetical by label
    return a.label.localeCompare(b.label)
  })

  // Return as flat list in a single virtual section (headers hidden when filtering)
  if (matchingItems.length === 0) return []
  return [{ id: 'results', label: 'Results', items: matchingItems }]
}

function flattenItems(sections: MentionSection[]): MentionItem[] {
  return sections.flatMap(section => section.items)
}

/**
 * Check if the @ character at the given position is a valid mention trigger.
 * Valid triggers are:
 * - @ at the start of input (position 0)
 * - @ preceded by whitespace (space, tab, newline)
 * - @ preceded by opening brackets or quotes: ( " '
 *
 * Invalid triggers (returns false):
 * - @ in the middle of a word (e.g., "test@example.com")
 * - @ preceded by alphanumeric or other characters
 *
 * @param textBeforeCursor - The text from start of input to cursor position
 * @param atPosition - The position of the @ character in textBeforeCursor
 * @returns true if this @ should trigger the mention menu
 */
export function isValidMentionTrigger(textBeforeCursor: string, atPosition: number): boolean {
  if (atPosition < 0) return false
  if (atPosition === 0) return true
  const charBefore = textBeforeCursor[atPosition - 1]
  if (charBefore === undefined) return false
  // Allow whitespace or opening brackets/quotes before @
  return /\s/.test(charBefore) || /[("']/.test(charBefore)
}

/**
 * The trailing `@query` token this menu triggers on (shared by
 * `handleInputChange` and `handleSelectAt` so both agree on the trigger).
 *
 * POO-618 定案 — ONE `@` rule everywhere: any run of non-whitespace,
 * non-`@` characters may follow the trigger, so a bare `@`, CJK text
 * (`@中文`) and slugs match alike (the old `[\w\-\/.\s]` class dropped the
 * whole menu the moment a CJK char landed — SHF-07). A space therefore
 * ENDS the query (Slack-style); multi-word file queries retired with the
 * old class on purpose.
 *
 * P2-8: exported as THE shared trigger constant — the project-asset popover
 * matches the exact same rule instead of a drifted copy.
 */
export const INLINE_MENTION_TRIGGER = /@([^\s@]{0,100})$/

/**
 * Builds the post-selection composer value: the `@query` token starting at
 * `triggerStart` is replaced by the item's mention text. Pure — no hook
 * state — so both the live-menu select and the asset-popover select insert
 * through the same code path. Exported for POO-306: the `$` skill panel
 * inserts through this SAME mention path (D3) rather than a second one.
 */
export function insertMentionText(
  currentValue: string,
  cursorPosition: number,
  triggerStart: number,
  item: MentionItem,
  workspaceId?: string,
): { value: string; cursorPosition: number } {
  const before = currentValue.slice(0, triggerStart)
  const after = currentValue.slice(cursorPosition)

  const buildMentionText = (kind: 'skill' | 'source' | 'file' | 'folder', value: string): string =>
    '[' + kind + ':' + value + '] '

  // Build the mention text based on type using bracket syntax.
  // Skills use fully-qualified names (workspaceId:slug) because the SDK's
  // Skill tool requires this format to resolve workspace-scoped skills.
  let mentionText: string
  if (item.type === 'skill') {
    // POO-306 D3: project-scope skills (the enterprise project tier, the
    // local {project}/.agents/skills tier, AND space skills riding the
    // project session) are inserted as the BARE slug — the server's mention regex accepts both spellings, and the
    // composer's '$' / '+' pickers must not invent a plugin prefix for a
    // tier that has none. Plugin name for the rest depends on the tier:
    //   workspace → workspaceId, global → ".agents"
    if (item.skill?.source === 'project') {
      mentionText = buildMentionText('skill', item.id)
    } else {
      const pluginName = item.skill?.source === 'workspace' ? workspaceId : AGENTS_PLUGIN_NAME
      const qualifiedName = pluginName ? `${pluginName}:${item.id}` : item.id
      mentionText = buildMentionText('skill', qualifiedName)
    }
  } else if (item.type === 'source') {
    mentionText = buildMentionText('source', item.id)
  } else if (item.type === 'file') {
    // Use relative path for file mentions
    mentionText = buildMentionText('file', item.file?.relativePath || item.id)
  } else if (item.type === 'folder') {
    mentionText = buildMentionText('folder', item.file?.relativePath || item.id)
  } else {
    mentionText = buildMentionText('skill', item.id)
  }

  return {
    value: before + mentionText + after,
    cursorPosition: before.length + mentionText.length,
  }
}

// ============================================================================
// InlineMentionMenu Component
// ============================================================================

export function InlineMentionMenu({
  open,
  onOpenChange,
  sections,
  onSelect,
  filter = '',
  position,
  workspaceId,
  className,
  composerRef,
  composerWidth,
  basePath,
  onOpenWorkingDirectory,
  listId,
  onActiveOptionChange,
}: InlineMentionMenuProps) {
  const { t } = useTranslation()
  const menuRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  // POO-449 U2: the caret float portals to body (ViewportPortal) — the
  // surface owner closes it through the host's own open contract.
  useRegisterBodyLayer(open, () => onOpenChange(false), 'MentionMenu')
  const filteredSections = filterSections(sections, filter)
  const flatItems = flattenItems(filteredSections)

  // Reset selection when filter changes
  React.useEffect(() => {
    setSelectedIndex(0)
  }, [filter])

  // POO-618 P2-5 — the zero-row start face's tail row (「设置工作目录后可搜文件」)
  // is the ONE selectable row of the zero-item faces (the # menu's 新建标签行
  // precedent): present only on a bare start with no base path and a badge
  // host. The keyboard listener must cover it, or Enter over the face is a
  // dead key / falls through to the send gate.
  const hasSelectableTail = !filter && !basePath && !!onOpenWorkingDirectory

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
    const hasSelectableRow = flatItems.length > 0 || hasSelectableTail
    onActiveOptionChange?.({ listId, optionId: hasSelectableRow ? `${listId}-opt-${selectedIndex}` : null })
  }, [open, listId, selectedIndex, flatItems.length, hasSelectableTail, onActiveOptionChange])

  // Keyboard navigation
  // Don't attach listener when nothing is selectable — allows Enter to
  // propagate to the input handler (rows, or the start face's tail row).
  React.useEffect(() => {
    if (!open || (flatItems.length === 0 && !hasSelectableTail)) return

    const handleKeyDown = (e: KeyboardEvent) => {
      // R-AT: IME composition keys belong to the input method — Enter/arrows
      // confirm/walk candidates and must never select a menu row.
      if (e.isComposing) return
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          // Review r2 (label-menu 的 if (!showAddLabel) 先例): with fewer
          // than two item rows there is nothing to walk — a bare start with
          // only the tail row must NOT let the wrap-around compute -1 and
          // kill the tail's highlight.
          if (flatItems.length > 1) {
            setSelectedIndex(prev => (prev < flatItems.length - 1 ? prev + 1 : 0))
          }
          break
        case 'ArrowUp':
          e.preventDefault()
          if (flatItems.length > 1) {
            setSelectedIndex(prev => (prev > 0 ? prev - 1 : flatItems.length - 1))
          }
          break
        case 'Enter':
        case 'Tab':
          // POO-618 Q5 (useFlatPanelKeyboard L4 同款): modifier combos belong
          // to app/system shortcuts (⌘Enter sends) — never a row pick, and
          // the composer's released ⌘Enter must not be swallowed here.
          if (e.metaKey || e.ctrlKey || e.altKey) return
          // POO-619 COR-03: Shift+Enter inserts a newline in the draft (and
          // Shift+Tab is focus traversal) — never a row pick. Covers the
          // start face's tail row too (r2 review: Shift+Enter over the tail
          // activated it instead of breaking the line).
          if (e.shiftKey) return
          e.preventDefault()
          if (flatItems[selectedIndex]) {
            onSelect(flatItems[selectedIndex])
            onOpenChange(false)
          } else if (hasSelectableTail) {
            // The start face's tail row: the same action its click runs —
            // close the menu first (the host contract), then raise the badge.
            onOpenChange(false)
            onOpenWorkingDirectory?.()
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
  }, [open, flatItems, selectedIndex, onSelect, onOpenChange, hasSelectableTail, onOpenWorkingDirectory])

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

  // Scroll selected item into view when navigating with keyboard
  React.useEffect(() => {
    if (!listRef.current) return
    const selectedEl = listRef.current.querySelector('[data-selected="true"]')
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  // R-AT: the float anchors to viewport coordinates, so a viewport/layout
  // change invalidates the stored caret anchor — close rather than linger.
  useCloseOnViewportResize(open && flatItems.length > 0, () => onOpenChange(false))

  // POO-618 规则 12 — card-following geometry, the same set as the slash/$
  // panels; without a card rect the caret anchor stays the fallback. The
  // fallback geometry is also the LAZY INITIAL state so markup environments
  // (renderToStaticMarkup runs no effects) still render the panel with the
  // safe-default width — the layout effect refines it on mount.
  const computePanelPos = React.useCallback(() => {
    const reserve = filter === '' ? FLAT_FOOTER_RESERVE : 0
    const rect = composerRef?.current?.getBoundingClientRect()
    if (rect) {
      const width = clampComposerPanelWidth(rect.width > 0 ? rect.width : composerWidth)
      return {
        left: flatLeftAligned(rect.left, width),
        bottom: flatBottomAbove(rect.top),
        width,
        listMax: flatListMaxHeight(rect.top, reserve),
      }
    }
    const width = clampComposerPanelWidth(composerWidth)
    return {
      left: clampFloatLeft(position.x, width),
      bottom: clampFloatBottom(position.y, MENTION_MENU_MAX_HEIGHT),
      width,
      listMax: flatListMaxHeight(position.y, reserve),
    }
  }, [filter, composerRef, composerWidth, position.x, position.y])

  const [panelPos, setPanelPos] = React.useState(computePanelPos)
  React.useLayoutEffect(() => {
    if (!open) return
    setPanelPos(computePanelPos())
  }, [open, computePanelPos])

  if (!open || !panelPos) return null

  // POO-618 规则 11 — the panel body is the shared flat panel. Keyboard
  // behavior keeps its own listener above (render-layer-only migration).
  const rows: FlatRow[] = flatItems.map((item) => {
    const run = () => {
      onSelect(item)
      onOpenChange(false)
    }
    if (item.type === 'skill') {
      // Creator-safety badge surface (POO-306): revoked keeps the destructive
      // red semantics, stale keeps the amber warn — same copy as before.
      const revoked = item.skill?.creatorInstallation?.lastKnownStatus === 'revoked'
      const stale = !revoked && item.skill && creatorSkillHasStaleSafetyStatus(item.skill)
      return {
        kind: 'item' as const,
        id: `skill:${item.id}`,
        icon: item.skill
          ? <SkillAvatar skill={item.skill} size="sm" workspaceId={workspaceId} />
          : <FlatSkillIcon icon={undefined} />,
        name: item.label,
        tag: (
          <span className={cn(MENU_TYPE_BADGE, revoked && MENU_REVOKED_BADGE)}>
            {revoked
              ? t('creatorSkills.safety.revoked')
              : stale ? t('creatorSkills.safety.stale') : t('common.skill')}
          </span>
        ),
        description: item.description || undefined,
        title: item.description ? `${item.label} — ${item.description}` : item.label,
        run,
      }
    }
    if (item.type === 'source') {
      return {
        kind: 'item' as const,
        id: `source:${item.id}`,
        icon: item.source
          ? <SourceAvatar source={item.source} size="sm" />
          : <FlatSkillIcon icon={undefined} />,
        name: item.label,
        tag: <span className={MENU_TYPE_BADGE}>{t('common.source')}</span>,
        description: item.description || undefined,
        run,
      }
    }
    // file / folder: name + parent directory as the grey description.
    const parentDir = item.file?.relativePath ? getParentDir(item.file.relativePath) : ''
    return {
      kind: 'item' as const,
      id: `${item.type}:${item.id}`,
      icon: item.type === 'folder' ? <FolderMenuIcon /> : <FileMenuIcon name={item.label} />,
      name: item.label,
      description: parentDir || item.description || undefined,
      run,
    }
  })

  // POO-618 定案 Q2 — the zero-row faces. A filter with no hits keeps the
  // plain no-results line; a bare start either points at typing (base path
  // set) or offers the working-directory entry (none set — the clickable
  // start the non-project empty composer gets).
  if (flatItems.length === 0) {
    if (filter) {
      rows.push({ kind: 'status', id: 'mention-no-results', text: t('chat.noResults'), retryLabel: '' })
    } else if (!basePath && onOpenWorkingDirectory) {
      rows.push({
        kind: 'tail',
        id: 'mention-set-working-dir',
        testid: 'inline-mention-set-working-dir',
        icon: <FolderOpen className="h-4 w-4" aria-hidden="true" />,
        name: t('chat.mention.setWorkingDirectory'),
        run: () => {
          // Close the menu first (the host contract), then raise the badge.
          onOpenChange(false)
          onOpenWorkingDirectory()
        },
      })
    } else if (basePath) {
      rows.push({ kind: 'status', id: 'mention-type-to-search', text: t('chat.mention.typeToSearchFiles'), retryLabel: '' })
    }
  }
  // Nothing selectable AND no starting face (no base path, no badge host):
  // render nothing rather than an empty shell.
  if (rows.length === 0) return null

  const flatSections: FlatSection[] = [{ id: 'mentions', title: '', rows }]

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-inline-menu
        data-testid="inline-mention-menu"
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
// File icon component - picks icon variant based on file extension
// ============================================================================

/** Known code file extensions that get the code file icon (< >) */
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'rs', 'go', 'java', 'rb', 'swift', 'kt',
  'c', 'cpp', 'h', 'hpp', 'cs',
  'css', 'scss', 'less', 'html', 'vue', 'svelte',
  'json', 'yaml', 'yml', 'toml', 'xml',
  'sh', 'bash', 'zsh', 'fish',
  'md', 'mdx',
  'sql', 'graphql', 'proto',
])

/** Known image file extensions that get the image icon */
const IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp', 'tiff', 'tif', 'avif', 'heic', 'heif',
])

function getFileIconType(name: string): 'code' | 'image' | 'generic' {
  const ext = name.split('.').pop()?.toLowerCase()
  if (!ext) return 'generic'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  return 'generic'
}

/** Folder row icon (the same outline the old row markup inlined). */
function FolderMenuIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" className="text-muted-foreground">
      <path d="M20.5 10C20.5 9.07003 20.5 8.60504 20.3978 8.22354C20.1204 7.18827 19.3117 6.37962 18.2765 6.10222C17.895 6 17.43 6 16.5 6H13.1008C12.4742 6 12.1609 6 11.8739 5.91181C11.6824 5.85298 11.5009 5.76572 11.3353 5.65295C11.0871 5.48389 10.8914 5.23926 10.5 4.75L10.4095 4.63693C10.107 4.25881 9.9558 4.06975 9.7736 3.92674C9.54464 3.74703 9.27921 3.61946 8.99585 3.55294C8.77037 3.5 8.52825 3.5 8.04402 3.5C6.60485 3.5 5.88527 3.5 5.32008 3.74178C4.61056 4.0453 4.0453 4.61056 3.74178 5.32008C3.5 5.88527 3.5 6.60485 3.5 8.04402V10M9.46502 20.5H14.535C16.9102 20.5 18.0978 20.5 18.9301 19.8113C19.7624 19.1226 19.9846 17.9559 20.429 15.6227L20.8217 13.5613C21.1358 11.9121 21.2929 11.0874 20.843 10.5437C20.393 10 19.5536 10 17.8746 10H6.12537C4.44643 10 3.60696 10 3.15704 10.5437C2.70713 11.0874 2.8642 11.9121 3.17835 13.5613L3.57099 15.6227C4.01541 17.9559 4.23763 19.1226 5.06992 19.8113C5.90221 20.5 7.08981 20.5 9.46502 20.5Z"/>
    </svg>
  )
}

/** Renders the appropriate file icon based on extension (code, image, or generic) */
function FileMenuIcon({ name }: { name: string }) {
  const iconType = getFileIconType(name)

  if (iconType === 'code') {
    // Code file icon (document with < > brackets)
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground">
        <path d="M10.5 2.5C12.1569 2.5 13.5 3.84315 13.5 5.5V6.1C13.5 6.4716 13.5 6.6574 13.5246 6.81287C13.6602 7.66865 14.3313 8.33983 15.1871 8.47538C15.3426 8.5 15.5284 8.5 15.9 8.5H16.5C18.1569 8.5 19.5 9.84315 19.5 11.5M10.5 12.8799C9.70024 13.2985 9.10807 13.8275 8.64232 14.5478C8.51063 14.7515 8.44479 14.8533 8.44489 15.0011C8.44498 15.1488 8.51099 15.2506 8.643 15.4542C9.1095 16.1736 9.70167 16.7028 10.5 17.1225M13.5 12.8799C14.2998 13.2985 14.8919 13.8275 15.3577 14.5478C15.4894 14.7515 15.5552 14.8533 15.5551 15.0011C15.555 15.1488 15.489 15.2506 15.357 15.4542C14.8905 16.1736 14.2983 16.7028 13.5 17.1225M10.9645 2.5H10.6678C8.64635 2.5 7.63561 2.5 6.84835 2.85692C5.96507 3.25736 5.25736 3.96507 4.85692 4.84835C4.5 5.63561 4.5 6.64635 4.5 8.66781V14C4.5 17.2875 4.5 18.9312 5.40796 20.0376C5.57418 20.2401 5.75989 20.4258 5.96243 20.592C7.06878 21.5 8.71252 21.5 12 21.5C15.2875 21.5 16.9312 21.5 18.0376 20.592C18.2401 20.4258 18.4258 20.2401 18.592 20.0376C19.5 18.9312 19.5 17.2875 19.5 14V11.0355C19.5 10.0027 19.5 9.48628 19.4176 8.99414C19.2671 8.09576 18.9141 7.24342 18.3852 6.50177C18.0955 6.09549 17.7303 5.73032 17 5C16.2697 4.26968 15.9045 3.90451 15.4982 3.6148C14.7566 3.08595 13.9042 2.7329 13.0059 2.58243C12.5137 2.5 11.9973 2.5 10.9645 2.5Z"/>
      </svg>
    )
  }

  if (iconType === 'image') {
    // Image file icon (landscape frame with mountain/sun)
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground">
        <path d="M8 8.5C8 8.77614 7.77614 9 7.5 9C7.22386 9 7 8.77614 7 8.5C7 8.22386 7.22386 8 7.5 8C7.77614 8 8 8.22386 8 8.5Z" fill="currentColor"/>
        <path d="M20.9998 16.1004L17.9497 13.0503C16.6163 11.7169 15.9496 11.0503 15.1212 11.0503C14.2928 11.0503 13.6261 11.7169 12.2928 13.0503L5.34323 20M8 8.5C8 8.77614 7.77614 9 7.5 9C7.22386 9 7 8.77614 7 8.5C7 8.22386 7.22386 8 7.5 8C7.77614 8 8 8.22386 8 8.5ZM10.5 20.5H13.5C17.2712 20.5 19.1569 20.5 20.3284 19.3284C21.5 18.1569 21.5 16.2712 21.5 12.5V11.5C21.5 7.72876 21.5 5.84315 20.3284 4.67157C19.1569 3.5 17.2712 3.5 13.5 3.5H10.5C6.72876 3.5 4.84315 3.5 3.67157 4.67157C2.5 5.84315 2.5 7.72876 2.5 11.5V12.5C2.5 16.2712 2.5 18.1569 3.67157 19.3284C4.84315 20.5 6.72876 20.5 10.5 20.5Z"/>
      </svg>
    )
  }

  // Generic file icon (document with folded corner)
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground">
      <path d="M10.5 2.5C12.1569 2.5 13.5 3.84315 13.5 5.5V6.1C13.5 6.4716 13.5 6.6574 13.5246 6.81287C13.6602 7.66865 14.3313 8.33983 15.1871 8.47538C15.3426 8.5 15.5284 8.5 15.9 8.5H16.5C18.1569 8.5 19.5 9.84315 19.5 11.5M9 16H15M9 12H10M10.9645 2.5H10.6678C8.64635 2.5 7.63561 2.5 6.84835 2.85692C5.96507 3.25736 5.25736 3.96507 4.85692 4.84835C4.5 5.63561 4.5 6.64635 4.5 8.66781V14C4.5 17.2875 4.5 18.9312 5.40796 20.0376C5.57418 20.2401 5.75989 20.4258 5.96243 20.592C7.06878 21.5 8.71252 21.5 12 21.5C15.2875 21.5 16.9312 21.5 18.0376 20.592C18.2401 20.4258 18.4258 20.2401 18.592 20.0376C19.5 18.9312 19.5 17.2875 19.5 14V11.0355C19.5 10.0027 19.5 9.48628 19.4176 8.99414C19.2671 8.09576 18.9141 7.24342 18.3852 6.50177C18.0955 6.09549 17.7303 5.73032 17 5C16.2697 4.26968 15.9045 3.90451 15.4982 3.6148C14.7566 3.08595 13.9042 2.7329 13.0059 2.58243C12.5137 2.5 11.9973 2.5 10.9645 2.5Z"/>
    </svg>
  )
}

// ============================================================================
// Hook for managing inline mention state
// ============================================================================

/** Interface for elements that can be used with useInlineMention */
export interface MentionInputElement {
  getBoundingClientRect: () => DOMRect
  getCaretRect?: () => DOMRect | null
  value: string
  selectionStart: number
}

export interface UseInlineMentionOptions {
  /** Ref to input element (textarea or RichTextInput handle) */
  inputRef: React.RefObject<MentionInputElement | null>
  skills: LoadedSkill[]
  sources: LoadedSource[]
  /** Base path for file search (working directory) */
  basePath?: string
  onSelect: (item: MentionItem) => void
  /** Workspace ID for fully-qualified skill names */
  workspaceId?: string
  /**
   * POO-618 P2-5 — whether the host can open the working-directory badge
   * (the zero-row start face's tail row action). Mirrors the
   * InlineMentionMenu's onOpenWorkingDirectory presence so the hook's
   * `selectableTail` and the menu's rendered face agree on one source.
   */
  canOpenWorkingDirectory?: boolean
}

export interface UseInlineMentionReturn {
  isOpen: boolean
  filter: string
  position: { x: number; y: number }
  sections: MentionSection[]
  /**
   * POO-618 Q6 — the row count AFTER the same `filterSections` pass the menu
   * renders with (same-source filtering). The composer's key router reads
   * THIS instead of the unfiltered sections, so a zero-result `@query` lets
   * Enter/Tab/arrows fall through to send instead of dying on the keys.
   */
  filteredCount: number
  /**
   * POO-618 P2-5 — true while the zero-row start face's tail row
   * (「设置工作目录后可搜文件」) is the menu's one selectable row: menu open,
   * bare start (no filter), no base path, and a badge host. The composer's
   * key router reads `filteredCount > 0 || selectableTail` so Enter/Tab
   * activate the tail (menu-side listener) instead of dying or sending.
   */
  selectableTail: boolean
  handleInputChange: (value: string, cursorPosition: number) => void
  close: () => void
  /**
   * POO-619 COR-04 — the result also carries `triggerStart` (the model index
   * the replaced `@query` token starts at) so the composer can insert the
   * badge through the editor's undo-able execCommand path.
   */
  handleSelect: (item: MentionItem) => { value: string; cursorPosition: number; triggerStart: number }
  /**
   * Select from an EXPLICIT live value/caret instead of this hook's committed
   * snapshot. POO-196 review R-1: the project-asset popover's extra skill/source
   * rows are picked while the ASSET trigger owns the `@`, so this hook never saw
   * those keystrokes and its `atStart`/input snapshot is stale — the old path
   * returned an empty value that wiped the whole composer.
   */
  handleSelectAt: (
    value: string,
    cursorPosition: number,
    item: MentionItem,
  ) => { value: string; cursorPosition: number; triggerStart: number }
}

export function useInlineMention({
  inputRef,
  skills,
  sources,
  basePath,
  onSelect,
  workspaceId,
  canOpenWorkingDirectory,
}: UseInlineMentionOptions): UseInlineMentionReturn {
  const [isOpen, setIsOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  // committedFilter: only updates when IPC returns (or immediately when no IPC needed).
  // Prevents visual jumps — the menu shows all items until results are ready,
  // then applies filter + file results in a single frame.
  const [committedFilter, setCommittedFilter] = React.useState('')
  const [position, setPosition] = React.useState({ x: 0, y: 0 })
  const [atStart, setAtStart] = React.useState(-1)
  const [fileResults, setFileResults] = React.useState<MentionItem[]>([])
  const fileSearchTimeout = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  // Cache of raw IPC file search results for the current menu session.
  // Allows instant client-side filtering when user edits the query (add/delete chars)
  // without waiting for a new IPC round-trip. Cleared when menu closes.
  const fileCache = React.useRef<FileSearchResult[]>([])
  // Store current input state for handleSelect
  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })

  // Cleanup pending timeout on unmount
  React.useEffect(() => {
    return () => {
      if (fileSearchTimeout.current) {
        clearTimeout(fileSearchTimeout.current)
      }
    }
  }, [])

  // Build sections from available data (skills, sources, and file search results)
  const sections = React.useMemo((): MentionSection[] => {
    const result: MentionSection[] = []

    // Skills section
    if (skills.length > 0) {
      result.push({
        id: 'skills',
        label: 'Skills',
        items: skills.map(skill => ({
          id: skill.slug,
          type: 'skill' as const,
          label: skill.metadata.name,
          description: skill.metadata.description,
          skill,
        })),
      })
    }

    // Sources section
    if (sources.length > 0) {
      result.push({
        id: 'sources',
        label: 'Sources',
        items: sources
          .filter(source => source.config.slug && source.config.name)
          .map(source => ({
            id: source.config.slug,
            type: 'source' as const,
            label: source.config.name,
            description: source.config.tagline,
            source,
          })),
      })
    }

    // Files section (from async search results)
    if (fileResults.length > 0) {
      result.push({
        id: 'files',
        label: 'Files',
        items: fileResults,
      })
    }

    return result
  }, [skills, sources, fileResults])

  const handleInputChange = React.useCallback((value: string, cursorPosition: number) => {
    // Store current state for handleSelect
    currentInputRef.current = { value, cursorPosition }

    const textBeforeCursor = value.slice(0, cursorPosition)
    // POO-618 定案 — ONE trigger rule with the project-asset popover: any run
    // of non-whitespace, non-`@` characters. CJK queries match (SHF-07); a
    // space ENDS the query (the regex stops matching, the menu closes — the
    // old Slack-style auto-close branch became dead code and was removed).
    const atMatch = textBeforeCursor.match(INLINE_MENTION_TRIGGER)

    // Check if this is a valid @ mention trigger
    const matchStart = atMatch ? textBeforeCursor.lastIndexOf('@') : -1
    const isValidTrigger = atMatch && isValidMentionTrigger(textBeforeCursor, matchStart)

    if (isValidTrigger) {
      const filterText = atMatch[1] || ''

      setAtStart(matchStart)
      setFilter(filterText)

      // Cache-first file search: if cache has entries from a previous IPC call,
      // filter client-side instantly (no IPC, no debounce). Otherwise fire a
      // debounced IPC to populate the cache. Cache clears when menu closes.
      window.electronAPI.debugLog('[mention] filterText:', filterText, 'basePath:', basePath, 'cacheSize:', fileCache.current.length)
      if (basePath && filterText.length >= 1) {
        if (fileCache.current.length > 0) {
          // Cache exists — filter client-side instantly, no IPC needed
          if (fileSearchTimeout.current) {
            clearTimeout(fileSearchTimeout.current)
            fileSearchTimeout.current = null
          }
          const filtered = filterCacheResults(fileCache.current, filterText)
          window.electronAPI.debugLog('[mention] cache hit:', filtered.length, 'items')
          setFileResults(filtered)
          setCommittedFilter(filterText)
        } else {
          // First search — fire debounced IPC to populate cache
          if (fileSearchTimeout.current) clearTimeout(fileSearchTimeout.current)

          fileSearchTimeout.current = setTimeout(async () => {
            try {
              window.electronAPI.debugLog('[mention] calling IPC searchFiles:', basePath, filterText)
              const results = await window.electronAPI.searchFiles(basePath, filterText)
              window.electronAPI.debugLog('[mention] IPC returned:', results?.length, 'results')
              fileCache.current = results
              const filtered = filterCacheResults(fileCache.current, filterText)
              window.electronAPI.debugLog('[mention] after cache filter:', filtered.length, 'items')
              setFileResults(filtered)
              setCommittedFilter(filterText)
            } catch (err) {
              window.electronAPI.debugLog('[mention] IPC searchFiles error:', String(err))
            }
          }, 150)
        }
      } else {
        window.electronAPI.debugLog('[mention] skipping file search (no basePath or empty filter)')
        if (fileSearchTimeout.current) {
          clearTimeout(fileSearchTimeout.current)
          fileSearchTimeout.current = null
        }
        setFileResults([])
        setCommittedFilter(filterText)
      }

      if (inputRef.current) {
        // Caret anchor: real caret measurement first, container-rect fallback
        // with real computed line-height (shared contract, see
        // composer-float-anchor.ts and viewport-portal.tsx).
        const anchor = resolveComposerFloatAnchor(inputRef.current, textBeforeCursor)
        if (anchor) {
          setPosition(anchor)
        }
      }

      setIsOpen(true)
    } else {
      setIsOpen(false)
      setFilter('')
      setCommittedFilter('')
      setAtStart(-1)
      // Clear file search state and cache when menu closes
      if (fileSearchTimeout.current) {
        clearTimeout(fileSearchTimeout.current)
        fileSearchTimeout.current = null
      }
      setFileResults([])
      fileCache.current = []
    }
  }, [inputRef, basePath])

  const handleSelect = React.useCallback((item: MentionItem): { value: string; cursorPosition: number; triggerStart: number } => {
    let result = ''
    let newCursorPosition = 0

    if (atStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      const inserted = insertMentionText(currentValue, cursorPosition, atStart, item, workspaceId)
      result = inserted.value
      newCursorPosition = inserted.cursorPosition
    }

    onSelect(item)
    setIsOpen(false)
    setCommittedFilter('')
    // Clear file search state and cache to prevent stale results on next open
    if (fileSearchTimeout.current) {
      clearTimeout(fileSearchTimeout.current)
      fileSearchTimeout.current = null
    }
    setFileResults([])
    fileCache.current = []

    return { value: result, cursorPosition: newCursorPosition, triggerStart: atStart }
  }, [onSelect, atStart, workspaceId])

  const close = React.useCallback(() => {
    setIsOpen(false)
    setFilter('')
    setCommittedFilter('')
    setAtStart(-1)
    // Clear file search state and cache to prevent stale results on next open
    if (fileSearchTimeout.current) {
      clearTimeout(fileSearchTimeout.current)
      fileSearchTimeout.current = null
    }
    setFileResults([])
    fileCache.current = []
  }, [])

  const handleSelectAt = React.useCallback((value: string, cursorPosition: number, item: MentionItem): { value: string; cursorPosition: number; triggerStart: number } => {
    // Recompute the trigger from the value the caller passes: this hook's own
    // snapshot is stale whenever another `@` surface owned the caret. When no
    // trigger resolves (the asset trigger accepts characters this menu does
    // not), the mention still inserts AT THE CARET — never a composer reset.
    const textBeforeCursor = value.slice(0, cursorPosition)
    const atMatch = textBeforeCursor.match(INLINE_MENTION_TRIGGER)
    const matchStart = atMatch ? textBeforeCursor.lastIndexOf('@') : -1
    const triggerStart = atMatch && isValidMentionTrigger(textBeforeCursor, matchStart)
      ? matchStart
      : cursorPosition
    const inserted = insertMentionText(value, cursorPosition, triggerStart, item, workspaceId)
    onSelect(item)
    close()
    return { ...inserted, triggerStart }
  }, [onSelect, close, workspaceId])

  // POO-618 Q6: the composer's key router reads the SAME filtered count the
  // menu renders with — one source for "does the menu have rows".
  const filteredCount = React.useMemo(
    () => flattenItems(filterSections(sections, committedFilter)).length,
    [sections, committedFilter],
  )

  // POO-618 P2-5: the zero-row start face's tail row is selectable — same
  // inputs the InlineMentionMenu renders the face from (bare start, badge
  // host), so the composer's key router and the panel never disagree.
  const selectableTail = isOpen && committedFilter === '' && !basePath && !!canOpenWorkingDirectory

  return {
    isOpen,
    filter: committedFilter,
    position,
    sections,
    filteredCount,
    selectableTail,
    handleInputChange,
    close,
    handleSelect,
    handleSelectAt,
  }
}
