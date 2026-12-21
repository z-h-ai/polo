/**
 * POO-402 U2 — the 「+」 composer entry is ONE flat panel.
 *
 * Desktop: clicking 「+」 opens a composer-width flat panel pinned to the
 * card's top edge (rule 01: bottom = card top + 4px gap, left edges aligned,
 * clamped into the viewport). It lists ALL entries flat — no short menu, no
 * hover preview, no second layer, no tabs, no search box (Q1/Q4). Groups in
 * order (rule 02): 添加 (upload / mention file) → 技能 → 常用提示词; a
 * section header renders only when the panel carries more than one section.
 * Every skill and prompt is listed (rule 04 — no per-group cap), the list
 * scrolls internally past 440px, and one shared footer hint line closes the
 * panel (rule 07).
 *
 * Keyboard (rule 08) is the shared `useFlatPanelKeyboard`: ↑↓ walk the
 * selectable rows across sections, Enter / Tab / Space pick, Esc closes
 * through the host's onOpenChange (which hands focus back to the composer),
 * and IME-composing keys never route. Clicking outside the panel and the 「+」
 * button closes it; a viewport change closes it (existing mechanism).
 *
 * Compact: the bottom drawer shows the SAME sections in one view (rule 18) —
 * no 菜单/技能/提示词 drill-down, no back key; the drawer keeps its own title
 * bar and its close/refocus contract.
 *
 * Both surfaces build their rows through `buildPlusSections` so panel and
 * drawer can never drift (rule 18: same rows as the desktop panel).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, NotebookPen, Paperclip, Plus } from 'lucide-react'

// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import {
  ViewportPortal,
  useCloseOnViewportResize,
} from '@/components/ui/viewport-portal'
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { clampComposerPanelWidth } from '@/components/ui/composer-panel-geometry'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import {
  FlatFooter,
  FlatPanel,
  FlatSkillIcon,
  FLAT_FOOTER_RESERVE,
  flatBottomAbove,
  flatDrawerListMaxHeight,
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
  /** POO-403 U4: 「创建技能…」 — the shell opens a new session prefilled
   * with the system skill-creator mention (no panel of its own). */
  onCreateSkill?: () => void
  onPickSkill: (skill: ProjectCallableSkill) => void
  // --- POO-305 extension points (all optional; absent = row not rendered) ---
  promptTemplates?: ComposerPlusPromptTemplate[]
  onPickPrompt?: (template: ComposerPlusPromptTemplate) => void
  onCreatePrompt?: () => void
  // --- P2-1: the prompt directory's degradation faces (mirror the skills
  // faces). Absent = the host does not wire the directory status; an empty
  // list then reads as the plain tail row. ---
  promptsLoadFailed?: boolean
  promptsLoading?: boolean
  onPromptsRetry?: () => void
}

// ============================================================================
// Shared section builder — the flat panel AND the drawer render THESE rows
// ============================================================================

type PlusI18n = ReturnType<typeof useTranslation>['t']

interface PlusSectionsParams {
  t: PlusI18n
  onOpenChange: (open: boolean) => void
  onUpload: () => void
  onMentionFile: () => void
  skills: ProjectCallableSkill[]
  skillsLoadFailed?: boolean
  onSkillsRetry?: () => void
  onCreateSkill?: () => void
  onPickSkill: (skill: ProjectCallableSkill) => void
  promptTemplates?: ComposerPlusPromptTemplate[]
  onPickPrompt?: (template: ComposerPlusPromptTemplate) => void
  onCreatePrompt?: () => void
  promptsLoadFailed?: boolean
  promptsLoading?: boolean
  onPromptsRetry?: () => void
}

/** The three groups in rule-02 order. `promptTemplates === undefined` means
 * the surface has no prompts directory at all (非项目输入面) — the whole
 * 常用提示词 group stays hidden (rule 05, 现状). Empty groups keep their
 * header with just the tail action row (rule 05). */
