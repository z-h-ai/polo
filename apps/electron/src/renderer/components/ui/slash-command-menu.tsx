import * as React from 'react'
import { useTranslation } from "react-i18next"
import { Command as CommandPrimitive } from 'cmdk'
import { Check, Minimize2, NotebookPen } from 'lucide-react'
import { Icon_Folder } from '@polo-ai/ui'
import { cn } from '@/lib/utils'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import {
  buildPromptTemplatesSection,
  matchSlashTrigger,
  type SlashPromptItem,
  type SlashPromptTemplate,
} from './slash-command-menu-utils'

// POO-305 D3: re-exported so existing consumers (and tests) keep one import
// surface for the prompt group's pure pieces.
export {
  buildPromptTemplatesSection,
  matchPromptRow,
  matchSlashTrigger,
  SLASH_TRIGGER_PATTERN,
} from './slash-command-menu-utils'
export type { SlashPromptItem, SlashPromptTemplate } from './slash-command-menu-utils'
import {
  ViewportPortal,
  useCloseOnViewportResize,
  clampFloatLeft,
  clampFloatBottom,
} from '@/components/ui/viewport-portal'
import { resolveComposerFloatAnchor } from '@/components/ui/composer-float-anchor'
import { PERMISSION_MODE_CONFIG, PERMISSION_MODE_ORDER, type PermissionMode } from '@polo-ai/shared/agent/modes'

// ============================================================================
// Types
// ============================================================================

/** POO-134: 'goal' toggles Goal mode; 'goal-end' ends the running Goal (mode menu only). */
export type SlashCommandId = PermissionMode | 'compact' | 'goal' | 'goal-end'

/** Union type for all item types in the slash menu */
export type SlashItemType = 'command' | 'folder'

export interface SlashCommand {
  id: SlashCommandId
  label: string
  /**
   * POO-179: i18n key resolved at render time. `label` stays the English
   * literal so filtering keeps matching it; only the displayed copy is
   * localized.
   */
  labelKey?: string
  description: string
  icon: React.ReactNode
  shortcut?: string
  /** Optional color for the command (hex color string) */
  color?: string
  /** POO-134: disabled items stay visible but cannot be selected */
  disabled?: boolean
}

/** Folder item for the slash menu */
export interface SlashFolderItem {
  id: string
  type: 'folder'
  label: string
  description: string
  path: string
}

/** Section with header for the inline slash menu */
export interface SlashSection {
  id: string
  label: string
  /** POO-179: i18n key resolved at render time (see SlashCommand.labelKey). */
  labelKey?: string
  items: (SlashCommand | SlashFolderItem | SlashPromptItem)[]
}

export interface CommandGroup {
  id: string
  commands: SlashCommand[]
}

// ============================================================================
// Permission Mode Icon Component
// ============================================================================

interface PermissionModeIconProps {
  mode: PermissionMode
  className?: string
}

function PermissionModeIcon({ mode, className }: PermissionModeIconProps) {
  const config = PERMISSION_MODE_CONFIG[mode]
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d={config.svgPath} />
    </svg>
  )
}

// ============================================================================
// Default Commands
// ============================================================================

// Icon size constant
const MENU_ICON_SIZE = 'h-3.5 w-3.5'

// Generate permission mode commands from centralized config
const permissionModeCommands: SlashCommand[] = PERMISSION_MODE_ORDER.map(mode => {
  const config = PERMISSION_MODE_CONFIG[mode]
  return {
    id: mode,
    label: config.displayName,
    description: config.description,
    icon: <PermissionModeIcon mode={mode} className={MENU_ICON_SIZE} />,
  }
})

const compactCommand: SlashCommand = {
  id: 'compact',
  label: 'Compact Context',
  // POO-179: `label` doubles as the search alias; the displayed copy resolves
  // through the key. The description is not rendered by CommandItemContent.
  labelKey: 'commands.compactContext',
  description: 'Summarize conversation context to free up token budget',
  icon: <Minimize2 className={MENU_ICON_SIZE} />,
}

