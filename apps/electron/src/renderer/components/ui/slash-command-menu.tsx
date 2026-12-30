import * as React from 'react'
import { useTranslation } from "react-i18next"
import { Command as CommandPrimitive } from 'cmdk'
import { Check, Minimize2, NotebookPen } from 'lucide-react'
import { Icon_Folder } from '@polo-ai/ui'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { cn } from '@/lib/utils'
import { filterBySearchQuery } from '@polo-ai/shared/search'
import { usePinyinMatcherRefresh } from '@/hooks/usePinyinMatcherRefresh'
import { usePinyinLandingRerun } from '@/hooks/usePinyinLandingRerun'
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
import { PERMISSION_MODE_CONFIG, type PermissionMode } from '@polo-ai/shared/agent/modes'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import { composerSkillMentionItem } from '@/components/ui/skill-mention-menu'
import { insertMentionText } from '@/components/ui/mention-menu'
import { clampComposerPanelWidth } from '@/components/ui/composer-panel-geometry'
import {
  FLAT_FOOTER_RESERVE,
  FLAT_LIST_MAX_HEIGHT,
  FlatFooter,
  FlatPanel,
  FlatSkillIcon,
  flatBottomAbove,
  flatLeftAligned,
  flatListMaxHeight,
  skillSourceTagKey,
  type FlatSection,
} from '@/components/ui/flat-panel'

// ============================================================================
// Types
// ============================================================================

/** POO-134: 'goal' toggles Goal mode; 'goal-end' ends the running Goal (mode menu only). */
export type SlashCommandId = PermissionMode | 'compact' | 'goal' | 'goal-end'

/** Union type for all item types in the slash menu */
export type SlashItemType = 'command' | 'folder' | 'skill'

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

/** POO-402 U4: skill item for the `/` panel's skills group — a thin wrapper
 * carrying the callable skill the pick routes through `onSelectSkill`. */
export interface SlashSkillItem {
  id: string
  type: 'skill'
  skill: ProjectCallableSkill
}