function buildPlusSections({
  t,
  onOpenChange,
  onUpload,
  onMentionFile,
  skills,
  skillsLoadFailed,
  onSkillsRetry,
  onCreateSkill,
  onPickSkill,
  promptTemplates,
  onPickPrompt,
  onCreatePrompt,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
}: PlusSectionsParams): FlatSection[] {
  const close = () => onOpenChange(false)
  const sections: FlatSection[] = []

  // ---- 添加（规则 02 第一组）----
  sections.push({
    id: 'add',
    title: t('chat.plusMenu.addGroup'),
    rows: [
      {
        kind: 'item',
        id: 'upload',
        testid: 'composer-plus-upload',
        icon: <Paperclip className="h-4 w-4" aria-hidden="true" />,
        name: t('chat.plusMenu.upload'),
        run: () => {
          close()
          onUpload()
        },
      },
      {
        kind: 'item',
        id: 'mention-file',
        testid: 'composer-plus-mention-file',
        icon: <FileText className="h-4 w-4" aria-hidden="true" />,
        name: t('chat.plusMenu.mentionFile'),
        run: () => {
          close()
          onMentionFile()
        },
      },
    ],
  })

  // ---- 技能（规则 04 全部列出；规则 10 加载失败行；规则 06 尾行）----
  // M1 (POO-402 R3): 加载失败时失败行置顶，但上一份仍然有效的目录照常渲染
  // 可选（atoms/projectCallableSkills 的契约就是失败保留旧目录；旧页签面板
  // 的行为同样是 "any previous list stays visible"）——整组隐藏会让用户在
  // 一次刷新失败后失去全部可用技能。
  const skillRows: FlatRow[] = []
  if (skillsLoadFailed) {
    skillRows.push({
      kind: 'status',
      id: 'skills-failed',
      testid: 'skill-picker-load-failed',
      text: t('chat.skillPicker.loadFailed'),
      retryLabel: t('chat.skillPicker.retry'),
      retry: onSkillsRetry,
    })
  }
  for (const skill of skills) {
    const tagKey = skillSourceTagKey(skill.source)
    skillRows.push({
      kind: 'item',
      id: `skill:${skill.slug}`,
      testid: 'skill-picker-row',
      icon: <FlatSkillIcon icon={skill.icon} />,
      name: skill.name,
      // 空间技能在名称后带「空间」小标签（规则 03）。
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
        close()
        onPickSkill(skill)
      },
    })
  }
  skillRows.push({
    kind: 'tail',
    id: 'skills-add',
    testid: 'skill-picker-add',
    icon: <Plus className="h-4 w-4" aria-hidden="true" />,
    // POO-403 U4: the tail row is the guided create entry — the shell opens
    // a new session prefilled with the system skill-creator mention.
    name: t('chat.skillPicker.createSkill'),
    // 宿主没传回调 → 该行置灰、不可选（规则 06）。
    run: onCreateSkill
      ? () => {
          close()
          onCreateSkill()
        }
      : undefined,
  })
  sections.push({ id: 'skills', title: t('chat.plusMenu.skills'), rows: skillRows })

  // ---- 常用提示词（没有目录 = 非项目输入面，整组不出现，规则 05 现状）----
  // M1: 与技能组同一失败语义——失败行置顶，旧列表继续可选。
  if (promptTemplates !== undefined) {
    const promptRows: FlatRow[] = []
    if (promptsLoadFailed) {
      promptRows.push({
        kind: 'status',
        id: 'prompts-failed',
        testid: 'prompt-picker-load-failed',
        text: t('projectPrompts.unavailable'),
        retryLabel: t('projectPrompts.retry'),
        retry: onPromptsRetry,
      })
    } else if (promptsLoading && promptTemplates.length === 0) {
      promptRows.push({
        kind: 'status',
        id: 'prompts-loading',
        testid: 'prompt-picker-loading',
        text: t('common.loading'),
        // 无重试动作（重试按钮不渲染）；retryLabel 是状态行的必填字段。
        retryLabel: t('projectPrompts.retry'),
      })
    }
    for (const template of promptTemplates) {
      promptRows.push({
        kind: 'item',
        id: `prompt:${template.id ?? template.name}`,
        testid: 'prompt-picker-row',
        icon: <NotebookPen className="h-4 w-4" aria-hidden="true" />,
        name: template.name,
        description: template.description || undefined,
        title: template.description ? `${template.name} — ${template.description}` : template.name,
        run: () => {
          close()
          // The id rides the panel's round trip; fall back to the name
          // (unique per project, CMD-08) if a host ever omits it.
          onPickPrompt?.({ ...template, id: template.id ?? template.name })
        },
      })
    }
    promptRows.push({
      kind: 'tail',
      id: 'prompts-create',
      testid: 'prompt-picker-create',
      icon: <Plus className="h-4 w-4" aria-hidden="true" />,
      name: t('chat.plusMenu.createPrompt'),
      run: onCreatePrompt
        ? () => {
            close()
            onCreatePrompt()
          }
        : undefined,
    })
    sections.push({ id: 'prompts', title: t('chat.plusMenu.prompts'), rows: promptRows })
  }

  return sections
}