export const DEFAULT_SLASH_COMMANDS: SlashCommand[] = [
  ...permissionModeCommands,
  compactCommand,
]

export const DEFAULT_SLASH_COMMAND_GROUPS: CommandGroup[] = [
  { id: 'modes', commands: permissionModeCommands },
]

// ============================================================================
// Shared Styles
// ============================================================================

const MENU_CONTAINER_STYLE = 'min-w-[200px] overflow-hidden rounded-[8px] bg-background text-foreground shadow-modal-small'
const MENU_LIST_STYLE = 'max-h-[260px] overflow-y-auto py-1'
const MENU_ITEM_STYLE = 'flex cursor-pointer select-none items-center gap-2 rounded-[6px] mx-1 px-2 py-1.5 text-[14px]'
const MENU_ITEM_SELECTED = 'bg-foreground/5'
const MENU_SECTION_HEADER = 'px-3 py-1.5 mb-0.5 text-[14px] font-medium text-muted-foreground border-b border-foreground/5'

// POO-397 规则 05 — the INLINE `/` panel only (the button-triggered
// SlashCommandMenu keeps its own sizing): width clamps to [440, 480], the
// list grows to ~360. Built-in grouping/order/filter rules untouched.
const INLINE_MENU_MIN_WIDTH = 440
const INLINE_MENU_MAX_WIDTH = 480
const INLINE_MENU_LIST_MAX_HEIGHT = 360
const INLINE_MENU_LIST_STYLE = 'max-h-[360px] overflow-y-auto py-1'

// ============================================================================
// Shared: Filter utilities
// ============================================================================

function filterCommands(commands: SlashCommand[], filter: string): SlashCommand[] {
  if (!filter) return commands
  const lowerFilter = filter.toLowerCase()
  return commands.filter(
    cmd =>
      cmd.label.toLowerCase().includes(lowerFilter) ||
      cmd.id.toLowerCase().includes(lowerFilter)
  )
}

/** Check if an item is a folder */
function isFolder(item: SlashCommand | SlashFolderItem | SlashPromptItem): item is SlashFolderItem {
  return 'type' in item && item.type === 'folder'
}

/** POO-305 D3: check if an item is a project prompt row */
function isPrompt(item: SlashCommand | SlashFolderItem | SlashPromptItem): item is SlashPromptItem {
  return 'type' in item && item.type === 'prompt'
}

/** Filter sections by label/id, keeping sections grouped. P3-17: prompt rows
 * rank by MATCH TIER through the same tier-sorted matcher the 「+」 second
 * layer uses (CMD-11) — the `/` panel used to keep the raw directory order;
 * built-in commands/folders keep the substring rule and their order. */
function filterSections(sections: SlashSection[], filter: string): SlashSection[] {
  if (!filter) return sections
  const lowerFilter = filter.toLowerCase()

  return sections
    .map(section => {
      const prompts = section.items.filter(isPrompt)
      const others = section.items.filter((item): item is SlashCommand | SlashFolderItem => !isPrompt(item))
      const keptPrompts = prompts.length > 0
        ? filterBySearchQuery(prompts, filter, item => ({ name: item.name, description: item.description }))
        : []
      const keptOthers = others.filter(item =>
        item.label.toLowerCase().includes(lowerFilter) ||
        item.id.toLowerCase().includes(lowerFilter) ||
        item.description?.toLowerCase().includes(lowerFilter)
      )
      return { ...section, items: [...keptOthers, ...keptPrompts] }
    })
    .filter(section => section.items.length > 0)
}

/** Flatten sections into a single array of items */
function flattenSections(sections: SlashSection[]): (SlashCommand | SlashFolderItem | SlashPromptItem)[] {
  return sections.flatMap(section => section.items)
}

// ============================================================================
// Shared: Command Item Content
// ============================================================================

const MODE_COMMAND_IDS = new Set<string>(['safe', 'ask', 'allow-all'])