/** Section with header for the inline slash menu */
export interface SlashSection {
  id: string
  label: string
  /** POO-179: i18n key resolved at render time (see SlashCommand.labelKey). */
  labelKey?: string
  items: (SlashCommand | SlashFolderItem | SlashPromptItem | SlashSkillItem)[]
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
// (POO-565: PERMISSION_MODE_ORDER is gone — the two base modes come from the config keys.)
const permissionModeCommands: SlashCommand[] = (Object.keys(PERMISSION_MODE_CONFIG) as PermissionMode[]).map(mode => {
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

const MENU_CONTAINER_STYLE = 'min-w-[200px] overflow-hidden rounded-lg bg-background text-foreground shadow-modal-small'
const MENU_LIST_STYLE = 'max-h-[260px] overflow-y-auto py-1'
const MENU_ITEM_STYLE = 'flex cursor-pointer select-none items-center gap-2 rounded-md mx-1 px-2 py-1.5 text-[14px]'

// POO-397 规则 05 → POO-402 U4: the flat `/` panel follows the composer card
// (rule 12/14) via clampComposerPanelWidth; these constants now serve only the
// FALLBACK anchor (no card rect — markup tests / unwired hosts) where the old
// caret-anchored sizing is kept verbatim.
const INLINE_MENU_MIN_WIDTH = 440
const INLINE_MENU_MAX_WIDTH = 480
const INLINE_MENU_LIST_MAX_HEIGHT = 360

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
function isPrompt(item: SlashCommand | SlashFolderItem | SlashPromptItem | SlashSkillItem): item is SlashPromptItem {
  return 'type' in item && item.type === 'prompt'
}

/** POO-402 U4: check if an item is a callable-skill row */
function isSkill(item: SlashCommand | SlashFolderItem | SlashPromptItem | SlashSkillItem): item is SlashSkillItem {
  return 'type' in item && item.type === 'skill'
}

/** Filter sections by label/id, keeping sections grouped. P3-17: prompt rows
 * rank by MATCH TIER through the same tier-sorted matcher the 「+」 second
 * layer uses (CMD-11) — the `/` panel used to keep the raw directory order;
 * built-in commands/folders keep the substring rule and their order.
 * POO-402 U4: skill rows screen through the SAME pinyin matcher as the `$`
 * panel (rule 15: 输入词后各组一起筛，技能用与 `$` 相同的匹配器). */
function filterSections(sections: SlashSection[], filter: string): SlashSection[] {
  if (!filter) return sections
  const lowerFilter = filter.toLowerCase()

  return sections
    .map(section => {
      const prompts = section.items.filter(isPrompt)
      const skills = section.items.filter(isSkill)
      const others = section.items.filter((item): item is SlashCommand | SlashFolderItem => !isPrompt(item) && !isSkill(item))
      const keptPrompts = prompts.length > 0
        ? filterBySearchQuery(prompts, filter, item => ({ name: item.name, description: item.description }))
        : []
      const keptSkills = skills.length > 0
        ? filterBySearchQuery(skills, filter, item => ({ name: item.skill.name, description: item.skill.description }))
        : []
      const keptOthers = others.filter(item =>
        item.label.toLowerCase().includes(lowerFilter) ||
        item.id.toLowerCase().includes(lowerFilter) ||
        item.description?.toLowerCase().includes(lowerFilter)
      )
      return { ...section, items: [...keptOthers, ...keptPrompts, ...keptSkills] }
    })
    .filter(section => section.items.length > 0)
}

/** Flatten sections into a single array of items */
function flattenSections(sections: SlashSection[]): (SlashCommand | SlashFolderItem | SlashPromptItem | SlashSkillItem)[] {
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
  /** POO-402 U4 (rule 16): picking a skill row replaces the `/filter` with
   * the `[skill:slug] ` mention through the host's handler. */
  onSelectSkill?: (skill: ProjectCallableSkill) => void
  filter?: string
  position: { x: number; y: number }
  /** POO-402 规则 12 — the composer card (FreeFormInput's containerRef): the
   * panel pins to its top edge and matches its width. Only a MISSING element
   * (no ref / unmounted) falls back to the caret anchor; a zero-size rect
   * still takes the card path, with the width falling back to composerWidth. */
  composerRef?: React.RefObject<HTMLElement | null>
  /** POO-397 规则 01 — the composer container's live width; the card-anchored
   * path falls back to it when the card rect is unmeasurable (markup). */
  composerWidth?: number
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
  onSelectSkill,
  filter = '',
  position,
  composerRef,
  composerWidth,
  className,
}: InlineSlashCommandProps) {
  const menuRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  // POO-449 U2: the caret panel portals to body (ViewportPortal) — the
  // surface owner closes it through the host's own open contract.
  useRegisterBodyLayer(open, () => onOpenChange(false), 'SlashCommandMenu')
  // POO-414 review fix: fallback preload retry while the panel is open; the
  // internal bump re-renders and filterSections recomputes with the pinyin
  // tiers once the module lands mid-typing.
  usePinyinMatcherRefresh(open || filter !== '')
  const filteredSections = filterSections(sections, filter)
  const flatItems = flattenSections(filteredSections)
  // POO-402 U4 (rule 12): card-anchored position, measured per open + filter
  // flip (the footer's presence changes the list's height reserve).
  const [cardPos, setCardPos] = React.useState<{ left: number; bottom: number; width: number; listMax: number } | null>(null)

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
  const handleSelect = React.useCallback((item: SlashCommand | SlashFolderItem | SlashPromptItem | SlashSkillItem) => {
    if (isSkill(item)) {
      onSelectSkill?.(item.skill)
    } else if (isFolder(item)) {
      onSelectFolder(item.path)
    } else if (isPrompt(item)) {
      onSelectPrompt?.(item.name)
    } else {
      onSelectCommand(item.id)
    }
    onOpenChange(false)
  }, [onSelectCommand, onSelectFolder, onSelectPrompt, onSelectSkill, onOpenChange])

  // Card-following geometry (rule 12, same set as the 「+」/`$` panels); the
  // footer hint exists only without a filter word, so the height reserve
  // flips with it.
  React.useLayoutEffect(() => {
    if (!open) {
      setCardPos(null)
      return
    }
    const rect = composerRef?.current?.getBoundingClientRect()
    if (!rect) return
    // markup 环境的卡片 rect 可能是 0 宽（无布局）——与「+」/`$` 面板同一
    // 回退：用宿主量的 composerWidth，再退到安全默认 480。
    const width = clampComposerPanelWidth(rect.width > 0 ? rect.width : composerWidth)
    const reserve = filter === '' ? FLAT_FOOTER_RESERVE : 0
    setCardPos({
      left: flatLeftAligned(rect.left, width),
      bottom: flatBottomAbove(rect.top),
      width,
      listMax: Math.min(FLAT_LIST_MAX_HEIGHT, flatListMaxHeight(rect.top, reserve)),
    })
  }, [open, composerRef, composerWidth, filter])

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
          // POO-618 Q5 (useFlatPanelKeyboard L4 同款): modifier combos belong
          // to app/system shortcuts (⌘Enter sends) — never a row pick, and
          // the composer's released ⌘Enter must not be swallowed here.
          if (e.metaKey || e.ctrlKey || e.altKey) return
          // POO-619 r2 (mention/label 同款): Shift+Enter inserts a newline in
          // the draft — never a row pick.
          if (e.shiftKey) return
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

  // POO-402 U4: the panel body is the shared flat panel — 组标题沿用现有
  // labelKey（FlatPanel 只在多组时显示标题），行 = 图标 + 名称 + 描述（C4
  // 单行式，替换 POO-397 的两行式提示词行），模式行的当前对勾挪到 trailing。
  const flatSections: FlatSection[] = filteredSections.map(section => ({
    id: section.id,
    title: section.labelKey ? t(section.labelKey, section.label) : section.label,
    rows: section.items.map((item) => {
      if (isSkill(item)) {
        const tagKey = skillSourceTagKey(item.skill.source)
        return {
          kind: 'item' as const,
          id: `skill:${item.skill.slug}`,
          testid: 'slash-skill-row',
          icon: <FlatSkillIcon icon={item.skill.icon} />,
          name: item.skill.name,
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
          description: item.skill.description || undefined,
          title: item.skill.description ? `${item.skill.name} — ${item.skill.description}` : item.skill.name,
          run: () => handleSelect(item),
        }
      }
      if (isFolder(item)) {
        return {
          kind: 'item' as const,
          id: `folder:${item.id}`,
          icon: <Icon_Folder className={MENU_ICON_SIZE} strokeWidth={1.75} />,
          name: item.label,
          description: item.description,
          run: () => handleSelect(item),
        }
      }
      if (isPrompt(item)) {
        return {
          kind: 'item' as const,
          id: `prompt:${item.id}`,
          testid: 'prompt-picker-row',
          icon: <NotebookPen className="h-4 w-4" aria-hidden="true" />,
          name: item.name,
          description: item.description,
          title: item.description ? `${item.name} — ${item.description}` : item.name,
          run: () => handleSelect(item),
        }
      }
      const isActive = activeCommands.includes(item.id)
      const label = item.labelKey
        ? t(item.labelKey, item.label)
        : MODE_COMMAND_IDS.has(item.id)
          ? t(`mode.${item.id}`, item.label)
          : item.label
      return {
        kind: 'item' as const,
        id: `cmd:${item.id}`,
        icon: item.icon,
        name: label,
        trailing: isActive
          ? (
              <span className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-current">
                <Check className="h-2.5 w-2.5 text-white dark:text-black" strokeWidth={3} />
              </span>
            )
          : undefined,
        run: () => handleSelect(item),
      }
    }),
  }))

  // 有卡片 rect → 跟随输入框（规则 12）；拿不到 → 维持贴光标的现状锚点
  // （markup 测试 / 未接线宿主），宽度仍是 [440, 480] 的回退。
  const style = cardPos
    ? { left: cardPos.left, bottom: cardPos.bottom, width: cardPos.width }
    : {
        left: clampFloatLeft(position.x, INLINE_MENU_MIN_WIDTH),
        bottom: clampFloatBottom(position.y, INLINE_MENU_LIST_MAX_HEIGHT),
        minWidth: INLINE_MENU_MIN_WIDTH,
        maxWidth: INLINE_MENU_MAX_WIDTH,
      }

  return (
    <ViewportPortal>
      <div
        ref={menuRef}
        data-inline-menu
        className={cn('fixed z-dropdown', className)}
        style={style}
      >
        <FlatPanel
          listRef={listRef}
          sections={flatSections}
          selectedIndex={selectedIndex}
          onHoverIndex={setSelectedIndex}
          // C3（规则 17）：没有筛选词时同一行底部提示；有筛选词时收起。
          footer={filter === '' ? <FlatFooter /> : undefined}
          listMaxHeight={cardPos
            ? cardPos.listMax
            : flatListMaxHeight(position.y, filter === '' ? FLAT_FOOTER_RESERVE : 0)}
        />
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
  /** POO-414 review: what the editor draws RIGHT NOW (DOM text + caret) —
   * during IME composition `value`/`selectionStart` still hold the last
   * COMMITTED frame, so readers that must see composing text prefer this.
   * Present on the real RichTextInputHandle; plain fixtures may omit it. */
  getRenderedInput?: () => { value: string; selectionStart: number }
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
  /** POO-402 U4 (rule 15): the project's callable skills — appends the
   * 「技能」 group AFTER 最近工作目录. Empty `/` lists ALL of them; a filter
   * screens them through the `$` panel's pinyin matcher. No directory or an
   * empty one renders no group (the section drops out). */
  skills?: ProjectCallableSkill[]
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
  /** POO-402 U4 (rule 16): replaces the `/filter` token with the
   * `[skill:slug] ` mention at the trigger position (the SHARED
   * insertMentionText path, same as the `$` panel).
   * POO-619 COR-04: `triggerStart` rides along so the composer can insert
   * the badge through the editor's undo-able execCommand path (with no
   * active trigger it is -1 and the value must not be written back). */
  handleSelectSkill: (skill: ProjectCallableSkill) => { value: string; cursorPosition: number; triggerStart: number }
}

export function useInlineSlashCommand({
  inputRef,
  onSelectCommand,
  onSelectFolder,
  activeCommands = [],
  recentFolders = [],
  homeDir,
  promptTemplates,
  skills,
}: UseInlineSlashCommandOptions): UseInlineSlashCommandReturn {
  const [isOpen, setIsOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const [position, setPosition] = React.useState({ x: 0, y: 0 })
  const [slashStart, setSlashStart] = React.useState(-1)
  // Store current input state for handleSelect
  const currentInputRef = React.useRef({ value: '', cursorPosition: 0 })

  // POO-414: while pinyin-pro is still loading, a pinyin-only filter
  // (`/zlbz`) screens to zero rows and the no-hits branch below closes the
  // panel with the filter reset — the panel component's own
  // usePinyinMatcherRefresh retry never activates for that query, so nothing
  // re-evaluates it once the module lands. The shared hook arms on that
  // zero-row trigger, kicks the idempotent preload, and re-runs the LIVE
  // input through handleInputChange on landing (see usePinyinLandingRerun).
  const { armLandingRerun, disarmLandingRerun, handleInputChangeRef } = usePinyinLandingRerun({
    inputRef,
    lastInputRef: currentInputRef,
  })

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

    // POO-402 U4 (rule 15): the skills group rides LAST (after 最近工作
    // 目录). Empty `/` lists ALL skills; the panel's filterSections screens
    // them. No directory / an empty one → no group (an empty section would
    // drop out of filterSections anyway).
    if (skills && skills.length > 0) {
      result.push({
        id: 'skills',
        label: 'Skills',
        labelKey: 'chat.plusMenu.skills',
        items: skills.map(skill => ({
          id: skill.slug,
          type: 'skill' as const,
          skill,
        })),
      })
    }

    return result
  }, [recentFolders, homeDir, promptTemplates, skills])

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
        armLandingRerun()
        setIsOpen(false)
        setFilter('')
        setSlashStart(-1)
        return
      }
      disarmLandingRerun()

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
      disarmLandingRerun()
      setIsOpen(false)
      setFilter('')
      setSlashStart(-1)
    }
  }, [inputRef, sections, armLandingRerun, disarmLandingRerun])

  // The shared rerun fires from an effect gated on the landing tick only —
  // keep its ref on the freshest handler closure (see usePinyinLandingRerun).
  handleInputChangeRef.current = handleInputChange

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

  // POO-402 U4 (rule 16): picking a skill splices the `/filter` token into
  // the `[skill:slug] ` mention — ONE insertion path with the `$` panel
  // (insertMentionText over the stored trigger position). With no active
  // trigger nothing is stripped: the current value + caret come back
  // unchanged and the caller must not write them.
  const handleSelectSkill = React.useCallback((skill: ProjectCallableSkill): { value: string; cursorPosition: number; triggerStart: number } => {
    const { value: currentValue, cursorPosition } = currentInputRef.current
    if (slashStart < 0) {
      return { value: currentValue, cursorPosition, triggerStart: -1 }
    }
    const result = insertMentionText(currentValue, cursorPosition, slashStart, composerSkillMentionItem(skill))
    setIsOpen(false)
    return { ...result, triggerStart: slashStart }
  }, [slashStart])

  // POO-414 review: an explicit dismiss must also disarm the pinyin-landing
  // rerun — Esc while a zero-row query waits for the module otherwise lets
  // the landing pop the panel anyway.
  const close = React.useCallback(() => {
    disarmLandingRerun()
    setIsOpen(false)
    setFilter('')
    setSlashStart(-1)
  }, [disarmLandingRerun])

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
    handleSelectSkill,
  }
}