// ============================================================================
// Desktop flat panel
// ============================================================================

export interface ComposerPlusMenuProps extends ComposerPlusEntriesProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The 「+」 button — excluded from the click-outside close. */
  anchorRef: React.RefObject<HTMLElement | null>
  /** POO-397 规则 01 — the composer container's live width; clamped to
   * [420, viewport − 16]; absent/unknown → safe default 480. */
  composerWidth?: number
  /** POO-402 规则 01/12 — the composer card (FreeFormInput's containerRef):
   * the panel pins to its top edge and matches its width. Falls back to the
   * anchor when the host doesn't pass it. */
  composerRef?: React.RefObject<HTMLElement | null>
}

export function ComposerPlusMenu({
  open,
  onOpenChange,
  anchorRef,
  composerRef,
  composerWidth,
  onUpload,
  onMentionFile,
  skills,
  skillsLoadFailed,
  onSkillsRetry,
  onCreateSkill,
  onPickSkill,
  promptTemplates,
  onPickPrompt,
  onCreatePrompt,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
}: ComposerPlusMenuProps) {
  const { t } = useTranslation()
  const panelRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const [position, setPosition] = React.useState<{ left: number; bottom: number; width: number; listMax: number } | null>(null)

  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])

  // POO-449 U2: the flat panel (ViewportPortal body float) registers while
  // open — the surface owner closes it through this component's own close.
  useRegisterBodyLayer(open, close, 'ComposerPlusMenuPanel')

  // 分组数据：面板与抽屉共用 buildPlusSections（同一份行，规则 18）。
  const sections = React.useMemo(
    () => buildPlusSections({
      t,
      onOpenChange,
      onUpload,
      onMentionFile,
      skills,
      skillsLoadFailed,
      onSkillsRetry,
      onCreateSkill,
      onPickSkill,
      promptTemplates,
      onPickPrompt,
      onCreatePrompt,
      promptsLoadFailed,
      promptsLoading,
      onPromptsRetry,
    }), [
      t,
      onOpenChange,
      onUpload,
      onMentionFile,
      skills,
      skillsLoadFailed,
      onSkillsRetry,
      onCreateSkill,
      onPickSkill,
      promptTemplates,
      onPickPrompt,
      onCreatePrompt,
      promptsLoadFailed,
      promptsLoading,
      onPromptsRetry,
    ],
  )
  // 键盘遍历的行 = 可选行（item + 带 run 的尾行），跨组连续序号（规则 08）。
  const selectableRows = React.useMemo(
    () => sections.flatMap(section => section.rows.filter(isSelectableRow)),
    [sections],
  )
  const { selectedIndex, setSelectedIndex } = useFlatPanelKeyboard({
    open,
    rows: selectableRows,
    onClose: close,
  })

  // 位置：输入框卡片的上沿 + 左缘，宽度 = 卡片宽（规则 01 的 clamp）。
  React.useLayoutEffect(() => {
    if (!open) {
      setPosition(null)
      return
    }
    const host = composerRef?.current ?? anchorRef.current
    const rect = host?.getBoundingClientRect()
    if (!rect) return
    const width = clampComposerPanelWidth(rect.width > 0 ? rect.width : composerWidth)
    setPosition({
      left: flatLeftAligned(rect.left, width),
      bottom: flatBottomAbove(rect.top),
      width,
      // 列表高扣掉底部提示行的预留（规则 09，最小窗口下收紧）。
      listMax: flatListMaxHeight(rect.top, FLAT_FOOTER_RESERVE),
    })
  }, [open, anchorRef, composerRef, composerWidth])

  // 打开：高亮回到第一行（hook 负责），焦点进面板。
  React.useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => panelRef.current?.focus({ preventScroll: true }), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  React.useEffect(() => {
    scrollFlatSelectionIntoView(listRef.current)
  }, [selectedIndex, open])

  // 点面板与「+」按钮之外即关闭（按钮自己的 onClick 负责切换）。
  React.useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onOpenChange(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open, onOpenChange, anchorRef])

  // Viewport-anchored float: a viewport change invalidates the anchor.
  useCloseOnViewportResize(open, close)

  if (!open || !position) return null

  return (
    <ViewportPortal>
      <FlatPanel
        panelRef={panelRef}
        listRef={listRef}
        testid="composer-plus-panel"
        className="fixed z-dropdown"
        style={{ left: position.left, bottom: position.bottom, width: position.width }}
        sections={sections}
        selectedIndex={selectedIndex}
        onHoverIndex={setSelectedIndex}
        footer={<FlatFooter />}
        listMaxHeight={position.listMax}
      />
    </ViewportPortal>
  )
}