function CommandItemContent({ command, isActive }: { command: SlashCommand; isActive: boolean }) {
  const { t } = useTranslation()
  // POO-179: explicit key first, then the existing mode-command mapping; the
  // English literal remains the fallback so search values are untouched.
  const label = command.labelKey
    ? t(command.labelKey, command.label)
    : MODE_COMMAND_IDS.has(command.id)
      ? t(`mode.${command.id}`, command.label)
      : command.label
  return (
    <>
      <div className="shrink-0 text-muted-foreground">{command.icon}</div>
      <div className="flex-1 min-w-0">{label}</div>
      {isActive && (
        <div className="shrink-0 h-4 w-4 rounded-full bg-current flex items-center justify-center">
          <Check className="h-2.5 w-2.5 text-white dark:text-black" strokeWidth={3} />
        </div>
      )}
    </>
  )
}

// ============================================================================
// SlashCommandMenu Component (Button-triggered popup)
// ============================================================================

export interface SlashCommandMenuProps {
  /** Flat list of commands (use this OR commandGroups, not both) */
  commands?: SlashCommand[]
  /** Grouped commands with separators between groups */
  commandGroups?: CommandGroup[]
  activeCommands?: SlashCommandId[]
  onSelect: (commandId: SlashCommandId) => void
  showFilter?: boolean
  filterPlaceholder?: string
  className?: string
}

export function SlashCommandMenu({
  commands,
  commandGroups,
  activeCommands = [],
  onSelect,
  showFilter = false,
  filterPlaceholder,
  className,
}: SlashCommandMenuProps) {
  const { t } = useTranslation()
  const effectiveFilterPlaceholder = filterPlaceholder ?? t("commands.searchCommands")
  const [filter, setFilter] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)

  // If groups provided, filter within each group; otherwise use flat commands
  const filteredGroups = React.useMemo(() => {
    if (commandGroups) {
      return commandGroups.map(group => ({
        ...group,
        commands: filterCommands(group.commands, filter),
      })).filter(group => group.commands.length > 0)
    }
    return null
  }, [commandGroups, filter])

  const filteredCommands = React.useMemo(() => {
    if (commands && !commandGroups) {
      return filterCommands(commands, filter)
    }
    return null
  }, [commands, commandGroups, filter])

  // Get all commands for defaultValue calculation
  const allFilteredCommands = filteredGroups
    ? filteredGroups.flatMap(g => g.commands)
    : (filteredCommands ?? [])

  // Default to the first active command, or first command if none active
  const defaultValue = activeCommands[0] ?? allFilteredCommands[0]?.id

  React.useEffect(() => {
    // Don't auto-focus the filter on touch devices — it pulls up the virtual keyboard
    const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0
    if (showFilter && inputRef.current && !isTouchDevice) {
      inputRef.current.focus()
    }
  }, [showFilter])

  if (allFilteredCommands.length === 0 && !showFilter) return null

  // Render a single command item
  const renderCommandItem = (cmd: SlashCommand) => {
    const isActive = activeCommands.includes(cmd.id)
    return (
      <CommandPrimitive.Item
        key={cmd.id}
        value={cmd.id}
        disabled={cmd.disabled}
        onSelect={() => {
          // cmdk suppresses select for disabled items, but guard anyway
          if (cmd.disabled) return
          onSelect(cmd.id)
        }}
        data-tutorial={`permission-mode-${cmd.id}`}
        className={cn(
          MENU_ITEM_STYLE,
          'outline-none',
          'data-[selected=true]:bg-foreground/5',
          cmd.disabled && 'cursor-default opacity-40'
        )}
      >
        <CommandItemContent command={cmd} isActive={isActive} />
      </CommandPrimitive.Item>
    )
  }

  return (
    <CommandPrimitive
      className={cn(MENU_CONTAINER_STYLE, className)}
      shouldFilter={false}
      defaultValue={defaultValue}
    >
      {showFilter && (
        <div className="border-b border-border/50 px-3 py-2">
          <CommandPrimitive.Input
            ref={inputRef}
            value={filter}
            onValueChange={setFilter}
            placeholder={effectiveFilterPlaceholder}
            className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
      )}
      <CommandPrimitive.List className={MENU_LIST_STYLE}>
        {allFilteredCommands.length === 0 ? (
          <CommandPrimitive.Empty className="py-4 text-center text-sm text-muted-foreground">
            {t('commands.noCommandsFound')}
          </CommandPrimitive.Empty>
        ) : filteredGroups ? (
          // Group-based rendering with smart separators
          filteredGroups.map((group, groupIndex) => (
            <React.Fragment key={group.id}>
              {group.commands.map(renderCommandItem)}
              {/* Separator: only show if there's another group after this one */}
              {groupIndex < filteredGroups.length - 1 && (
                <div className="h-px bg-border/50 my-1 mx-2" />
              )}
            </React.Fragment>
          ))
        ) : (
          // Flat list rendering
          filteredCommands?.map(renderCommandItem)
        )}
      </CommandPrimitive.List>
    </CommandPrimitive>
  )
}