// ============================================================================
// Compact bottom drawer — ONE view, the same sections (rule 18)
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

/** Compact (narrow-screen) form: the SAME grouped flat list as the desktop
 * panel — one view, no drill-down, no back key (rule 18). */
export function ComposerPlusDrawer({
  open,
  onOpenChange,
  onRequestComposerFocus,
  onUpload,
  onMentionFile,
  skills,
  skillsLoadFailed,
  onSkillsRetry,
  onCreateSkill,
  onPickSkill,
  promptTemplates,
  onPickPrompt,
  onCreatePrompt,
  promptsLoadFailed,
  promptsLoading,
  onPromptsRetry,
}: ComposerPlusDrawerProps) {
  const { t } = useTranslation()

  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])

  // POO-449 U2: the compact drawer registers while open (it ALSO rides the
  // Drawer root's own registration — closing twice is a no-op).
  useRegisterBodyLayer(open, close, 'ComposerPlusMenuDrawer')

  // 与宽窗同一份分组数据（buildPlusSections），行不可能漂移（规则 18）。
  const sections = React.useMemo(
    () => buildPlusSections({
      t,
      onOpenChange,
      onUpload,
      onMentionFile,
      skills,
      skillsLoadFailed,
      onSkillsRetry,
      onCreateSkill,
      onPickSkill,
      promptTemplates,
      onPickPrompt,
      onCreatePrompt,
      promptsLoadFailed,
      promptsLoading,
      onPromptsRetry,
    }), [
      t,
      onOpenChange,
      onUpload,
      onMentionFile,
      skills,
      skillsLoadFailed,
      onSkillsRetry,
      onCreateSkill,
      onPickSkill,
      promptTemplates,
      onPickPrompt,
      onCreatePrompt,
      promptsLoadFailed,
      promptsLoading,
      onPromptsRetry,
    ],
  )
  const selectableRows = React.useMemo(
    () => sections.flatMap(section => section.rows.filter(isSelectableRow)),
    [sections],
  )
  // 抽屉的键盘同一份契约：↑↓ 跨组、Enter / Tab / 空格 选中、Esc 关闭。
  const { selectedIndex, setSelectedIndex } = useFlatPanelKeyboard({
    open,
    rows: selectableRows,
    onClose: close,
  })

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        // 修正单 2 N2: the refocus beat IS the close animation's end — Radix
        // fires this when the content unmounts after the animation, so one
        // hook covers every close path (Esc/swipe via onOpenChange AND the
        // drawer rows' direct close). The previous immediate + 350ms timer
        // raced vaul's 0.5s close animation and lost; keeping the immediate
        // focus would also pull focus back on the same tick the drawer is
        // still open.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onRequestComposerFocus?.()
        }}
      >
        <DrawerHeader>
          <DrawerTitle>{t('chat.plusButton')}</DrawerTitle>
        </DrawerHeader>
        <div className="px-2 pb-6">
          <FlatPanel
            sections={sections}
            selectedIndex={selectedIndex}
            onHoverIndex={setSelectedIndex}
            footer={<FlatFooter />}
            listMaxHeight={flatDrawerListMaxHeight(window.innerHeight)}
          />
        </div>
      </DrawerContent>
    </Drawer>
  )
}