// ============================================================================
// InlineSlashCommand - Autocomplete that follows cursor
// ============================================================================

export interface InlineSlashCommandProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sections: SlashSection[]
  activeCommands?: SlashCommandId[]
  onSelectCommand: (commandId: SlashCommandId) => void
  onSelectFolder: (path: string) => void
  /** POO-305 D3: picking a prompt row inserts `/名称 ` at the body start. */
  onSelectPrompt?: (name: string) => void
  filter?: string
  position: { x: number; y: number }
  className?: string
}

export function InlineSlashCommand({
  open,
  onOpenChange,
  sections,
  activeCommands = [],
  onSelectCommand,
  onSelectFolder,
  onSelectPrompt,
  filter = '',
  position,
  className,
}: InlineSlashCommandProps) {
  const menuRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const filteredSections = filterSections(sections, filter)
  const flatItems = flattenSections(filteredSections)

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

  // Handle item selection
  const handleSelect = React.useCallback((item: SlashCommand | SlashFolderItem | SlashPromptItem) => {
    if (isFolder(item)) {
      onSelectFolder(item.path)
    } else if (isPrompt(item)) {
      onSelectPrompt?.(item.name)
    } else {
      onSelectCommand(item.id)
    }
    onOpenChange(false)
  }, [onSelectCommand, onSelectFolder, onSelectPrompt, onOpenChange])

  // Keyboard navigation
  // Don't attach listener when no items - allows Enter to propagate to input handler
  React.useEffect(() => {
    if (!open || flatItems.length === 0) return

    const handleKeyDown = (e: KeyboardEvent) => {
      // R-AT: IME composition keys belong to the input method (see mention-menu).
      if (e.isComposing) return
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setSelectedIndex(prev => (prev < flatItems.length - 1 ? prev + 1 : 0))
          break
        case 'ArrowUp':
          e.preventDefault()
          setSelectedIndex(prev => (prev > 0 ? prev - 1 : flatItems.length - 1))
          break
        case 'Enter':
        case 'Tab':
          e.preventDefault()
          if (flatItems[selectedIndex]) {
            handleSelect(flatItems[selectedIndex])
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
  }, [open, flatItems, selectedIndex, handleSelect, onOpenChange])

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

  // R-AT: viewport clamps + body portal — the panel's backdrop-filter makes
  // the panel a fixed containing block, so viewport coordinates require the
  // float to live outside the panel subtree. The resize guard must register
  // unconditionally (rules of hooks); it self-gates on `open`.
  useCloseOnViewportResize(open, () => onOpenChange(false))

  // Hide if no results or not open
  if (!open || flatItems.length === 0) return null

  const bottomPosition = clampFloatBottom(position.y, INLINE_MENU_LIST_MAX_HEIGHT)
  const leftPosition = clampFloatLeft(position.x, INLINE_MENU_MIN_WIDTH)

  // Track current item index across all sections
  let currentItemIndex = 0

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-inline-menu
        className={cn('fixed z-dropdown', MENU_CONTAINER_STYLE, className)}
        style={{ left: leftPosition, bottom: bottomPosition, minWidth: INLINE_MENU_MIN_WIDTH, maxWidth: INLINE_MENU_MAX_WIDTH }}
      >
      <div ref={listRef} className={INLINE_MENU_LIST_STYLE}>
        {filteredSections.map((section, sectionIndex) => (
          <React.Fragment key={section.id}>
            {/* Section header */}
            <div className={MENU_SECTION_HEADER}>
              {section.labelKey ? t(section.labelKey, section.label) : section.label}
            </div>

            {/* Section items */}
            {section.items.map((item) => {
              const itemIndex = currentItemIndex++
              const isSelected = itemIndex === selectedIndex

              if (isPrompt(item)) {
                // POO-305 D3 (CMD-04): prompt rows show the name and the
                // description, name first. POO-397 规则 05: two-line layout —
                // name on line one (truncated), description on line two (one
                // line, truncated). Icon / data-selected / keyboard behavior
                // unchanged.
                return (
                  <div
                    key={`${section.id}-${item.id}`}
                    data-selected={isSelected}
                    onClick={() => handleSelect(item)}
                    onMouseEnter={() => setSelectedIndex(itemIndex)}
                    className={cn(
                      MENU_ITEM_STYLE,
                      isSelected && MENU_ITEM_SELECTED
                    )}
                  >
                    <div className="shrink-0 text-muted-foreground">
                      <NotebookPen className={MENU_ICON_SIZE} strokeWidth={1.75} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="truncate">{item.name}</div>
                      <div className="truncate text-[13px] leading-[1.4] text-muted-foreground">{item.description}</div>
                    </div>
                  </div>
                )
              }

              if (isFolder(item)) {
                // Folder item - single line with path
                return (
                  <div
                    key={`${section.id}-${item.id}`}
                    data-selected={isSelected}
                    onClick={() => handleSelect(item)}
                    onMouseEnter={() => setSelectedIndex(itemIndex)}
                    className={cn(
                      MENU_ITEM_STYLE,
                      isSelected && MENU_ITEM_SELECTED
                    )}
                  >
                    <div className="shrink-0 text-muted-foreground">
                      <Icon_Folder className={MENU_ICON_SIZE} strokeWidth={1.75} />
                    </div>
                    <div className="flex-1 min-w-0 truncate">
                      <span>{item.label}</span>
                      <span className="text-muted-foreground ml-1.5">{item.description}</span>
                    </div>
                  </div>
                )
              } else {
                // Command item
                const isActive = activeCommands.includes(item.id)
                return (
                  <div
                    key={item.id}
                    data-selected={isSelected}
                    onClick={() => handleSelect(item)}
                    onMouseEnter={() => setSelectedIndex(itemIndex)}
                    className={cn(
                      MENU_ITEM_STYLE,
                      isSelected && MENU_ITEM_SELECTED
                    )}
                  >
                    <CommandItemContent command={item} isActive={isActive} />
                  </div>
                )
              }
            })}

          </React.Fragment>
        ))}
      </div>
      {/* Always-visible footer hint for @ mentions */}
      <div className="h-px bg-border/50 mx-2" />
      <div className="px-3 py-2.5 select-none text-xs text-muted-foreground">
        {t('commands.useAtMentionHint')}
      </div>
      </div>
    </ViewportPortal>
  )
}

// ============================================================================
// Hook for managing inline slash command state
// ============================================================================

/** Interface for elements that can be used with useInlineSlashCommand */
export interface SlashCommandInputElement {
  getBoundingClientRect: () => DOMRect
  getCaretRect?: () => DOMRect | null
  value: string
  selectionStart: number
}

/**
 * Format path for display, shortening home directory
 */
function formatPathForDisplay(path: string, homeDir?: string): string {
  if (homeDir && path.startsWith(homeDir)) {
    return '~' + path.slice(homeDir.length)
  }
  return path
}

/**
 * Get folder name from path
 */
function getFolderName(path: string): string {
  return path.split('/').pop() || path
}

export interface UseInlineSlashCommandOptions {
  /** Ref to input element (textarea or RichTextInput handle) */
  inputRef: React.RefObject<SlashCommandInputElement | null>
  onSelectCommand: (commandId: SlashCommandId) => void
  onSelectFolder: (path: string) => void
  activeCommands?: SlashCommandId[]
  recentFolders?: string[]
  homeDir?: string
  /** POO-305 D3: the project's prompts — appends the 「常用提示词」 group. */
  promptTemplates?: ReadonlyArray<SlashPromptTemplate>
}

export interface UseInlineSlashCommandReturn {
  isOpen: boolean
  filter: string
  position: { x: number; y: number }
  sections: SlashSection[]
  handleInputChange: (value: string, cursorPosition: number) => void
  close: () => void
  activeCommands: SlashCommandId[]
  handleSelectCommand: (commandId: SlashCommandId) => string
  handleSelectFolder: (path: string) => string
  /** POO-305 D3: strips the typed `/filter` token and returns the remainder. */
  handleSelectPrompt: (name: string) => string
}

export function useInlineSlashCommand({
  inputRef,
  onSelectCommand,
  onSelectFolder,
  activeCommands = [],
  recentFolders = [],
  homeDir,
  promptTemplates,
}: UseInlineSlashCommandOptions): UseInlineSlashCommandReturn {
  const [isOpen, setIsOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [position, setPosition] = React.useState({ x: 0, y: 0 })
  const [slashStart, setSlashStart] = React.useState(-1)
  // Store current input state for handleSelect
  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })

  // Build sections from commands and folders
  const sections = React.useMemo((): SlashSection[] => {
    const result: SlashSection[] = []

    // Modes section
    result.push({
      id: 'modes',
      label: 'Modes',
      labelKey: 'commands.sectionModes',
      items: permissionModeCommands,
    })

    // Commands section
    result.push({
      id: 'commands',
      label: 'Commands',
      labelKey: 'commands.sectionCommands',
      items: [compactCommand],
    })

    // POO-305 D3 (CMD-04): built-ins first (no title change), then the
    // project's prompt group — only when the project actually has prompts
    // (an empty or unavailable directory renders no group, D1).
    if (promptTemplates && promptTemplates.length > 0) {
      result.push(buildPromptTemplatesSection(promptTemplates))
    }

    // Recent folders section - sorted alphabetically by folder name, show all
    if (recentFolders.length > 0) {
      const sortedFolders = [...recentFolders]
        .sort((a, b) => {
          const nameA = getFolderName(a).toLowerCase()
          const nameB = getFolderName(b).toLowerCase()
          return nameA.localeCompare(nameB)
        })

      result.push({
        id: 'folders',
        label: 'Recent Working Directories',
        labelKey: 'commands.recentWorkingDirectories',
        items: sortedFolders.map(path => ({
          id: path,
          type: 'folder' as const,
          label: getFolderName(path),
          description: formatPathForDisplay(path, homeDir),
          path,
        })),
      })
    }

    return result
  }, [recentFolders, homeDir, promptTemplates])

  const handleInputChange = React.useCallback((value: string, cursorPosition: number) => {
    // Store current state for handleSelect
    currentInputRef.current = { value, cursorPosition }

    const textBeforeCursor = value.slice(0, cursorPosition)
    // POO-305 D3: the trigger recognizes Han characters and `-` (`/整` opens).
    const slashFilter = matchSlashTrigger(textBeforeCursor)
    const slashMatch = slashFilter !== null

    // Only show menu if we have sections with items
    const hasItems = sections.some(s => s.items.length > 0)

    if (slashMatch && hasItems) {
      const filterText = slashFilter
      // Check if there are any filtered results before opening menu
      // This ensures Enter key works normally when no matches exist
      const filteredSections = filterSections(sections, filterText)
      const hasFilteredItems = filteredSections.some(s => s.items.length > 0)

      if (!hasFilteredItems) {
        // No results after filtering - close menu to allow normal Enter handling
        setIsOpen(false)
        setFilter('')
        setSlashStart(-1)
        return
      }

      const matchStart = textBeforeCursor.lastIndexOf('/')
      setSlashStart(matchStart)
      setFilter(filterText)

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
      setSlashStart(-1)
    }
  }, [inputRef, sections])

  const handleSelectCommand = React.useCallback((commandId: SlashCommandId): string => {
    // Capture values BEFORE any state changes to avoid race conditions
    let result = ''
    if (slashStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      const before = currentValue.slice(0, slashStart)
      const after = currentValue.slice(cursorPosition)
      result = (before + after).trim()
    }

    // Now safe to trigger state changes
    onSelectCommand(commandId)
    setIsOpen(false)

    return result
  }, [onSelectCommand, slashStart])

  const handleSelectFolder = React.useCallback((path: string): string => {
    // Capture values BEFORE any state changes to avoid race conditions
    // Folder selection directly changes working directory, doesn't insert text
    let result = ''
    if (slashStart >= 0) {
      const { value: currentValue, cursorPosition } = currentInputRef.current
      const before = currentValue.slice(0, slashStart)
      const after = currentValue.slice(cursorPosition)
      // Just remove the /command text, no badge insertion
      result = (before + after).trim()
    }

    // Trigger working directory change
    onSelectFolder(path)
    setIsOpen(false)

    return result
  }, [onSelectFolder, slashStart])

  // POO-305 D3 (CMD-04): picking a prompt strips the typed `/filter` token;
  // the caller inserts `/名称 ` at the START of the remainder and places the
  // caret after it. No semantic action fires from the hook — the insertion
  // IS the application, and it needs the cleaned text, so it lives in the
  // composer (FreeFormInput), unlike the built-ins' hook-level callbacks.
  // POO-305 D4: the 「+」 menu picks through the SAME function.
  // P3-15: the strip range re-derives from the LIVE input at pick time —
  // whatever `/token` the caret sits on right now is the 键入段 and comes
  // out. The old code trusted the hook's stale `slashStart`, so a 「+」 pick
  // after a dismissed `/` panel (or an earlier filter session) left residue
  // like `/发布检查清单 /整理` in the body. When the live caret does NOT sit
  // on an open trigger (the `/` panel is open but the caret moved away), the
  // panel's own slashStart strip still applies — that path keeps its exact
  // previous behavior.
  const handleSelectPrompt = React.useCallback((_name: string): string => {
    const element = inputRef.current
    const currentValue = element?.value ?? currentInputRef.current.value
    const cursorPosition = element ? element.selectionStart : currentInputRef.current.cursorPosition
    let result = currentValue
    const beforeCaret = currentValue.slice(0, cursorPosition)
    if (matchSlashTrigger(beforeCaret) !== null) {
      const tokenStart = beforeCaret.lastIndexOf('/')
      result = (currentValue.slice(0, tokenStart) + currentValue.slice(cursorPosition)).trim()
    } else if (slashStart >= 0) {
      const before = currentValue.slice(0, slashStart)
      const after = currentValue.slice(cursorPosition)
      result = (before + after).trim()
    }

    setIsOpen(false)
    return result
  }, [inputRef, slashStart])

  const close = React.useCallback(() => {
    setIsOpen(false)
    setFilter('')
    setSlashStart(-1)
  }, [])

  return {
    isOpen,
    filter,
    position,
    sections,
    handleInputChange,
    close,
    activeCommands,
    handleSelectCommand,
    handleSelectFolder,
    handleSelectPrompt,
  }
}
