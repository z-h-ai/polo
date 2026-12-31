import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import type { Store } from 'jotai/vanilla/store'
import { useTranslation } from "react-i18next"
import { toast } from 'sonner'
import { Command as CommandPrimitive } from 'cmdk'
import { AnimatePresence, motion } from 'motion/react'
import {
  Paperclip,
  Plus,
  ArrowUp,
  Square,
  Check,
  DatabaseZap,
  ChevronUp,
  X,
  HelpCircle,
} from 'lucide-react'
import { Icon_Home, Icon_Folder } from '@polo-ai/ui'

import { useDirectoryPicker } from '@/hooks/useDirectoryPicker'
import { ServerDirectoryBrowser } from '@/components/ServerDirectoryBrowser'
import { Button } from '@/components/ui/button'
import {
  InlineSlashCommand,
  useInlineSlashCommand,
  type SlashCommandId,
  type SlashPromptTemplate,
} from '@/components/ui/slash-command-menu'
import { formatPromptInvocation } from '@/lib/project-prompts'
import {
  InlineSkillMention,
  useInlineSkillMention,
  composerSkillAsLoadedSkill,
  composerSkillMentionItem,
  type SkillMentionInputElement,
} from '@/components/ui/skill-mention-menu'
import { refreshProjectCallableSkills } from '@/atoms/projectCallableSkills'
import { insertMentionText } from '@/components/ui/mention-menu'
import {
  ComposerPlusMenu,
  ComposerPlusDrawer,
} from './composer-plus-menu'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import {
  InlineMentionMenu,
  useInlineMention,
  filterSections,
  type MentionItem,
  type MentionItemType,
} from '@/components/ui/mention-menu'
import {
  InlineLabelMenu,
  useInlineLabelMenu,
} from '@/components/ui/label-menu'
import type { LabelConfig } from '@polo-ai/shared/labels'
import { parseMentions } from '@/lib/mentions'
import { folderFlowAttachmentFromDescribe, pathFlowAttachmentFromDescribe } from '@/lib/path-attachment'
import { isAbsolutePath } from '@/lib/drafts'
import { attachmentStoreProgressAtomFamily } from '@/atoms/attachment-store'
import { RichTextInput, type RichTextInputHandle } from '@/components/ui/rich-text-input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@polo-ai/ui'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { coerceInputText } from '@/lib/input-text'
import { isMac, PATH_SEP, getPathBasename } from '@/lib/platform'
import { applySmartTypography } from '@/lib/smart-typography'
import { AttachmentPreview } from '../AttachmentPreview'
import { ImageSupportWarningBanner } from './ImageSupportWarningBanner'
import { ANTHROPIC_MODELS, getModelDisplayName, getModelContextWindow, type ModelDefinition } from '@config/models'
import {
  resolveEffectiveConnectionSlug,
  isCompatProvider,
  modelSupportsImages,
} from '@config/llm-connections'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { EditPopover, getEditConfig } from '@/components/ui/EditPopover'
import { SourceAvatar } from '@/components/ui/source-avatar'
import { SourceSelectorPopover } from '@/components/ui/SourceSelectorPopover'
import { CompactSourceSelector } from '@/components/ui/CompactSourceSelector'
import { CompactWorkingDirectorySelector } from '@/components/ui/CompactWorkingDirectorySelector'
import { FreeFormInputContextBadge } from './FreeFormInputContextBadge'
import { ElementReferenceChips } from '@/components/chat/ElementReferenceChips'
import { FileSelectionReferenceChips } from '@/components/file-editor/FileSelectionReferenceChips'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'
import type { FileAttachment, LoadedSource, LoadedSkill } from '../../../../shared/types'
import type { WebElementReference } from '@polo-ai/core/types'
import type { PcAssetListResponse, PcSearchResponseCompat } from '@polo-ai/shared/protocol'
import { DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES, type PermissionMode } from '@polo-ai/shared/agent/modes'
import type { ThinkingLevel } from '@polo-ai/shared/agent/thinking-levels'
import {
  AssetMentionPopover,
  useAssetMention,
  type AssetMentionExtraSection,
  type AssetMentionHit,
} from '@/components/project-context/AssetMentionPopover'
import { ProjectAssetDraftChips } from '@/components/project-context/ProjectAssetChip'
import type { ProjectAssetMentionDraft } from '@/atoms/project-context'
import { useEscapeInterrupt } from '@/context/EscapeInterruptContext'
import { hasOpenOverlay } from '@/lib/overlay-detection'
import { ToolbarStatusSlot } from './ToolbarStatusSlot'
import { buildPlanApprovalMessage } from '../plan-approval-message'
import { shouldHandleScopedInputEvent } from './input-event-guards'
import { clearPendingFocusForSession, consumePendingFocusForSession } from './focus-input-events'
import {
  getRecentWorkingDirs,
  addRecentWorkingDir,
} from './working-directory-history'
import { useWorkingDirectoryState } from './use-working-directory-state'
import { CompactPermissionModeSelector } from './CompactPermissionModeSelector'
import {
  stripPiPrefixForDisplay,
} from './model-picker-helpers'
import { useModelVisionToggle } from './useModelVisionToggle'
import { inputSettingsAtom, type InputSettings } from '@/atoms/app-settings'

// POO-391 U3: the input settings used to be read ONCE at mount by every
// composer/chat surface, so a settings change only landed after switching
// conversations. They now live in `inputSettingsAtom`; this module-level
// loader hydrates it exactly once per store (concurrent callers share one
// request) and the `input:changed` push keeps it fresh for writes from any
// settings page (any window) and for main-process-initiated changes. Every
// chat surface that needs the values passes its AMBIENT store via useStore()
// — NOT getDefaultStore(): the production <JotaiProvider> creates its own
// store, so a default-store write is invisible to useAtomValue readers
// (POO-391 真机验收缺陷①) — and then simply reads the atom.
const inputSettingsHydrations = new WeakMap<Store, Promise<void>>()
const inputSettingsPushWiredStores = new WeakSet<Store>()

function applyInputSettings(store: Store, settings: InputSettings): void {
  store.set(inputSettingsAtom, {
    autoCapitalisation: settings.autoCapitalisation,
    sendMessageKey: settings.sendMessageKey ?? 'enter',
    spellCheck: settings.spellCheck,
  })
}

function wireInputSettingsPush(store: Store): void {
  if (inputSettingsPushWiredStores.has(store)) return
  const register = window.electronAPI?.onInputSettingsChange
  if (!register) {
    // No transport (tests / webui): leave the store OUT of the wired set so a
    // later mount retries — same contract as the no-transport load below.
    return
  }
  register((settings) => {
    applyInputSettings(store, settings)
  })
  // Remember the store only AFTER the listener registration succeeded.
  inputSettingsPushWiredStores.add(store)
}

export function ensureInputSettingsLoaded(store: Store): Promise<void> {
  wireInputSettingsPush(store)
  if (inputSettingsHydrations.has(store)) return inputSettingsHydrations.get(store)!
  const api = window.electronAPI
  if (!api?.getAutoCapitalisation) {
    // No transport (tests / webui): nothing to load — leave the atom at its
    // defaults and let a LATER call retry (the transport may appear after
    // first mount in embedded/test environments).
    return Promise.resolve()
  }
  const hydration = (async () => {
    try {
      const [autoCapitalisation, sendMessageKey, spellCheck] = await Promise.all([
        api.getAutoCapitalisation(),
        api.getSendMessageKey(),
        api.getSpellCheck(),
      ])
      applyInputSettings(store, { autoCapitalisation, sendMessageKey, spellCheck })
    } catch (error) {
      console.error('Failed to load input settings:', error)
      // Review-B: a failed first load must not be cached — clear it so the
      // next composer mount retries instead of sticking to the defaults for
      // the whole session.
      inputSettingsHydrations.delete(store)
    }
  })()
  inputSettingsHydrations.set(store, hydration)
  return hydration
}

function formatFollowUpChipText(text: string, fallback: string, maxLength = 50): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return fallback

  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 1).trimEnd()}…`
    : normalized
}


/** Platform-specific modifier key for keyboard shortcuts */
const cmdKey = isMac ? '⌘' : 'Ctrl'

// POO-306 复查 P2: a stable empty default for `composerSkills` — a fresh `[]`
// per render would re-create `badgeSkills` (below) and re-run RichTextInput's
// icon-preload effect on EVERY keystroke.
const EMPTY_COMPOSER_SKILLS: ProjectCallableSkill[] = []

/** Default rotating placeholders are now generated inside FreeFormInput via useMemo + t() */

/** Fisher-Yates shuffle — returns a new array in random order */
function shuffleArray<T>(array: T[]): T[] {
  const shuffled = [...array]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

export interface FollowUpInputItem {
  id: string
  messageId: string
  annotationId: string
  index?: number
  noteLabel: string
  selectedText: string
  color?: string
}

/** Review r2: the no-follow-ups default must be identity-stable — a fresh
 * `[]` per render recreated submitMessage every render and re-subscribed the
 * craft:submit-input listener (hosts that don't pass followUpItems, e.g.
 * the project landing composer). The same class of leak ships with the
 * `sources` / `skills` defaults, which sit in submitMessage's dependency
 * chain (skills transitively through badgeSkills). */
const NO_FOLLOW_UP_ITEMS: FollowUpInputItem[] = []
const NO_SOURCES: LoadedSource[] = []
const NO_SKILLS: LoadedSkill[] = []

export interface FreeFormInputProps {
  /** Placeholder text(s) for the textarea - can be array for rotation */
  placeholder?: string | string[]
  /**
   * POO-196 UB4 (U13): the project-composer presentation — a STABLE
   * placeholder (no shortcut/# rotation; the send key follows the user's
   * REAL sendMessageKey preference) plus the always-present 「输入帮助」
   * affordance in the composer toolbar. Project sessions AND the project
   * empty state turn this on; non-project consumers keep the current
   * presentation untouched.
   */
  projectComposer?: boolean
  /** Whether input is disabled */
  disabled?: boolean
  /** Whether the session is currently processing */
  isProcessing?: boolean
  /** Callback when message is submitted (skillSlugs from @mentions) */
  onSubmit: (
    message: string,
    attachments?: FileAttachment[],
    skillSlugs?: string[],
    /** POO-135: picked web element references attached to this send. */
    elementReferences?: WebElementReference[],
  /** POO-196: picked project-asset mentions attached to this send. */
  projectAssetRefs?: ProjectAssetMentionDraft[],
  /** POO-450: captured file-selection reference snapshots attached to this send. */
  fileSelectionReferences?: FileSelectionReference[],
  ) => void
  /**
   * POO-196 UB2 (U11): the synchronous send-admission gate. Called FIRST in
   * submitMessage — before the mention/source side effects, the draft/attachment/reference clears, the follow-up sent
   * markers and the onSubmit hand-off. Returning false refuses the submit
   * and leaves every draft field exactly as typed. ALL submit paths (Send
   * click, Enter/⌘Enter, programmatic craft:submit-input) pass through this
   * one gate; consumers that never pass the prop keep the original behavior.
   */
  submitGate?: () => boolean
  /**
   * POO-196 UB2 (U11): persistent notice rendered ABOVE the input (e.g.
   * 「正在打开项目…」while an entry is in flight, or the post-landing「请点击
   * 发送」guidance). Content-owned by the caller; render-only here.
   */
  gateNotice?: string | null
  /** Callback to stop processing. Pass silent=true to skip "Response interrupted" message */
  onStop?: (silent?: boolean) => void
  /** External ref for the input */
  inputRef?: React.RefObject<RichTextInputHandle>
  /** Current model ID */
  currentModel: string
  /** @deprecated Manual model switching has been removed from the UI. */
  onModelChange?: (model: string, connection?: string) => void
  /** @deprecated Manual thinking-level switching has been removed from the UI. */
  thinkingLevel?: ThinkingLevel
  /** @deprecated Manual thinking-level switching has been removed from the UI. */
  onThinkingLevelChange?: (level: ThinkingLevel) => void
  // Advanced options
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** Enabled permission modes for Shift+Tab cycling (min 2 modes) */
  enabledModes?: PermissionMode[]
  /**
   * POO-565/POO-567: the session plan overlay. Drives the composer's gray
   * 计划 chip face (compact) and the Q3-B plan placeholder.
   */
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
  // Controlled input value (for persisting across mode switches and conversation changes)
  /** Current input value - if provided, component becomes controlled */
  inputValue?: string
  /** Callback when input value changes */
  onInputChange?: (value: string) => void
  /** Persisted attachment draft for this session (seeds local state on session switch) */
  attachmentsValue?: FileAttachment[]
  /** Callback when attachment list changes (add, remove, clear on send) */
  onAttachmentsChange?: (attachments: FileAttachment[]) => void
  /** POO-135: picked web element references queued for this session's composer. */
  elementReferencesValue?: WebElementReference[]
  /** Callback when a draft reference is removed by the user (send clears the rest). */
  onElementReferencesChange?: (references: WebElementReference[]) => void
  /** POO-450: file-selection reference snapshots queued for this session's composer. */
  fileSelectionRefsValue?: FileSelectionReference[]
  /** Callback when a draft file-selection reference is removed (send clears the rest). */
  onFileSelectionRefsChange?: (references: FileSelectionReference[]) => void
  /**
   * POO-196: @ project-asset mention surface — wired ONLY in project sessions
   * (enterprise space + session bound to the committed space). Absent = the
   * whole surface stays off and the generic mention keeps the `@` key.
   */
  projectAssetMention?: {
    // POO-261 review fix (F11): the transport answers the r1 compat union
    // (legacy frozen shape when the wire is older, scoped shape otherwise).
    search: (q: string) => Promise<PcSearchResponseCompat>
    /**
     * POO-618 定案 Q1 — the 资料货架 default list (pcListAssets wrapped by
     * ChatDisplay: view 'active', limit 20). A bare `@` opens with this
     * shelf; absent → the popover keeps its plain guide face.
     */
    listDefault?: () => Promise<PcAssetListResponse>
  }
  /** POO-196: picked project-asset references queued for this session's composer. */
  projectAssetRefsValue?: ProjectAssetMentionDraft[]
  /** Callback when a draft project-asset reference is removed by the user (send clears the rest). */
  onProjectAssetRefsChange?: (references: ProjectAssetMentionDraft[]) => void
  /**
   * POO-618 定案 Q3 — the 「查看全部资料」 exit: switches the session view to
   * the project files pane (ChatPage's existing `projectTab` entry). Absent
   * renders the exit rows without the jump button.
   */
  onOpenProjectFilesView?: () => void
  /** When true, removes container styling (shadow, bg, rounded) - used when wrapped by InputContainer */
  unstyled?: boolean
  /** Callback when component height changes (for external animation sync) */
  onHeightChange?: (height: number) => void
  /** Callback when focus state changes */
  onFocusChange?: (focused: boolean) => void
  // Source selection
  /** Available sources (enabled only) */
  sources?: LoadedSource[]
  /** Currently enabled source slugs for this session */
  enabledSourceSlugs?: string[]
  /** Callback when source selection changes */
  onSourcesChange?: (slugs: string[]) => void
  // Skill selection (for @mentions)
  /** Available skills for @mention autocomplete */
  skills?: LoadedSkill[]
  // Label selection (for #labels)
  /** Available labels for #label autocomplete */
  labels?: LabelConfig[]
  /** Currently applied session labels */
  sessionLabels?: string[]
  /** Callback when a label is added via # menu */
  onLabelAdd?: (labelId: string) => void
  /** Workspace ID for loading skill icons */
  workspaceId?: string
  /** Current working directory path */
  workingDirectory?: string
  /** Callback when working directory changes */
  onWorkingDirectoryChange?: (path: string) => void
  /** Session folder path (for "Reset to Session Root" option) */
  sessionFolderPath?: string
  /** Session ID for scoping events like approve-plan */
  sessionId?: string
  /** Current session status of the session (for # menu state selection) */
  currentSessionStatus?: string
  /** Disable send action (for tutorial guidance) */
  disableSend?: boolean
  /** Whether the session is empty (no messages yet) - affects context badge prominence */
  isEmptySession?: boolean
  /** Context status for showing compaction indicator and token usage */
  contextStatus?: {
    /** True when SDK is actively compacting the conversation */
    isCompacting?: boolean
    /** Input tokens used so far in this session */
    inputTokens?: number
    /** Model's context window size in tokens */
    contextWindow?: number
  }
  /** Follow-up annotations shown as context chips above the input */
  followUpItems?: FollowUpInputItem[]
  /** Callback when user clicks a follow-up chip body */
  onFollowUpClick?: (item: FollowUpInputItem, anchor?: { x: number; y: number }) => void
  /** Callback when user clicks the follow-up index badge */
  onFollowUpIndexClick?: (item: FollowUpInputItem) => void
  /**
   * Compact-footer layout. Used by EditPopover (popover embedding) and by
   * ChatPage in auto-compact / WebUI mobile mode.
   */
  compactMode?: boolean
  /**
   * @deprecated Manual compact model selection has been removed from the UI.
   */
  enableCompactModelPicker?: boolean
  /** Current LLM connection slug (locked after first message) */
  currentConnection?: string
  /** @deprecated Manual connection switching has been removed from the UI. */
  onConnectionChange?: (connectionSlug: string) => void
  /** When true, the session's locked connection has been removed */
  connectionUnavailable?: boolean
  /**
   * True when the input is collapsed because the agent is processing in
   * compact mode and the user hasn't expanded it yet. Owned by
   * `InputContainer`; toggle back via `onRequestExpand`.
   */
  isCollapsedInCompact?: boolean
  /** Callback fired when the user clicks or hovers the collapsed-input strip. */
  onRequestExpand?: () => void
  /**
   * POO-221 D3 (desktop only): content owned by ChatInputZone rendered in the
   * toolbar's left group after the attach button — the permission-mode
   * selector + session-state badge. Never rendered in compactMode.
   */
  toolbarLeadingSlot?: React.ReactNode
  /**
   * POO-221 D3 (desktop only): content owned by ChatInputZone rendered as the
   * first item of the toolbar's right group — the 「信息」 button. Never
   * rendered in compactMode.
   */
  toolbarTrailingSlot?: React.ReactNode
  /**
   * POO-306 D4: the project's callable skills — feeds ONLY the 「+」 menu's
   * skills layer and the `$` panel (and the badge/submit merge). Deliberately
   * NOT the old `skills` prop: in project sessions `@` stays owned by the
   * project-file popover (PLUS-08), so the generic mention list is unchanged.
   */
  composerSkills?: ProjectCallableSkill[]
  /** POO-403 U4: 「创建技能…」 — the host opens a new session prefilled
   * with the system skill-creator mention (guided create, no panel). */
  onCreateSkill?: () => void
  /**
   * POO-306 D4: load-failure face of the callable-skill directory — the
   * picker keeps the previous list and offers this retry.
   */
  composerSkillsStatus?: { loadFailed: boolean; retry: () => void }
  /**
   * POO-305 D3 (CMD-04): the project's prompt directory — feeds the `/`
   * panel's 「常用提示词」 group (and the 「+」 fourth row). Absent/empty
   * in non-project sessions and when nothing is loadable, so those
   * composers render exactly as before (CMD-09).
   */
  promptTemplates?: ReadonlyArray<SlashPromptTemplate>
  /**
   * P2-1: load-failure/loading face of the prompt directory — the 「+」
   * fourth layer shows 暂不可用 + 重试 on failure, the loading face while the
   * first load is in flight, and the plain empty state only for a CONFIRMED
   * empty directory. Mirrors `composerSkillsStatus`; hosts that do not wire
   * it (the landing page) keep the previous shape.
   */
  composerPromptsStatus?: { loadFailed?: boolean; loading?: boolean; retry?: () => void }
  /**
   * POO-305 D4 (CMD-12): 「新建常用提示词…」 — opens the project prompts
   * page straight into create mode (the shell owns the view).
   */
  onCreatePrompt?: () => void
}

/**
 * FreeFormInput - Self-contained textarea input with attachments and controls
 *
 * Features:
 * - Auto-growing textarea
 * - File attachments via button or drag-drop
 * - Slash commands menu
 * - Model selector
 * - Active option badges
 */
export function FreeFormInput({
  placeholder,
  projectComposer = false,
  disabled = false,
  isProcessing = false,
  onSubmit,
  submitGate,
  gateNotice,
  onStop,
  inputRef: externalInputRef,
  currentModel,
  // POO-363 规则 01: defaults come from the shared constants, not literals.
  permissionMode = DEFAULT_PERMISSION_MODE,
  onPermissionModeChange,
  enabledModes = DEFAULT_CYCLABLE_PERMISSION_MODES,
  planMode = false,
  onPlanModeChange,
  inputValue,
  onInputChange,
  attachmentsValue,
  onAttachmentsChange,
  elementReferencesValue,
  onElementReferencesChange,
  fileSelectionRefsValue,
  onFileSelectionRefsChange,
  projectAssetMention,
  projectAssetRefsValue,
  onProjectAssetRefsChange,
  onOpenProjectFilesView,
  unstyled = false,
  onHeightChange,
  onFocusChange,
  sources = NO_SOURCES,
  enabledSourceSlugs = [],
  onSourcesChange,
  skills = NO_SKILLS,
  labels = [],
  sessionLabels = [],
  onLabelAdd,
  workspaceId,
  workingDirectory,
  onWorkingDirectoryChange,
  sessionFolderPath,
  sessionId,
  currentSessionStatus,
  disableSend = false,
  isEmptySession = false,
  contextStatus,
  followUpItems = NO_FOLLOW_UP_ITEMS,
  onFollowUpClick,
  onFollowUpIndexClick,
  compactMode = false,
  currentConnection,
  connectionUnavailable = false,
  isCollapsedInCompact = false,
  onRequestExpand,
  toolbarLeadingSlot,
  toolbarTrailingSlot,
  composerSkills = EMPTY_COMPOSER_SKILLS,
  onCreateSkill,
  composerSkillsStatus,
  composerPromptsStatus,
  promptTemplates,
  onCreatePrompt,
}: FreeFormInputProps) {
  const { t } = useTranslation()

  // Default rotating placeholders for onboarding/empty state (i18n-aware)
  const defaultPlaceholders = React.useMemo(() => [
    t("chatInput.placeholder.workOn"),
    t("chatInput.placeholder.shiftTab"),
    t("chatInput.placeholder.mention"),
    t("chatInput.placeholder.labels"),
    t("chatInput.placeholder.newLine"),
    t("chatInput.placeholder.sidebar", { key: cmdKey }),
  ], [t])

  // Input settings (POO-391 U3): live in the shared `inputSettingsAtom` —
  // hydrated once via ensureInputSettingsLoaded() and kept fresh by the
  // `input:changed` push, so a settings change lands in every OPEN composer
  // immediately (no conversation switch or remount). `sendMessageKey` is
  // read early: it is the AUTHORITATIVE preference the project composer's
  // stable placeholder (U13) mirrors — never a second copy of the setting.
  const inputSettings = useAtomValue(inputSettingsAtom)
  const { autoCapitalisation, sendMessageKey, spellCheck } = inputSettings
  // The ambient jotai store (the <JotaiProvider> context store), NOT
  // getDefaultStore() — hydration and the `input:changed` push must act on
  // the SAME store this component's useAtomValue reads, or the composer
  // stays on its initial defaults forever (POO-391 真机验收缺陷①).
  const store = useStore()
  React.useEffect(() => {
    void ensureInputSettingsLoaded(store)
  }, [store])
  // U13: the project composer's「输入帮助」face. Open state only — the rows
  // below are derived from the REAL platform/preference capabilities each
  // render, never stored.
  const [projectInputHelpOpen, setProjectInputHelpOpen] = React.useState(false)

  // U13: Esc closes the help and returns focus to the composer. The capture
  // listener runs before the chat's double-Esc interrupt and before any
  // overlay detection, so closing the help never leaks into the input's own
  // Esc semantics.
  React.useEffect(() => {
    if (!projectInputHelpOpen) return
    const handleHelpEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setProjectInputHelpOpen(false)
      richInputRef.current?.focus()
    }
    document.addEventListener('keydown', handleHelpEscape, true)
    return () => document.removeEventListener('keydown', handleHelpEscape, true)
  }, [projectInputHelpOpen])

  // U13 help rows — only what THIS user's platform/preferences truly support:
  // the send line follows sendMessageKey; Shift+Tab only with ≥2 modes
  // enabled; the desktop-only sidebar/focus/newline hints drop in compact
  // mode (same honesty rule as the compact placeholder filtering). @ and #
  // reuse the existing menu keys unchanged.
  const projectHelpRows = React.useMemo(() => {
    const rows: string[] = [
      sendMessageKey === 'cmd-enter'
        ? t('project.entry.inputPlaceholderClick')
        : t('project.entry.inputPlaceholder'),
    ]
    if (!compactMode) rows.push(t('chatInput.placeholder.newLine'))
    rows.push(t('chatInput.placeholder.mention'))
    rows.push(t('chatInput.placeholder.labels'))
    // POO-306 D8: the two new unified-entry hints (the 「+」 button and the
    // `$` keyboard path) — both are REAL capabilities of the project composer.
    rows.push(t('chatInput.placeholder.plus'))
    rows.push(t('chatInput.placeholder.skill'))
    if (!compactMode && enabledModes.length >= 2) rows.push(t('chatInput.placeholder.shiftTab'))
    if (!compactMode) {
      rows.push(t('chatInput.placeholder.sidebar', { key: cmdKey }))
    }
    return rows
  }, [compactMode, enabledModes.length, sendMessageKey, t])

  // POO-567 (Q3-B): with the plan overlay on, the placeholder switches to
  // the plan-aware line — the single composer-level cue that the next send
  // produces a plan first (workbench拍板：覆盖默认提示语).
  const effectivePlaceholderProp = planMode
    ? t('plan.composerPlaceholder')
    : projectComposer
    // U13: the project composer never rotates the shortcut/# hints. The
    // single stable line follows the REAL sendMessageKey preference: Enter
    // senders see「输入问题，按回车发送」， ⌘/Ctrl+Enter senders see
    // 「输入问题，点击发送」— the actual newline key is never described as
    // the send key.
    ? (sendMessageKey === 'cmd-enter'
      ? t('project.entry.inputPlaceholderClick')
      : t('project.entry.inputPlaceholder'))
    : (placeholder ?? defaultPlaceholders)

  // Read connection default model, connections, and workspace info from context.
  // Uses optional variant so playground (no provider) doesn't crash.
  const appShellCtx = useOptionalAppShellContext()
  const llmConnections = appShellCtx?.llmConnections ?? []
  const workspaceDefaultConnection = appShellCtx?.workspaceDefaultLlmConnection

  // Derive connectionDefaultModel per-session from the effective connection.
  // Only non-null for compat providers (custom endpoints with fixed models).
  // Standard providers (anthropic, pi) → null → normal model picker.
  const connectionDefaultModel = React.useMemo(() => {
    const effectiveSlug = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)
    const conn = llmConnections.find(c => c.slug === effectiveSlug)
    if (!conn) return null
    if (!isCompatProvider(conn.providerType)) return null
    // Allow model switching when connection has multiple models
    if (conn.models && conn.models.length > 1) return null
    return conn.defaultModel ?? null
  }, [currentConnection, workspaceDefaultConnection, llmConnections])

  // Compute available models from the effective connection.
  // All connections have models populated by backfillAllConnectionModels().
  const availableModels = React.useMemo(() => {
    // Connection removed — don't fall through to another connection's models
    if (connectionUnavailable) return []

    // Determine effective connection using the canonical fallback chain
    const effectiveSlug = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)
    const connection = llmConnections.find(c => c.slug === effectiveSlug)

    if (!connection) {
      return ANTHROPIC_MODELS // Safety net — shouldn't happen
    }

    return connection.models || ANTHROPIC_MODELS
  }, [llmConnections, currentConnection, workspaceDefaultConnection, connectionUnavailable])

  // Get display name for current model (full name, not short name)
  const currentModelDisplayName = React.useMemo(() => {
    const modelToDisplay = connectionDefaultModel ?? currentModel
    const model = availableModels.find(m =>
      typeof m === 'string' ? m === modelToDisplay : m.id === modelToDisplay
    )
    if (!model) {
      // Fallback: use helper function to format unknown model IDs nicely
      return stripPiPrefixForDisplay(getModelDisplayName(modelToDisplay))
    }
    if (typeof model === 'string') return stripPiPrefixForDisplay(model)
    // Defensive: partial entries (custom-endpoint user-config or vision-toggle
    // promotions) may lack `name`. Fall back to the id so the trigger button
    // never goes blank.
    return model.name ?? stripPiPrefixForDisplay(model.id)
  }, [availableModels, currentModel, connectionDefaultModel])

  // Effective connection: canonical fallback chain (session → workspace default → global default → first)
  const effectiveConnection = resolveEffectiveConnectionSlug(currentConnection, workspaceDefaultConnection, llmConnections)

  // Effective connection details (with fallbacks) for model list
  // Unlike currentConnectionDetails which is null when no explicit connection is set,
  // this resolves to the actual connection being used (including workspace default)
  const effectiveConnectionDetails = React.useMemo(() => {
    if (!effectiveConnection) return null
    return llmConnections.find(c => c.slug === effectiveConnection) ?? null
  }, [llmConnections, effectiveConnection])


  // Access sessionStatuses and onSessionStatusChange from context for the # menu state picker
  const sessionStatuses = appShellCtx?.sessionStatuses ?? []
  const onSessionStatusChange = appShellCtx?.onSessionStatusChange
  // Resolve workspace rootPath for "Add New Label" deep link
  const workspaceRootPath = React.useMemo(() => {
    if (!appShellCtx || !workspaceId) return null
    return appShellCtx.workspaces.find(w => w.id === workspaceId)?.rootPath ?? null
  }, [appShellCtx, workspaceId])

  // Workspace slug for SDK skill qualification (server-computed)
  // SDK expects "workspaceSlug:skillSlug" format, NOT UUID
  const workspaceSlug = React.useMemo(() => {
    if (!appShellCtx || !workspaceId) return workspaceId
    return appShellCtx.workspaces.find(w => w.id === workspaceId)?.slug ?? workspaceId
  }, [appShellCtx, workspaceId])

  // Read panel focus state from context (for multi-panel unfocused styling)
  const appShellContext = useOptionalAppShellContext()
  const isFocusedPanel = appShellContext?.isFocusedPanel ?? true

  // POO-330 (D1-2): the path-based attachment flow is a LOCAL capability — a
  // remote workspace's server cannot resolve this machine's paths, so its
  // sessions always ride the base64 flow. Same criterion as the other
  // local-only affordances (e.g. SkillsListPanel's canRevealLocally): the
  // session's workspace carries `remoteServer`. Falls back to the window's
  // active workspace when the composer has no session-bound workspace.
  const isRemoteWorkspace = React.useMemo(() => {
    if (!appShellContext) return false
    const id = workspaceId ?? appShellContext.activeWorkspaceId
    if (!id) return false
    return !!appShellContext.workspaces.find(w => w.id === id)?.remoteServer
  }, [appShellContext, workspaceId])

  // Shuffle placeholder order once per mount so each session feels fresh.
  // In compact mode, suppress desktop-keyboard guidance that is noisy or misleading
  // on narrow/mobile-like layouts.
  const placeholderOptions = React.useMemo(() => {
    if (!Array.isArray(placeholder)) return placeholder
    if (!compactMode) return placeholder
    return placeholder.filter((entry) => {
      const lower = entry.toLowerCase()
      return !lower.includes('shift + tab')
        && !lower.includes('shift + return')
        && !lower.includes('toggle the sidebar')
        && !lower.includes('focus mode')
        && !lower.includes('⌘')
        && !lower.includes('ctrl')
    })
  }, [placeholder, compactMode])

  // Hide placeholder entirely when panel is unfocused in multi-panel layout.
  // The rotation order shuffles once per DEFAULT-array identity (stable
  // useMemo — session switches keep the same shuffle, the original
  // behavior); a single-string placeholder (the U13 project line and any
  // custom context) is deliberately NOT frozen: the sendMessageKey
  // preference may load after mount and a session switch must swap the
  // presentation immediately.
  const shuffledPlaceholder = React.useMemo(
    () => Array.isArray(effectivePlaceholderProp) ? shuffleArray(effectivePlaceholderProp) : effectivePlaceholderProp,
    [effectivePlaceholderProp],
  )
  const effectivePlaceholder = isFocusedPanel ? shuffledPlaceholder : ''

  // Performance optimization: Always use internal state for typing to avoid parent re-renders
  // Sync FROM parent on mount/change (for restoring drafts)
  // Sync TO parent on blur/submit (debounced persistence)
  const [input, setInput] = React.useState(() => coerceInputText(inputValue))
  const [attachments, setAttachments] = React.useState<FileAttachment[]>(attachmentsValue ?? [])

  // POO-330 (A4): path-flow attachments being stream-copied by
  // file:storeAttachmentByPath at send time. The chip rides this transient
  // atom (percent + thin bar, design q5-a) — the composer's own attachment
  // state is already cleared by the submit, and the entry disappears when
  // the store RPC settles. Ephemeral: no restore on session switch.
  const storingAttachments = useAtomValue(attachmentStoreProgressAtomFamily(sessionId ?? ''))

  // Ref to track current attachments for use in event handlers (avoids stale closure issues)
  const attachmentsRef = React.useRef<FileAttachment[]>([])
  React.useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])

  // POO-135: latest element-reference callback for send-time reads (no stale
  // closure; the draft itself is read through the prop in handleSubmit).
  const onElementReferencesChangeRef = React.useRef(onElementReferencesChange)
  onElementReferencesChangeRef.current = onElementReferencesChange
  const onFileSelectionRefsChangeRef = React.useRef(onFileSelectionRefsChange)
  onFileSelectionRefsChangeRef.current = onFileSelectionRefsChange

  // Seed from parent when `attachmentsValue` changes (e.g., switching sessions).
  // `skipPersistRef` tells the save effect below that the next `attachments` change
  // is a prop-driven seed, not user intent — otherwise we'd echo the seed back to
  // the parent and risk persisting A's attachments under B's sessionId.
  const attachmentsRefsKey = React.useMemo(() => {
    if (!attachmentsValue) return ''
    return attachmentsValue.map(a => a.path).join('|')
  }, [attachmentsValue])
  const prevAttachmentsRefsKey = React.useRef(attachmentsRefsKey)
  const skipPersistRef = React.useRef(true) // treat initial mount as a prop-seed
  React.useEffect(() => {
    if (attachmentsValue === undefined) return
    if (attachmentsRefsKey === prevAttachmentsRefsKey.current) return
    prevAttachmentsRefsKey.current = attachmentsRefsKey
    skipPersistRef.current = true
    setAttachments(attachmentsValue)
  }, [attachmentsValue, attachmentsRefsKey])

  // Persist user-initiated attachment changes back to the parent. The parent stores
  // refs (path + name) and debounces the disk write, so we fire eagerly on every
  // change — add/remove/send-clear.
  const onAttachmentsChangeRef = React.useRef(onAttachmentsChange)
  onAttachmentsChangeRef.current = onAttachmentsChange
  React.useEffect(() => {
    if (skipPersistRef.current) {
      skipPersistRef.current = false
      return
    }
    onAttachmentsChangeRef.current?.(attachments)
  }, [attachments])

  // Optimistic state for source selection - updates UI immediately before IPC round-trip completes
  const [optimisticSourceSlugs, setOptimisticSourceSlugs] = React.useState(enabledSourceSlugs)

  // Sync from prop when server state changes (reconciles after IPC or on external updates)
  // Use content comparison (not reference) to avoid infinite loops with empty arrays
  const prevEnabledSourceSlugsRef = React.useRef(enabledSourceSlugs)
  React.useEffect(() => {
    const prev = prevEnabledSourceSlugsRef.current
    const changed = enabledSourceSlugs.length !== prev.length ||
      enabledSourceSlugs.some((slug, i) => slug !== prev[i])

    if (changed) {
      setOptimisticSourceSlugs(enabledSourceSlugs)
      prevEnabledSourceSlugsRef.current = enabledSourceSlugs
    }
  }, [enabledSourceSlugs])

  // Sync from parent when inputValue changes externally (e.g., switching sessions)
  const prevInputValueRef = React.useRef(coerceInputText(inputValue))
  React.useEffect(() => {
    if (inputValue === undefined) return
    const nextInputValue = coerceInputText(inputValue)
    if (nextInputValue !== prevInputValueRef.current) {
      setInput(nextInputValue)
      prevInputValueRef.current = nextInputValue
    }
  }, [inputValue])

  // Debounced sync to parent (saves draft without blocking typing)
  const syncTimeoutRef = React.useRef<NodeJS.Timeout | null>(null)
  const syncToParent = React.useCallback((value: string) => {
    if (!onInputChange) return
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
    syncTimeoutRef.current = setTimeout(() => {
      onInputChange(value)
      prevInputValueRef.current = value
    }, 300) // Debounce 300ms
  }, [onInputChange])

  // Sync immediately on unmount to preserve input across mode switches
  // Also cleanup any pending debounced sync
  const inputRef = React.useRef(input)
  inputRef.current = input // Keep ref in sync with state

  React.useEffect(() => {
    return () => {
      // Cancel pending debounced sync
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
      // Immediately sync current value to parent on unmount
      // This preserves input when switching to structured input (e.g., permission request)
      if (onInputChange && inputRef.current !== prevInputValueRef.current) {
        onInputChange(inputRef.current)
      }
    }
  }, [onInputChange])

  const [isDraggingOver, setIsDraggingOver] = React.useState(false)
  const [loadingCount, setLoadingCount] = React.useState(0)
  const [sourceDropdownOpen, setSourceDropdownOpen] = React.useState(false)
  const [isFocused, setIsFocused] = React.useState(false)
  const [inputMaxHeight, setInputMaxHeight] = React.useState(540)

  // Double-Esc interrupt: show warning overlay on first Esc, interrupt on second
  const { showEscapeOverlay } = useEscapeInterrupt()

  // Calculate max height: min(66% of window height, 540px)
  React.useEffect(() => {
    const updateMaxHeight = () => {
      const maxFromWindow = Math.floor(window.innerHeight * 0.66)
      setInputMaxHeight(Math.min(maxFromWindow, 540))
    }
    updateMaxHeight()
    window.addEventListener('resize', updateMaxHeight)
    return () => window.removeEventListener('resize', updateMaxHeight)
  }, [])

  const dragCounterRef = React.useRef(0)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const sourceButtonRef = React.useRef<HTMLButtonElement>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)

  // Merge refs for RichTextInput
  const internalInputRef = React.useRef<RichTextInputHandle>(null)
  const richInputRef = externalInputRef || internalInputRef

  // Track last caret position for focus restoration (e.g., after permission mode popover closes)
  const lastCaretPositionRef = React.useRef<number | null>(null)

  // POO-620 PSH-01 — the open composer float reports its highlighted row
  // (listbox id + option id) here; the editor div points at both through
  // aria-controls / aria-activedescendant so screen readers follow the
  // highlight while the caret stays in the input. Null whenever no float is
  // open (each float reports null on close) → no attributes on the editor.
  // POO-620 审查 P3-3: while a float is OPEN its listId is always reported —
  // only optionId may be null (the zero-row faces keep aria-controls alive).
  const [composerAriaActive, setComposerAriaActive] = React.useState<{ listId: string; optionId: string | null } | null>(null)
  // POO-620 审查 P3-1 — per-instance list ids: two same-screen composers (a
  // second docked input) must not render duplicate listbox ids. React.useId()
  // supplies the instance suffix; the stable prefix stays the anchor for
  // tests and readers.
  const mentionListId = `composer-mention-list-${React.useId()}`
  const assetListId = `composer-asset-list-${React.useId()}`
  const labelListId = `composer-label-list-${React.useId()}`
  const handleComposerActiveOptionChange = React.useCallback(
    (active: { listId: string; optionId: string | null } | null, listId: string) => {
      setComposerAriaActive(prev => {
        // POO-620 审查 P3-4 — an identical report keeps the previous object
        // identity, so React bails out of the needless re-render.
        if (active && prev && prev.listId === active.listId && prev.optionId === active.optionId) return prev
        // POO-620 审查 P3-2 — a live report always wins; a close (null) clears
        // only when the CLOSING list owns the current report. Otherwise the
        // later-in-JSX float's stale null landed after an earlier float's
        // fresh report in the same commit and wiped the live aria wiring
        // (last-writer-wins: # → @ left the editor without aria-controls
        // while the @ menu was open).
        if (active) return active
        return prev?.listId === listId ? null : prev
      })
    },
    [],
  )
  const handleMentionActiveOptionChange = React.useCallback(
    (active: { listId: string; optionId: string | null } | null) => handleComposerActiveOptionChange(active, mentionListId),
    [handleComposerActiveOptionChange, mentionListId],
  )
  const handleAssetActiveOptionChange = React.useCallback(
    (active: { listId: string; optionId: string | null } | null) => handleComposerActiveOptionChange(active, assetListId),
    [handleComposerActiveOptionChange, assetListId],
  )
  const handleLabelActiveOptionChange = React.useCallback(
    (active: { listId: string; optionId: string | null } | null) => handleComposerActiveOptionChange(active, labelListId),
    [handleComposerActiveOptionChange, labelListId],
  )

  // Listen for craft:insert-text events (generic mechanism for inserting text into input)
  // Used by components that want to pre-fill the input with text.
  // POO-567 review P1-4: `mode: 'if-empty'` — the plan card's revise prefill.
  // A draft that already has content means the user is WRITING their
  // feedback, so the insert only FOCUSES (never overwrites); an empty draft
  // gets the lead-in. The default stays full-replace (the file-editor
  // handoff channel depends on it).
  React.useEffect(() => {
    const handleInsertText = (e: CustomEvent<{ text: string; sessionId?: string; mode?: 'replace' | 'if-empty' }>) => {
      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      if (e.detail?.mode === 'if-empty' && inputRef.current.trim().length > 0) {
        // Focus only — the user's in-progress feedback stays untouched.
        setTimeout(() => {
          richInputRef.current?.focus()
        }, 0)
        return
      }

      const text = coerceInputText(e.detail?.text)
      setInput(text)
      syncToParent(text)
      // Focus the input after inserting
      setTimeout(() => {
        richInputRef.current?.focus()
        // Move cursor to end
        richInputRef.current?.setSelectionRange(text.length, text.length)
      }, 0)
    }

    window.addEventListener('craft:insert-text', handleInsertText as EventListener)
    return () => window.removeEventListener('craft:insert-text', handleInsertText as EventListener)
  }, [sessionId, isFocusedPanel, syncToParent, richInputRef])

  const clearInputDraft = React.useCallback(() => {
    setInput('')
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
    onInputChange?.('')
    prevInputValueRef.current = ''
  }, [onInputChange])

  const handleToggleModelVision = useModelVisionToggle()

  const consumeInputDraftSnapshot = React.useCallback((): string => {
    const snapshot = input.trim()
    clearInputDraft()
    return snapshot
  }, [input, clearInputDraft])

  type PlanApprovalEventDetail = {
    sessionId?: string
    planPath?: string
    includeDraftInput?: boolean
    source?: string
  }

  // Listen for craft:approve-plan events (used by ResponseCard's Accept Plan button)
  // This disables safe mode AND submits the message in one action
  // Only process events for this session (sessionId must match)
  React.useEffect(() => {
    const handleApprovePlan = async (e: CustomEvent<PlanApprovalEventDetail>) => {
      // Only handle if this event is for our session
      if (e.detail?.sessionId && e.detail.sessionId !== sessionId) {
        return
      }

      const shouldIncludeDraft = e.detail?.includeDraftInput !== false
      const draftInput = shouldIncludeDraft ? consumeInputDraftSnapshot() : ''
      const text = buildPlanApprovalMessage({
        planPath: e.detail?.planPath,
        draftInput,
      })

      // POO-565 U4 (D2/D3): the accept exit runs FIRST — overlay OFF, base
      // mode untouched, plan message marked accepted, event + persistence via
      // the main process. The approval continuation message follows.
      // Review P2-4: awaited like the approve-plan-with-compact handler below,
      // so the resolution lands before the continuation message is sent.
      if (sessionId && e.detail?.planPath) {
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'resolvePlanReview',
          action: 'accept',
          planPath: e.detail.planPath,
        })
      }

      // POO-569 B2: the approved-plan marker lands BEFORE the message goes out
      // (写入标记先于发消息) — the reinjection lifecycle keys off this marker.
      // No planPath in the event → skip (未批准的计划不注入).
      // Review P1-4: AWAITED — fire-and-forget could let the approval message
      // reach the worker before the marker was persisted, so a compaction
      // racing this accept would miss the plan.
      // Review round-3 P2: a FAILED marker write must not swallow the accept
      // click — log it and keep sending (a silent no-op accept is worse than
      // an approval without the reinjection pin).
      if (sessionId && e.detail?.planPath) {
        try {
          await window.electronAPI.sessionCommand(sessionId, {
            type: 'setApprovedPlan',
            planPath: e.detail.planPath,
          })
        } catch (error) {
          console.error('[FreeFormInput] Failed to set approved plan marker before approval send:', error)
        }
      }

      onSubmit(text, undefined)
    }

    window.addEventListener('craft:approve-plan', handleApprovePlan as unknown as EventListener)
    return () => window.removeEventListener('craft:approve-plan', handleApprovePlan as unknown as EventListener)
    // POO-565 review P2-4: permissionMode/onPermissionModeChange are no longer
    // read in this handler (the accept exit no longer touches the base mode) —
    // dropped from the deps.
  }, [sessionId, onSubmit, consumeInputDraftSnapshot])

  // Listen for craft:approve-plan-with-compact events (Accept & Compact option)
  // This compacts the conversation first, then executes the plan.
  // The pending state is persisted to survive page reloads (CMD+R).
  React.useEffect(() => {
    const handleApprovePlanWithCompact = async (e: CustomEvent<PlanApprovalEventDetail>) => {
      // Only handle if this event is for our session
      if (e.detail?.sessionId && e.detail.sessionId !== sessionId) {
        return
      }

      const planPath = e.detail?.planPath
      const shouldIncludeDraft = e.detail?.includeDraftInput !== false
      const draftInputSnapshot = shouldIncludeDraft ? consumeInputDraftSnapshot() : ''

      // POO-565 U4 (D2/D3): the accept exit closes the overlay AT CLICK TIME
      // (and marks the plan accepted) — then the pending execution state and
      // the compaction flow proceed in the existing order.
      if (sessionId && planPath) {
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'resolvePlanReview',
          action: 'accept',
          planPath,
        })
      }

      // Persist the pending plan execution state BEFORE sending /compact.
      // This allows reload recovery if CMD+R happens during compaction.
      if (sessionId) {
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'setPendingPlanExecution',
          planPath: planPath ?? '',
          draftInputSnapshot,
        })
        // POO-569 B2: the approved-plan marker ALSO lands before the /compact
        // (写入标记先于发消息) — the compaction this button triggers is a
        // manual one and injects nothing itself; the NEXT turn's reinjection
        // reads this marker. No planPath → skip (未批准的计划不注入).
        if (planPath) {
          // Review round-3 P2-5: aligned with the first handler — a marker
          // write failure must not silently swallow the accept-and-compact
          // click (the plan file is still on disk; reinjection is best-effort).
          try {
            await window.electronAPI.sessionCommand(sessionId, {
              type: 'setApprovedPlan',
              planPath,
            })
          } catch (error) {
            console.error('[FreeFormInput] setApprovedPlan failed before accept-and-compact', error)
          }
        }
      }

      // Send /compact to trigger compaction
      onSubmit('/compact', undefined)

      // Set up a one-time listener for compaction complete.
      // This handles the normal case (no reload during compaction).
      const handleCompactionComplete = async (compactEvent: CustomEvent<{ sessionId?: string }>) => {
        // Only handle if this is for our session
        if (compactEvent.detail?.sessionId !== sessionId) {
          return
        }

        // Remove the listener (one-time use)
        window.removeEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)

        const executionMessage = buildPlanApprovalMessage({
          planPath,
          draftInput: draftInputSnapshot,
        })
        onSubmit(executionMessage, undefined)

        // Clear the pending state since we just sent the execution message
        if (sessionId) {
          await window.electronAPI.sessionCommand(sessionId, {
            type: 'clearPendingPlanExecution',
          })
        }
      }

      window.addEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)
    }

    window.addEventListener('craft:approve-plan-with-compact', handleApprovePlanWithCompact as unknown as EventListener)
    return () => window.removeEventListener('craft:approve-plan-with-compact', handleApprovePlanWithCompact as unknown as EventListener)
  }, [sessionId, permissionMode, onPermissionModeChange, onSubmit, consumeInputDraftSnapshot])

  // POO-415: the submit callback is read through a ref at call time — the
  // caller's handleSubmit is un-memoized, so listing it as a dependency made
  // this effect re-run on EVERY render and each run performed a synchronous
  // getPendingPlanExecution round trip. The effect now re-arms only when the
  // session changes; the compaction-complete listener is unchanged.
  const pendingPlanSubmitRef = React.useRef(onSubmit)
  pendingPlanSubmitRef.current = onSubmit

  // Reload recovery: Check for pending plan execution on mount.
  // If the page reloaded after compaction completed (awaitingCompaction = false),
  // we need to send the plan execution message that was interrupted by the reload.
  // Also listen for compaction-complete in case CMD+R happened during compaction.
  React.useEffect(() => {
    if (!sessionId) return

    let hasExecuted = false

    const isExpectedReconnectError = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error)
      return message.includes('Connection closed')
        || message.includes('Client disconnected')
        || message.includes('transport')
        || message.includes('socket')
    }

    const executePendingPlan = async () => {
      if (hasExecuted) return

      try {
        const pending = await window.electronAPI.getPendingPlanExecution(sessionId)
        if (!pending || pending.awaitingCompaction || pending.executionDispatched) return

        // Mark dispatched before sending so reload recovery does not double-submit
        // the same plan if onSubmit succeeds but cleanup fails during a reconnect.
        await window.electronAPI.sessionCommand(sessionId, {
          type: 'markPendingPlanExecutionDispatched',
        })

        // Compaction completed but we never sent the execution message (page reloaded).
        // Send it now and clear the pending state.
        hasExecuted = true
        const executionMessage = buildPlanApprovalMessage({
          planPath: pending.planPath,
          draftInput: pending.draftInputSnapshot,
        })
        pendingPlanSubmitRef.current(executionMessage, undefined)

        await window.electronAPI.sessionCommand(sessionId, {
          type: 'clearPendingPlanExecution',
        })
      } catch (error) {
        if (!isExpectedReconnectError(error)) {
          console.error('[FreeFormInput] Failed to resume pending plan execution:', error)
        }
      }
    }

    // Check immediately on mount (handles case where compaction already completed)
    executePendingPlan()

    // Also listen for compaction-complete in case CMD+R happened during compaction.
    // When compaction finishes after reload, this listener will trigger execution.
    const handleCompactionComplete = async (e: CustomEvent<{ sessionId: string }>) => {
      if (e.detail?.sessionId !== sessionId) return
      // Small delay to ensure markCompactionComplete has been called
      await new Promise(resolve => setTimeout(resolve, 100))
      executePendingPlan()
    }

    window.addEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)
    return () => {
      window.removeEventListener('craft:compaction-complete', handleCompactionComplete as unknown as EventListener)
    }
  }, [sessionId])

  // Listen for craft:focus-input events (restore focus after popover/dropdown closes)
  React.useEffect(() => {
    const handleFocusInput = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string }>).detail
      const targetSessionId = detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      if (targetSessionId) {
        clearPendingFocusForSession(targetSessionId)
      }

      richInputRef.current?.focus()
      // Restore caret position if saved, then clear it (one-shot)
      if (lastCaretPositionRef.current !== null) {
        richInputRef.current?.setSelectionRange(
          lastCaretPositionRef.current,
          lastCaretPositionRef.current
        )
        lastCaretPositionRef.current = null
      }
    }

    window.addEventListener('craft:focus-input', handleFocusInput)
    return () => window.removeEventListener('craft:focus-input', handleFocusInput)
  }, [sessionId, isFocusedPanel, richInputRef])

  // Recover queued focus requests after session switch/mount races.
  React.useEffect(() => {
    if (!consumePendingFocusForSession(sessionId)) return

    setTimeout(() => {
      richInputRef.current?.focus()
    }, 0)
  }, [sessionId, richInputRef])

  // Get the next available number for a pasted file prefix (e.g., pasted-image-1, pasted-image-2)
  const getNextPastedNumber = (
    prefix: 'image' | 'text' | 'file',
    existingAttachments: FileAttachment[]
  ): number => {
    const pattern = new RegExp(`^pasted-${prefix}-(\\d+)\\.`)
    let maxNum = 0
    for (const att of existingAttachments) {
      const match = att.name.match(pattern)
      if (match) {
        maxNum = Math.max(maxNum, parseInt(match[1], 10))
      }
    }
    return maxNum + 1
  }

  // Listen for craft:paste-files events (for global paste when input not focused)
  React.useEffect(() => {
    const handlePasteFiles = async (e: CustomEvent<{ files: File[]; sessionId?: string }>) => {
      if (disabled) return

      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return

      const { files } = e.detail
      if (!files || files.length === 0) return

      setLoadingCount(prev => prev + files.length)

      // Pre-assign sequential names using ref to avoid race conditions
      let nextImageNum = getNextPastedNumber('image', attachmentsRef.current)
      const fileNames: string[] = files.map(file => {
        if (!file.name || file.name === 'image.png' || file.name === 'image.jpg' || file.name === 'blob') {
          const ext = file.type.split('/')[1] || 'png'
          return `pasted-image-${nextImageNum++}.${ext}`
        }
        return file.name
      })

      for (let i = 0; i < files.length; i++) {
        try {
          const attachment = await readFileAsAttachment(files[i], fileNames[i])
          if (attachment) {
            setAttachments(prev => [...prev, attachment])
          } else {
            // readFileAsAttachment resolves null when the FileReader fails
            toast.error(t('toast.attachmentFailed', { name: fileNames[i] }))
          }
        } catch (error) {
          console.error('[FreeFormInput] Failed to process pasted file:', error)
          toast.error(t('toast.attachmentFailed', { name: fileNames[i] }))
        }
        setLoadingCount(prev => prev - 1)
      }

      // Focus the input after adding attachments
      richInputRef.current?.focus()
    }

    window.addEventListener('craft:paste-files', handlePasteFiles as unknown as EventListener)
    return () => window.removeEventListener('craft:paste-files', handlePasteFiles as unknown as EventListener)
  }, [disabled, sessionId, isFocusedPanel, richInputRef, t])

  // Build active commands list for slash command menu
  const activeCommands = React.useMemo(() => {
    const active: SlashCommandId[] = []
    // Add the currently active permission mode (POO-565: two base modes)
    if (permissionMode === 'ask') active.push('ask')
    else if (permissionMode === 'allow-all') active.push('allow-all')
    return active
  }, [permissionMode])

  // Handle slash command selection (mode/feature commands)
  const handleSlashCommand = React.useCallback((commandId: SlashCommandId) => {
    if (commandId === 'ask') onPermissionModeChange?.('ask')
    else if (commandId === 'allow-all') onPermissionModeChange?.('allow-all')
    else if (commandId === 'compact' && !isProcessing) onSubmit('/compact', undefined)
  }, [onPermissionModeChange, isProcessing, onSubmit])

  // Handle folder selection from slash command menu
  const handleSlashFolderSelect = React.useCallback((path: string) => {
    if (onWorkingDirectoryChange) {
      setRecentFolders(addRecentWorkingDir(path, workspaceId))
      onWorkingDirectoryChange(path)
    }
  }, [onWorkingDirectoryChange, workspaceId])

  // Get recent folders and home directory for slash menu and mention menu
  const [recentFolders, setRecentFolders] = React.useState<string[]>([])
  const [homeDir, setHomeDir] = React.useState<string>('')

  React.useEffect(() => {
    setRecentFolders(getRecentWorkingDirs(workspaceId))
    window.electronAPI?.getHomeDir?.().then((dir: string) => {
      if (dir) setHomeDir(dir)
    })
  }, [workspaceId])

  // Inline slash command hook (modes, features, folders, and — POO-305 D3 —
  // the project's prompt group)
  const inlineSlash = useInlineSlashCommand({
    inputRef: richInputRef,
    onSelectCommand: handleSlashCommand,
    onSelectFolder: handleSlashFolderSelect,
    activeCommands,
    recentFolders,
    homeDir,
    promptTemplates,
    // POO-402 U4 (rule 15): the `/` panel lists the callable skills too.
    skills: composerSkills,
  })

  // Handle mention selection (sources, skills, files)
  const handleMentionSelect = React.useCallback((item: MentionItem) => {
    // For sources: enable the source immediately
    if (item.type === 'source' && item.source && onSourcesChange) {
      const slug = item.source.config.slug
      if (!optimisticSourceSlugs.includes(slug)) {
        const newSlugs = [...optimisticSourceSlugs, slug]
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }

    // Files via @ mention in text are sufficient context for the agent.
    // Skills also don't need special handling beyond text insertion.
  }, [optimisticSourceSlugs, onSourcesChange])

  // Inline mention hook (for skills, sources, and files)
  const inlineMention = useInlineMention({
    inputRef: richInputRef,
    skills,
    sources,
    basePath: workingDirectory,
    onSelect: handleMentionSelect,
    // Use workspace slug (not UUID) for SDK skill qualification
    workspaceId: workspaceSlug,
    // POO-618 P2-5: same source as the menu's onOpenWorkingDirectory below —
    // the start face's tail row exists only when the badge can actually open.
    canOpenWorkingDirectory: !!onWorkingDirectoryChange,
  })

  // POO-618 定案 Q2 — the zero-content non-project start: the generic `@`
  // menu's 「设置工作目录后可搜文件」 row closes the menu and opens the
  // toolbar working-directory badge popover through this CONTROLLED open
  // signal (an incrementing counter — never a global DOM query).
  const [workingDirectoryOpenSignal, setWorkingDirectoryOpenSignal] = React.useState(0)
  const openWorkingDirectoryFromMentionMenu = React.useCallback(() => {
    inlineMention.close()
    setWorkingDirectoryOpenSignal((signal) => signal + 1)
  }, [inlineMention])

  // POO-196: latest project-asset reference callback (no stale closure; the
  // draft itself is read through the prop in submitMessage).
  const onProjectAssetRefsChangeRef = React.useRef(onProjectAssetRefsChange)
  onProjectAssetRefsChangeRef.current = onProjectAssetRefsChange

  // Queue a picked @ project asset as a draft chip (deduped per asset+version).
  const handleProjectAssetPick = React.useCallback((hit: AssetMentionHit) => {
    onProjectAssetRefsChangeRef.current?.((projectAssetRefsValue ?? []).some((draft) =>
      draft.assetId === hit.assetId && draft.version === hit.version,
    )
      ? (projectAssetRefsValue ?? [])
      : [...(projectAssetRefsValue ?? []), { assetId: hit.assetId, version: hit.version, name: hit.name }])
  }, [projectAssetRefsValue])

  // Apply the post-pick text (the @query token stripped) back into the composer.
  const handleProjectAssetPickApply = React.useCallback((value: string, cursorPosition: number) => {
    setInput(value)
    syncToParent(value)
    setTimeout(() => {
      richInputRef.current?.focus()
      richInputRef.current?.setSelectionRange(cursorPosition, cursorPosition)
    }, 0)
  }, [syncToParent])

  // POO-196 consensus S-11: the skill/source groups ride INSIDE the project
  // asset popover as extra sections, so the single-token skill/source mention
  // that predates POO-196 stays reachable from the same `@` surface. The file
  // section is excluded — project sessions already have the asset group — and
  // filtered rows keep the generic menu's ranking so both surfaces agree.
  const assetMentionCloseRef = React.useRef<() => void>(() => {})
  // The generic select handler is declared further down (it needs the whole
  // inlineMention hook); the extra rows call it through this holder.
  const inlineMentionSelectRef = React.useRef<(item: MentionItem) => void>(() => {})
  // POO-196 review R-1: the extra rows are picked while the asset trigger owns
  // the `@`, so they go through the LIVE-value select (handleSelectAt) instead
  // of the stale-snapshot path — declared further down, held here.
  const inlineMentionSelectAtRef = React.useRef<(item: MentionItem) => void>(() => {})
  const assetMentionExtraSections = React.useMemo<AssetMentionExtraSection[]>(() => {
    const assetSections = filterSections(
      inlineMention.sections.filter((section) => section.id !== 'files'),
      inlineMention.filter,
    )
    const byType = new Map<MentionItemType, MentionItem[]>()
    for (const section of assetSections) {
      for (const item of section.items) {
        if (item.type !== 'skill' && item.type !== 'source') continue
        const bucket = byType.get(item.type)
        if (bucket) bucket.push(item)
        else byType.set(item.type, [item])
      }
    }
    return (['skill', 'source'] as const)
      .filter((type) => (byType.get(type)?.length ?? 0) > 0)
      .map((type) => ({
        id: type === 'skill' ? 'skills' : 'sources',
        label: t(type === 'skill' ? 'projectContext.mention.groupSkills' : 'projectContext.mention.groupSources'),
        items: (byType.get(type) ?? []).map((item) => ({
          id: `${type}:${item.id}`,
          label: item.label,
          description: item.description ?? null,
          pick: () => {
            // Close the asset popover first: the mention insertion replaces the
            // `@query` token, which no longer matches the asset trigger, but the
            // popover state is only told about changes through its own handler.
            // R-1: the insertion itself goes through the LIVE-value select — the
            // generic path trusts this hook's committed trigger snapshot, which
            // is stale while the asset popover owns the `@` and used to reset
            // the whole composer text.
            assetMentionCloseRef.current()
            inlineMentionSelectAtRef.current(item)
          },
        })),
      }))
  }, [inlineMention.sections, inlineMention.filter, t])

  // POO-196: the @ project-asset mention owns the plain `@` trigger in project
  // sessions. The hook stays mounted everywhere but inert (enabled=false)
  // unless the parent wired projectAssetMention.
  const assetMention = useAssetMention({
    enabled: !!projectAssetMention,
    inputRef: richInputRef,
    search: projectAssetMention?.search ?? (async () => ({ degraded: false, hits: [] })),
    // POO-618 定案 Q1: the 资料货架 — a bare `@` pulls the project's default
    // list into the popover before any query exists.
    listDefault: projectAssetMention?.listDefault,
    onPick: handleProjectAssetPick,
    applyInputValue: handleProjectAssetPickApply,
    extraSections: assetMentionExtraSections,
  })
  assetMentionCloseRef.current = assetMention.close

  // Inline label menu hook (for #labels)
  const handleLabelSelect = React.useCallback((labelId: string) => {
    onLabelAdd?.(labelId)
  }, [onLabelAdd])

  const inlineLabel = useInlineLabelMenu({
    inputRef: richInputRef,
    labels,
    sessionLabels,
    onSelect: handleLabelSelect,
    sessionStatuses,
    activeStateId: currentSessionStatus,
  })

  // "Add New Label" handler: cleans up the #trigger text and opens a controlled
  // EditPopover so the user can describe the label before the agent creates it.
  const [addLabelPopoverOpen, setAddLabelPopoverOpen] = React.useState(false)
  const [addLabelPrefill, setAddLabelPrefill] = React.useState('')
  const handleAddLabel = React.useCallback((prefill: string) => {
    if (!workspaceRootPath) return

    // Remove the #trigger text from input
    const cleaned = inlineLabel.handleSelect('')
    setInput(cleaned)
    syncToParent(cleaned)
    inlineLabel.close()

    // Store the prefill text (e.g., "Test" from "#Test") to pre-fill the popover
    // Format: "Add new label {prefill}" so user can just press enter or modify
    setAddLabelPrefill(prefill ? t('labels.addNewLabel', { prefill }) : '')

    // Open the EditPopover for label creation
    setAddLabelPopoverOpen(true)
  }, [workspaceRootPath, inlineLabel, syncToParent, t])

  // Memoize the add-label config so the EditPopover doesn't recreate on every render
  const addLabelEditConfig = React.useMemo(() => {
    if (!workspaceRootPath) return null
    return getEditConfig('add-label', workspaceRootPath)
  }, [workspaceRootPath])

  // ==========================================================================
  // POO-306 — the 「+」 unified entry (D1) and the `$` skill panel (D5)
  // ==========================================================================

  // 「+」 button + menu state (desktop float vs compact drawer).
  const plusButtonRef = React.useRef<HTMLButtonElement | null>(null)
  const [plusMenuOpen, setPlusMenuOpen] = React.useState(false)
  const [plusDrawerOpen, setPlusDrawerOpen] = React.useState(false)
  const closeComposerPlus = React.useCallback(() => {
    setPlusMenuOpen(false)
    setPlusDrawerOpen(false)
    // Focus returns to the composer (D1).
    richInputRef.current?.focus()
  }, [richInputRef])

  // D3: the badge renderer and the submit-time mention parser must recognize
  // the project callable skills the composer can insert — merged behind the
  // scenes; the generic `@` menu keeps the untouched `skills` prop (PLUS-08).
  // 复查 P2: with nothing to merge, return the ORIGINAL `skills` — same shape
  // as App.tsx's send-time merge. A re-created array here re-runs
  // RichTextInput's icon-preload effect (2×N IPC) on every keystroke.
  const badgeSkills = React.useMemo(
    () => (composerSkills.length === 0
      ? skills
      : [...skills, ...composerSkills.map(composerSkillAsLoadedSkill)]),
    [skills, composerSkills],
  )

  // POO-619 COR-04 — every "one mention badge at the caret" pick lands here:
  // the editor inserts the badge through execCommand('insertHTML') so
  // Chromium's native undo stack survives the pick (the old controlled
  // write-back rebuilt innerHTML and wiped it — ⌘Z after selecting an @ item
  // did nothing or swallowed the draft). The editor falls back to the old
  // controlled write when the DOM path is unavailable (markup environments),
  // and the value still flows through setInput/syncToParent then. POO-619 r2:
  // a NO-TRIGGER result (triggerStart -1, e.g. the `$`/`/` hooks' closed-state
  // snapshot) means nothing was spliced — writing it back would wipe the
  // draft, so the function returns before both writes.
  const applyMentionInsertion = React.useCallback((result?: { value: string; cursorPosition: number; triggerStart: number }) => {
    // POO-619 r2: no trigger resolved (or nothing spliced) → no write-back.
    if (!result || result.triggerStart < 0 || !result.value) return
    const appliedUndoable = !!richInputRef.current?.insertMentionBadge({
      triggerStart: result.triggerStart,
      nextValue: result.value,
      nextCaret: result.cursorPosition,
    })
    setInput(result.value)
    syncToParent(result.value)
    setTimeout(() => {
      richInputRef.current?.focus()
      // The undo-able insert already positioned the caret after the badge;
      // only the controlled-write fallback needs the explicit reposition.
      if (!appliedUndoable) {
        richInputRef.current?.setSelectionRange(result.cursorPosition, result.cursorPosition)
      }
    }, 0)
  }, [syncToParent, richInputRef])

  // Insert ONE skill mention at the live caret through the shared
  // insertMentionText path (used by both the `$` panel and the 「+」 pick).
  const insertComposerSkillAtCaret = React.useCallback((skill: ProjectCallableSkill) => {
    const element = richInputRef.current
    const liveValue = element?.value ?? inputRef.current
    const liveCursor = element ? element.selectionStart : liveValue.length
    // 复查 P3: the SAME MentionItem builder the `$` selection uses (one
    // insertion contract, no hand-rolled second copy).
    const item = composerSkillMentionItem(skill)
    const { value: nextValue, cursorPosition } = insertMentionText(liveValue, liveCursor, liveCursor, item)
    applyMentionInsertion({ value: nextValue, cursorPosition, triggerStart: liveCursor })
  }, [richInputRef, applyMentionInsertion])

  // D5 `$` selection: the hook returns the spliced value + caret; apply,
  // persist and refocus. The panel's onSelect lands HERE.
  const inlineSkill = useInlineSkillMention({
    inputRef: richInputRef as React.RefObject<SkillMentionInputElement | null>,
    skills: composerSkills,
  })

  // POO-306 D5/CMD-11 (复查 P2): IME-composing letters participate in the `$`
  // filter. The editor suppresses its regular `onInput` during composition,
  // so RichTextInput forwards the composing value+caret through
  // `onCompositionInput`. P2-2: the `/` panel joins — the composing pinyin
  // buffer behind `/zlbz` must filter the prompt group too. Still no
  // capitalization / smart-typography transforms, no controlled writes
  // mid-composition (both hooks only manage their own panel state).
  const handleCompositionInput = React.useCallback((value: string, cursorPosition: number) => {
    inlineSlash.handleInputChange(value, cursorPosition)
    inlineSkill.handleInputChange(value, cursorPosition)
  }, [inlineSlash, inlineSkill])

  // POO-306 复查 P2: the skills page opens as an overlay while the
  // conversation stays mounted, so mount/focus refetches never see its
  // 导入/启停/编辑/删除 changes. The composer's pickers are the callable
  // directory's ONLY consumers — refresh when one opens. No-op outside
  // project composers (nothing registered); concurrent fetches are deduped
  // in the atom.
  React.useEffect(() => {
    if (plusMenuOpen || plusDrawerOpen || inlineSkill.isOpen || inlineSlash.isOpen) {
      refreshProjectCallableSkills()
    }
  }, [plusMenuOpen, plusDrawerOpen, inlineSkill.isOpen, inlineSlash.isOpen])

  const handleInlineSkillSelect = React.useCallback((skill: ProjectCallableSkill) => {
    applyMentionInsertion(inlineSkill?.handleSelect(skill))
  }, [applyMentionInsertion, inlineSkill])

  // D1 「引用项目文件」: insert `@` at the caret and hand the trigger to the
  // EXISTING project-file popover (assetMention) — no second file picker.
  const openProjectFileMention = React.useCallback(() => {
    const element = richInputRef.current
    const liveValue = element?.value ?? inputRef.current
    const liveCursor = element ? element.selectionStart : liveValue.length
    const nextValue = `${liveValue.slice(0, liveCursor)}@${liveValue.slice(liveCursor)}`
    const nextCursor = liveCursor + 1
    setInput(nextValue)
    syncToParent(nextValue)
    setTimeout(() => {
      richInputRef.current?.focus()
      richInputRef.current?.setSelectionRange(nextCursor, nextCursor)
      // The popover owns `@` from this input change on (POO-196).
      assetMention.handleInputChanged(nextValue, nextCursor)
    }, 0)
  }, [richInputRef, syncToParent, assetMention])

  // Report height changes to parent (for external animation sync)
  React.useLayoutEffect(() => {
    if (!onHeightChange || !containerRef.current) return

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        onHeightChange(entry.contentRect.height)
      }
    })

    observer.observe(containerRef.current)
    return () => observer.disconnect()
  }, [onHeightChange])

  // POO-397 规则 01: the composer container's live width feeds the 等宽
  // panels (the 「+」 and `$` panels). ResizeObserver on the
  // container root; the state starts UNDEFINED and the panels clamp with a
  // safe default (480) when unknown — markup/happy-dom environments without
  // layout never produce a width (and a 0-width observation is ignored).
  const [composerWidth, setComposerWidth] = React.useState<number | undefined>(undefined)
  React.useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width
        if (Number.isFinite(width) && width > 0) setComposerWidth(width)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // In compact mode, immediately report collapsed height when the input is
  // collapsed during processing. This ensures smooth animation timing.
  // When the user expands (or processing ends), the ResizeObserver takes
  // over and reports the actual rendered height.
  React.useEffect(() => {
    if (!onHeightChange) return
    if (isCollapsedInCompact) {
      // Collapsed state - only bottom bar visible (~44px)
      onHeightChange(44)
    }
  }, [isCollapsedInCompact, onHeightChange])

  // Check if running in Electron environment (has electronAPI)
  const hasElectronAPI = typeof window !== 'undefined' && !!window.electronAPI

  // POO-330 (D2): folder chips whose bounded stats walk (describe with
  // includeFolderStats) is still in flight — the chip shows the folder icon,
  // the dropped name and 「正在统计…」 until the RPC returns (q4-a-counting).
  // Composer-local and transient: cleared in a finally, never persisted.
  const [countingFolders, setCountingFolders] = React.useState<Array<{ key: string; name: string }>>([])
  const countingFolderSeq = React.useRef(0)

  // POO-330 (D1-2): the path-flow gate — DECIDED BEFORE ANY READ. Only when
  // the file has a real OS path (OS drag-drop / file picker), the workspace
  // is NOT remote, and file:describeAttachment answers `file` + `allowed`
  // does the composer stage the attachment BY POSITION: metadata only, the
  // bytes never cross to the renderer. Every other case (paste, web-drag,
  // describe failure, out-of-scope / sensitive-list paths, remote workspace)
  // returns null and the existing base64 flow runs unchanged below.
  const tryPathFlowAttachment = async (file: File, overrideName?: string): Promise<FileAttachment | null> => {
    if (!hasElectronAPI || isRemoteWorkspace) return null
    // Capture the absolute OS path at attach time — the same webUtils-backed
    // capture readFileAsAttachment does; null for clipboard and web-drag.
    const realPath = window.electronAPI.getFilePath?.(file) ?? null
    if (!realPath || !isAbsolutePath(realPath)) return null
    try {
      // POO-330 (D2): fast probe first (includeFolderStats:false — lstat only,
      // no walk) so FILES never see the counting chip. A directory that is
      // allowed then shows 「正在统计…」 while the bounded stats walk runs.
      const described = await window.electronAPI.describeAttachment({ path: realPath, includeFolderStats: false })
      if (described.status === 'directory') {
        if (!described.allowed) return null
        const countingKey = `counting-folder-${++countingFolderSeq.current}`
        setCountingFolders(prev => [...prev, { key: countingKey, name: described.name }])
        try {
          const withStats = await window.electronAPI.describeAttachment({ path: realPath, includeFolderStats: true })
          if (withStats.status !== 'directory' || !withStats.allowed) return null
          return folderFlowAttachmentFromDescribe(withStats)
        } finally {
          setCountingFolders(prev => prev.filter(entry => entry.key !== countingKey))
        }
      }
      if (described.status !== 'file' || !described.allowed) return null
      return pathFlowAttachmentFromDescribe(described, overrideName)
    } catch {
      // Describe failure → the current base64 flow decides (and surfaces).
      return null
    }
  }

  // Shared helper: read a File, add as attachment, decrement loading count
  const processFileAttachment = async (file: File, overrideName?: string) => {
    const displayName = overrideName || file.name
    try {
      // POO-330 (D1-2): the gate runs first. A staged path-flow attachment
      // skips the FileReader entirely — its content is never read here.
      const pathFlowAttachment = await tryPathFlowAttachment(file, overrideName)
      if (pathFlowAttachment) {
        setAttachments(prev => [...prev, pathFlowAttachment])
        setLoadingCount(prev => prev - 1)
        return
      }
      const attachment = await readFileAsAttachment(file, overrideName)
      if (attachment) {
        setAttachments(prev => [...prev, attachment])
      } else {
        // readFileAsAttachment resolves null when the FileReader fails
        toast.error(t('toast.attachmentFailed', { name: displayName }))
      }
    } catch (error) {
      console.error('[FreeFormInput] Failed to read file:', error)
      toast.error(t('toast.attachmentFailed', { name: displayName }))
    }
    setLoadingCount(prev => prev - 1)
  }

  // File attachment handlers
  const handleAttachClick = () => {
    if (disabled) return
    fileInputRef.current?.click()
  }

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return

    const fileList = Array.from(files)
    setLoadingCount(prev => prev + fileList.length)

    for (const file of fileList) {
      await processFileAttachment(file)
    }

    // Reset input so re-selecting the same file triggers onChange again
    e.target.value = ''
  }

  const handleRemoveAttachment = (index: number) => {
    setAttachments(prev => prev.filter((_, i) => i !== index))
  }

  // Drag and drop handlers
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current++
    if (e.dataTransfer.types.includes('Files')) {
      setIsDraggingOver(true)
    }
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current--
    if (dragCounterRef.current === 0) {
      setIsDraggingOver(false)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }

  // Helper to read a File using FileReader API
  const readFileAsAttachment = async (file: File, overrideName?: string): Promise<FileAttachment | null> => {
    // Capture the absolute OS path at attach time. Works for <input type="file"> and
    // OS drag-drop; returns null for clipboard paste and web-drag (no disk origin).
    // When null, the draft layer falls back to persisting content inline (Track C).
    const realPath = hasElectronAPI ? window.electronAPI.getFilePath?.(file) ?? null : null

    return new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = async () => {
        const result = reader.result as ArrayBuffer
        // Chunked base64 encoding — btoa + reduce fails on large files (>1MB)
        // due to O(n²) string concatenation and browser string-length limits
        const bytes = new Uint8Array(result)
        let binary = ''
        const chunkSize = 8192
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)))
        }
        const base64 = btoa(binary)

        let type: FileAttachment['type'] = 'unknown'
        const fileName = overrideName || file.name
        if (file.type.startsWith('image/')) type = 'image'
        else if (file.type === 'application/pdf') type = 'pdf'
        else if (file.type.includes('text') || fileName.match(/\.(txt|md|json|js|ts|tsx|py|css|html)$/i)) type = 'text'
        else if (file.type.includes('officedocument') || fileName.match(/\.(docx?|xlsx?|pptx?)$/i)) type = 'office'

        const mimeType = file.type || 'application/octet-stream'

        // For text files, decode the ArrayBuffer as UTF-8 text
        let text: string | undefined
        if (type === 'text') {
          text = new TextDecoder('utf-8').decode(new Uint8Array(result))
        }

        let thumbnailBase64: string | undefined
        if (hasElectronAPI) {
          try {
            const thumb = await window.electronAPI.generateThumbnail(base64, mimeType)
            if (thumb) thumbnailBase64 = thumb
          } catch {
            // Thumbnail generation is optional, continue without it
          }
        }

        resolve({
          type,
          path: realPath ?? fileName,
          name: fileName,
          mimeType,
          base64,
          text,
          size: file.size,
          thumbnailBase64,
        })
      }
      reader.onerror = () => resolve(null)
      reader.readAsArrayBuffer(file)
    })
  }

  // Clipboard paste handler for files/images
  const handlePaste = async (e: React.ClipboardEvent) => {
    if (disabled) return

    const clipboardItems = e.clipboardData?.files
    if (!clipboardItems || clipboardItems.length === 0) return

    // We have files to process - prevent default text paste behavior
    e.preventDefault()

    const files = Array.from(clipboardItems)
    setLoadingCount(prev => prev + files.length)

    // Pre-assign sequential names using ref to avoid race conditions
    let nextImageNum = getNextPastedNumber('image', attachmentsRef.current)
    const fileNames: string[] = files.map(file => {
      if (!file.name || file.name === 'image.png' || file.name === 'image.jpg' || file.name === 'blob') {
        const ext = file.type.split('/')[1] || 'png'
        return `pasted-image-${nextImageNum++}.${ext}`
      }
      return file.name
    })

    for (let i = 0; i < files.length; i++) {
      await processFileAttachment(files[i], fileNames[i])
    }
  }

  // Handle long text paste - convert to file attachment
  const handleLongTextPaste = React.useCallback((text: string) => {
    const nextNum = getNextPastedNumber('text', attachmentsRef.current)
    const fileName = `pasted-text-${nextNum}.txt`
    const attachment: FileAttachment = {
      type: 'text',
      path: fileName,
      name: fileName,
      mimeType: 'text/plain',
      text: text,
      size: new Blob([text]).size,
    }
    setAttachments(prev => [...prev, attachment])
    // Light heads-up: the pasted text became a .txt attachment, not message
    // body — without this, users assume the text is directly in the message.
    toast.info(t('chatInput.pasteConvertedToFile', { name: fileName }))
    // Focus input after adding attachment
    richInputRef.current?.focus()
  }, [t]) // uses ref for attachments; t for the conversion toast copy

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current = 0
    setIsDraggingOver(false)
    if (disabled) return

    const files = Array.from(e.dataTransfer.files)
    setLoadingCount(files.length)

    for (const file of files) {
      await processFileAttachment(file)
    }
  }

  // POO-618 review r2 — the close callbacks are ALL stable (useCallback with
  // stable deps; the slash/skill ones transitively through
  // disarmLandingRerun's [] deps). submitMessage consumes THESE instead of
  // the per-render hook result objects, so its own identity — and the
  // craft:submit-input listener subscription in the effect below — stays
  // put across unrelated re-renders (a focus flip used to re-subscribe).
  const closeAssetMention = assetMention.close
  const closeInlineMention = inlineMention.close
  const closeInlineSlash = inlineSlash.close
  const closeInlineLabel = inlineLabel.close
  const closeInlineSkill = inlineSkill.close

  // Submit message - backend handles queueing and interruption
  const submitMessage = React.useCallback(() => {
    const hasContent = input.trim() || attachments.length > 0 || followUpItems.length > 0
    if (!hasContent || disabled) return false

    // Tutorial may disable sending to guide user through specific steps
    if (disableSend) return false

    // POO-196 UB2 (U11): the synchronous send-admission gate — the FIRST
    // thing a submit does after the content checks. It runs BEFORE the
    // mention/source side effects below, the draft
    // clears, and before ChatDisplay's onSubmit marks the follow-up
    // annotations as sent, so a refused send (project entry mid-flight)
    // leaves text, attachments, references and annotation
    // markers untouched. Click, Enter/⌘Enter and programmatic
    // craft:submit-input all pass through this single gate.
    if (submitGate && !submitGate()) return false

    // POO-618 P0-1: a send is a commit — every floating panel closes in the
    // SAME beat as the draft clears (asset popover, generic @, slash, #, $,
    // 「+」 menu/drawer). The refused paths above (empty draft, disabled,
    // submitGate rejection, disableSend) keep the panels: the user is still
    // composing. Enter/⌘Enter/click/programmatic sends all ride this path.
    closeAssetMention()
    closeInlineMention()
    closeInlineSlash()
    closeInlineLabel()
    closeInlineSkill()
    setPlusMenuOpen(false)
    if (compactMode) setPlusDrawerOpen(false)

    // Parse all @mentions (skills, sources, folders). POO-306 D3: the skill
    // slugs include the project callable skills the composer can insert, so
    // a picked `$` / 「+」 mention rides THIS message.
    const skillSlugs = badgeSkills.map(s => s.slug)
    const sourceSlugs = sources.map(s => s.config.slug)
    const mentions = parseMentions(input, skillSlugs, sourceSlugs)

    // Enable any mentioned sources that aren't already enabled
    if (mentions.sources.length > 0 && onSourcesChange) {
      const newSlugs = [...new Set([...optimisticSourceSlugs, ...mentions.sources])]
      if (newSlugs.length > optimisticSourceSlugs.length) {
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }

    const attachmentSnapshot = attachments

    const elementSnapshot = elementReferencesValue

    // POO-196: picked project-asset mentions ride with THIS send; an empty
    // queue sends nothing (the send chain accepts an omission).
    const projectAssetSnapshot = projectAssetRefsValue

    // POO-450: captured file-selection references ride with THIS send.
    const fileSelectionSnapshot = fileSelectionRefsValue
    onSubmit(
      input.trim(),
      attachmentSnapshot.length > 0 ? attachmentSnapshot : undefined,
      mentions.skills.length > 0 ? mentions.skills : undefined,
      elementSnapshot && elementSnapshot.length > 0 ? elementSnapshot : undefined,
      projectAssetSnapshot && projectAssetSnapshot.length > 0 ? projectAssetSnapshot : undefined,
      fileSelectionSnapshot && fileSelectionSnapshot.length > 0 ? fileSelectionSnapshot : undefined
    )
    setInput('')
    setAttachments([])
    // POO-135: references ride with THIS send; the user's typed text was
    // never touched by removals, and the queue clears only after the
    // submission has been handed off (App clears its mirror on failure paths).
    onElementReferencesChangeRef.current?.([])
    onProjectAssetRefsChangeRef.current?.([])
    onFileSelectionRefsChangeRef.current?.([])
    // Clear draft immediately (cancel any pending debounced sync)
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current)
    onInputChange?.('')
    onAttachmentsChange?.([])
    prevInputValueRef.current = ''

    // Restore focus after state updates
    requestAnimationFrame(() => {
      richInputRef.current?.focus()
    })

    return true
  }, [input, attachments, followUpItems, disabled, disableSend, submitGate, onInputChange, onAttachmentsChange, onSubmit, badgeSkills, sources, optimisticSourceSlugs, onSourcesChange, onWorkingDirectoryChange, homeDir, elementReferencesValue, projectAssetRefsValue, fileSelectionRefsValue, closeAssetMention, closeInlineMention, closeInlineSlash, closeInlineLabel, closeInlineSkill, setPlusMenuOpen, setPlusDrawerOpen, compactMode])

  // Listen for craft:submit-input events (simulate pressing the Send button)
  React.useEffect(() => {
    const handleSubmitInput = (e: CustomEvent<{ sessionId?: string }>) => {
      const targetSessionId = e.detail?.sessionId
      if (!shouldHandleScopedInputEvent({ sessionId, isFocusedPanel, targetSessionId })) return
      submitMessage()
    }

    window.addEventListener('craft:submit-input', handleSubmitInput as EventListener)
    return () => window.removeEventListener('craft:submit-input', handleSubmitInput as EventListener)
  }, [sessionId, isFocusedPanel, submitMessage])

  // POO-618 staging CM-06 (验收 3 次复现) — Q5 的最后一块：「+」面板开着时焦点
  // 被移进面板（composer-plus-menu 的 open effect → panelRef.focus()），keydown
  // 的目标是面板而非编辑器，编辑器的 React onKeyDown（上面 handleKeyDown，唯一
  // 的 ⌘Enter 发送处理器）收不到；面板自己的 useFlatPanelKeyboard 对修饰键组合
  // （L4 守卫）直接放行不拦截——放行后没人接，⌘Enter 就此蒸发，发送死锁。
  // 修法：任一浮层打开时，在 document 捕获阶段接住 ⌘/Ctrl+Enter，直接进发送门
  // （菜单让路，Q5：任何时刻直接发送）。compact 的 Drawer 打开同理覆盖
  // （plusDrawerOpen）。
  // 防双发：编辑器仍握有事件时不接——焦点在编辑器（activeElement 是编辑器元素）
  // 或事件目标落在编辑器内，都由 handleKeyDown 的发送分支负责，同一次按键只发
  // 一次。IME 组字期间的按键属于输入法，不路由。浮层全关即卸载监听（依赖收口）。
  React.useEffect(() => {
    const overlayOpen = plusMenuOpen || plusDrawerOpen
      || assetMention.isOpen || inlineMention.isOpen
      || inlineSlash.isOpen || inlineLabel.isOpen || inlineSkill.isOpen
    if (!overlayOpen) return
    const handleCmdEnter = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
      if (e.isComposing) return
      const editorElement = richInputRef.current?.element
      if (editorElement) {
        if (document.activeElement === editorElement) return
        if (editorElement.contains(e.target as Node)) return
      }
      e.preventDefault()
      submitMessage()
    }
    document.addEventListener('keydown', handleCmdEnter, true)
    return () => document.removeEventListener('keydown', handleCmdEnter, true)
  }, [plusMenuOpen, plusDrawerOpen, assetMention.isOpen, inlineMention.isOpen, inlineSlash.isOpen, inlineLabel.isOpen, inlineSkill.isOpen, submitMessage, richInputRef])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    submitMessage()
  }

  const handleStop = (silent = false) => {
    onStop?.(silent)
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // IME composition keys belong to the input method FIRST: Enter confirms
    // the candidate, Esc cancels the composition, arrows walk the candidate
    // window. R-AT 真机实测：组合期间事件仍会以 isComposing:true 到达本处理器
    // （keyCode 13/27），而下面 @ 弹层/斜杠/# 菜单的路由不看 isComposing ——
    // 输入法确认键会被当成菜单选中。组合期间一概不做应用级按键路由
    // （发送逻辑另有 isComposing 守卫，行为不变）。
    if (e.nativeEvent.isComposing) {
      return
    }

    // POO-618 定案 Q5: ⌘/Ctrl+Enter is the SEND shortcut at every moment —
    // every floating panel (asset popover, generic @, slash, #, $, 「+」)
    // yields to it and the combo falls straight through to the send gate
    // below. (The panels' own listeners carry the matching guard so they
    // don't swallow or double-handle the released combo.)
    const modifierEnter = e.key === 'Enter' && (e.metaKey || e.ctrlKey)

    // POO-196: the @ project-asset popover owns navigation/selection keys
    // while it floats — route keydowns there FIRST.
    if (!modifierEnter && assetMention.handleKeyDown(e)) {
      e.preventDefault()
      return
    }

    // Don't submit when mention menu is open AND has visible content
    if (inlineMention.isOpen) {
      // POO-618 P2-6: a Tab with the menu open never moves focus out of the
      // composer — with rows the menu's listener picks the highlighted row,
      // without them the key is swallowed here (it used to escape through the
      // zero-row fall-through and blur the draft). POO-619 r2: Shift+Tab is
      // NOT this Tab — its app-level semantic is the permission/plan tier
      // switch (the placeholder copy), so it falls through.
      if (e.key === 'Tab' && !e.shiftKey) e.preventDefault()
      // POO-618 Q6 + P2-5: the router reads the FILTERED row count (same
      // source the menu renders with) and the start face's tail row — with
      // zero rows and no tail, Enter/Tab/arrows fall through to the send
      // gate (POO-618 定案 Q6: a no-result Enter sends); with the tail they
      // belong to the menu's own listener (Enter/Tab raise the badge).
      const hasVisibleContent = inlineMention.filteredCount > 0 || inlineMention.selectableTail
      if (!modifierEnter && hasVisibleContent && (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // These keys are handled by the InlineMentionMenu component
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineMention.close()
        return
      }
    }

    // Don't submit when slash command menu is open - let it handle the Enter key
    if (inlineSlash.isOpen) {
      if (!modifierEnter && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // These keys are handled by the InlineSlashCommand component
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineSlash.close()
        return
      }
    }

    // Don't submit when label menu is open - let it handle navigation keys
    if (inlineLabel.isOpen) {
      if (!modifierEnter && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineLabel.close()
        return
      }
    }

    // POO-306 D5: while the `$` skill panel floats, nav/selection keys belong
    // to it (the panel's document listener acts; Enter must NOT send). This
    // branch sits AFTER the slash/label branches and BEFORE the send gate.
    if (inlineSkill.isOpen) {
      if (!modifierEnter && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        inlineSkill.close()
        return
      }
    }

    // POO-306 D1: while the 「+」 menu floats, its keys route to the menu's
    // own document listener — never to the send gate. POO-618 Q5: ⌘/Ctrl+Enter
    // is the exception — the old branch preventDefault'ed even that combo,
    // deadlocking the send while the panel was open. POO-619 r2 实际语义:
    // while the panel floats the FOCUS sits on the panel, so the composer
    // never sees the panel rows' keys here — Shift+Enter reaches the panel's
    // own listener (the vaul drawer handles its own keys the same way); this
    // branch is the composer-side belt for the moments the editor still owns
    // the event. POO-619 r2 P2-3: Shift+Tab stays an app-level key too — its
    // semantic is the permission/plan tier switch (placeholder copy), never a
    // swallowed Tab.
    if (plusMenuOpen) {
      const shiftNewline = e.key === 'Enter' && e.shiftKey
      const shiftTab = e.key === 'Tab' && e.shiftKey
      if (!modifierEnter && !shiftNewline && !shiftTab && ['Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) {
        e.preventDefault()
        return
      }
    }

    // Skip submission during IME composition - user is confirming composed characters, not sending
    // Handle send key based on user preference:
    // - 'enter': Enter sends (Shift+Enter for newline)
    // - 'cmd-enter': ⌘/Ctrl+Enter sends (Enter for newline)
    if (sendMessageKey === 'enter') {
      // Enter sends, Shift+Enter adds newline
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
      // Also allow Cmd/Ctrl+Enter to send (power user shortcut)
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
    } else {
      // cmd-enter mode: ⌘/Ctrl+Enter sends, plain Enter adds newline
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault()
        submitMessage()
      }
      // Plain Enter is allowed to pass through (adds newline)
    }
    if (e.key === 'Escape') {
      // POO-414 review: a zero-row trigger query (`$fb` / `/zlbz`) arms a
      // pinyin-landing rerun in the slash/skill hooks while their panel is
      // CLOSED — this Esc must count as an explicit dismiss (close() disarms
      // the rerun) or the landing would pop a ghost panel over the draft.
      // Unconditional and idempotent: with a panel OPEN the branches above
      // already closed it and returned, so this only clears the armed rerun.
      inlineSlash.close()
      inlineSkill.close()
      // Skip blur if a popover/overlay is open — let the overlay handle ESC instead.
      // This prevents the input from consuming ESC when focus gets pulled back here
      // while a popover is still visible (portal DOM isolation means the event won't
      // reach the popover's DismissableLayer otherwise).
      if (!hasOpenOverlay()) {
        richInputRef.current?.blur()
      }
    }
  }

  // Handle input changes from RichTextInput
  const handleInputChange = React.useCallback((value: string) => {
    const nextValue = coerceInputText(value)
    // Get previous input value before updating state
    const prevValue = inputRef.current

    setInput(nextValue)
    syncToParent(nextValue) // Debounced sync to parent for draft persistence

    // Sync source selection when mentions are removed from input
    if (onSourcesChange) {
      const sourceSlugs = sources.map(s => s.config.slug)

      // Parse mentions from previous and current input
      const prevMentions = parseMentions(prevValue, [], sourceSlugs)
      const currMentions = parseMentions(nextValue, [], sourceSlugs)

      // Remove sources that were mentioned before but not anymore
      const removedSources = prevMentions.sources.filter(slug => !currMentions.sources.includes(slug))
      if (removedSources.length > 0) {
        const newSlugs = optimisticSourceSlugs.filter(slug => !removedSources.includes(slug))
        setOptimisticSourceSlugs(newSlugs)
        onSourcesChange(newSlugs)
      }
    }
  }, [syncToParent, sources, optimisticSourceSlugs, onSourcesChange])

  // Handle input with cursor position (for menu detection). POO-619 r2:
  // `inputType` rides along from the editor — history frames
  // (historyUndo/historyRedo) replay the restored text and must NOT re-run
  // the transforms below, or ⌘Z loops against them forever.
  const handleRichInput = React.useCallback((value: string, cursorPosition: number, inputType?: string) => {
    const nextValue = coerceInputText(value)

    // Update inline slash command state
    inlineSlash.handleInputChange(nextValue, cursorPosition)

    // POO-196 consensus S-11: the project-asset mention and the generic
    // skill/source mention now share ONE surface, so BOTH hooks track every
    // input change. While the asset trigger is active the generic menu is
    // suppressed at render time (below) instead of being force-closed here —
    // force-closing threw away its live sections and made the single-token
    // skill/source mention unreachable.
    const assetMentionActive = assetMention.handleInputChanged(nextValue, cursorPosition)
    if (!assetMentionActive) {
      // Update inline mention state (for @mentions - skills, sources, folders)
      inlineMention.handleInputChange(nextValue, cursorPosition)
    }

    // Update inline label state (for #labels)
    inlineLabel.handleInputChange(nextValue, cursorPosition)

    // POO-306 D5: the `$` skill panel tracks every input change (its own
    // trigger rule; closes itself when nothing matches).
    inlineSkill.handleInputChange(nextValue, cursorPosition)

    // POO-619 r2: a ⌘Z/⌘⇧Z restore replays the restored text through this
    // handler. Re-applying auto-capitalize / smart typography on it would
    // fight the user's undo (⌘Z can never win the loop). The hook feeds above
    // stay; only the transforms skip.
    const isHistoryRestore = inputType === 'historyUndo' || inputType === 'historyRedo'

    // Auto-capitalize first letter (but not for slash commands, @mentions, or #labels)
    // Only if autoCapitalisation setting is enabled
    let newValue = nextValue
    if (!isHistoryRestore && autoCapitalisation && nextValue.length > 0 && nextValue.charAt(0) !== '/' && nextValue.charAt(0) !== '@' && nextValue.charAt(0) !== '#') {
      const capitalizedFirst = nextValue.charAt(0).toUpperCase()
      if (capitalizedFirst !== nextValue.charAt(0)) {
        // POO-619 COR-04: apply through the editor's execCommand path so the
        // native undo stack survives (the old controlled write-back rebuilt
        // innerHTML and cleared it — ⌘Z could not undo the capitalization).
        // The editor's input event re-publishes the transformed text through
        // the normal onChange flow. Falls back to the write when the DOM path
        // is unavailable (markup environments).
        const applied = richInputRef.current?.applyLocalTextEdit({
          start: 0,
          end: 1,
          replacement: capitalizedFirst,
          caret: cursorPosition,
        })
        if (applied) {
          return
        }
        newValue = capitalizedFirst + nextValue.slice(1)
        // Set cursor position BEFORE state update so it's used when useEffect syncs the value
        richInputRef.current?.setSelectionRange(cursorPosition, cursorPosition)
        setInput(newValue)
        syncToParent(newValue)
        return
      }
    }

    if (isHistoryRestore) {
      return
    }

    // Apply smart typography (-> to →, etc.)
    const typography = applySmartTypography(nextValue, cursorPosition)
    if (typography.replaced) {
      // POO-619 COR-04: same undo-able path as the auto-capitalize above.
      if (typography.start !== undefined && typography.end !== undefined && typography.replacement !== undefined) {
        const applied = richInputRef.current?.applyLocalTextEdit({
          start: typography.start,
          end: typography.end,
          replacement: typography.replacement,
          caret: typography.cursor,
        })
        if (applied) {
          return
        }
      }
      newValue = typography.text
      // Set cursor position BEFORE state update so it's used when useEffect syncs the value
      richInputRef.current?.setSelectionRange(typography.cursor, typography.cursor)
      setInput(newValue)
      syncToParent(newValue)
    }
  }, [inlineSlash, inlineMention, inlineLabel, assetMention, inlineSkill, syncToParent, autoCapitalisation])

  // Handle inline slash command selection (removes the /command text)
  const handleInlineSlashCommandSelect = React.useCallback((commandId: SlashCommandId) => {
    const newValue = inlineSlash.handleSelectCommand(commandId)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineSlash, syncToParent])

  // POO-305 D3 (CMD-04): picking a prompt removes the typed `/filter` token
  // and inserts `/名称 ` at the START of the body — identical to typing it
  // by hand, so send-time expansion (D2) sees a message-leading invocation.
  // The caret lands right after the inserted name + separator.
  const handleInlineSlashPromptSelect = React.useCallback((name: string) => {
    const cleaned = inlineSlash.handleSelectPrompt(name)
    const invocation = formatPromptInvocation(name)
    const newValue = `${invocation}${cleaned}`
    setInput(newValue)
    syncToParent(newValue)
    const caret = invocation.length
    setTimeout(() => {
      richInputRef.current?.focus()
      richInputRef.current?.setSelectionRange(caret, caret)
    }, 0)
  }, [inlineSlash, syncToParent])

  // POO-402 U4 (rule 16): picking a SKILL in the `/` panel replaces the
  // typed `/filter` with the `[skill:slug] ` mention (the hook's
  // handleSelectSkill splices at the `/` trigger) — apply, persist, refocus
  // with the caret right after the inserted badge. Same close-out shape as
  // handleInlineSkillSelect. L1 + POO-619 r2: the slashStart<0 branch returns
  // the UNCHANGED snapshot with triggerStart -1 — applyMentionInsertion's
  // guard refuses it (no trigger, no write-back), so the draft is untouched.
  const handleInlineSlashSkillSelect = React.useCallback((skill: ProjectCallableSkill) => {
    applyMentionInsertion(inlineSlash?.handleSelectSkill(skill))
  }, [applyMentionInsertion, inlineSlash])

  // Handle inline slash folder selection (inserts a directory badge)
  const handleInlineSlashFolderSelect = React.useCallback((path: string) => {
    const newValue = inlineSlash.handleSelectFolder(path)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineSlash, syncToParent])

  // POO-305 D4: the 「+」 menu's prompt props take the menu's own shape
  // (ComposerPlusPromptTemplate) — keyed by name, which is unique per project
  // (CMD-08) and stable within one loaded directory.
  const plusPromptTemplates = React.useMemo(
    () => promptTemplates?.map(prompt => ({ id: prompt.name, name: prompt.name, description: prompt.description })),
    [promptTemplates],
  )

  // Handle inline mention selection (inserts appropriate mention text)
  const handleInlineMentionSelect = React.useCallback((item: MentionItem) => {
    applyMentionInsertion(inlineMention?.handleSelect(item))
  }, [applyMentionInsertion, inlineMention])
  inlineMentionSelectRef.current = handleInlineMentionSelect

  // POO-196 review R-1: the asset popover's skill/source rows insert with the
  // LIVE composer value + caret (read off the element, not this hook's stale
  // snapshot), so the mention replaces the `@query` token in place and the rest
  // of the draft survives. Keyboard (Enter/Tab) and pointer picks share this
  // closure through the extra rows' pick().
  const handleInlineMentionSelectAt = React.useCallback((item: MentionItem) => {
    const element = richInputRef.current
    const liveValue = element?.value ?? input
    const liveCursor = element ? element.selectionStart : liveValue.length
    applyMentionInsertion(inlineMention?.handleSelectAt(liveValue, liveCursor, item))
  }, [applyMentionInsertion, inlineMention, input])
  inlineMentionSelectAtRef.current = handleInlineMentionSelectAt

  // Handle inline label selection (removes the #label text from input)
  const handleInlineLabelSelect = React.useCallback((labelId: string) => {
    const newValue = inlineLabel.handleSelect(labelId)
    setInput(newValue)
    syncToParent(newValue)
    richInputRef.current?.focus()
  }, [inlineLabel, syncToParent])

  // Handle inline state selection from # menu (removes #text, changes session state)
  const handleInlineStateSelect = React.useCallback((stateId: string) => {
    const newValue = inlineLabel.handleSelect('')
    setInput(newValue)
    syncToParent(newValue)
    if (sessionId) {
      onSessionStatusChange?.(sessionId, stateId)
    }
    richInputRef.current?.focus()
  }, [inlineLabel, syncToParent, sessionId, onSessionStatusChange])

  const followUpLayoutKey = React.useMemo(
    () => followUpItems.map(item => [
      item.id,
      item.index ?? '',
      item.noteLabel,
      item.selectedText,
      item.color ?? '',
    ].join('::')).join('|'),
    [followUpItems]
  )
  const previousFollowUpLayoutKeyRef = React.useRef<string | null>(null)
  const [animateFollowUpLayout, setAnimateFollowUpLayout] = React.useState(false)

  React.useEffect(() => {
    const previous = previousFollowUpLayoutKeyRef.current
    previousFollowUpLayoutKeyRef.current = followUpLayoutKey

    if (previous == null || previous === followUpLayoutKey) return

    setAnimateFollowUpLayout(true)
    const timer = window.setTimeout(() => {
      setAnimateFollowUpLayout(false)
    }, 220)

    return () => window.clearTimeout(timer)
  }, [followUpLayoutKey])

  const hasContent = input.trim() || attachments.length > 0 || followUpItems.length > 0

  // Pre-flight image-support check: warn when staged images would be silently
  // stripped by Pi SDK because the active custom-endpoint model is text-only.
  // Gate on pi_compat — built-in catalogs (anthropic/pi) are owned by the SDK
  // and we can't repair them from the UI here.
  const hasStagedImages = attachments.some(a => a.type === 'image' || a.mimeType?.startsWith('image/'))
  const showVisionWarning =
    hasStagedImages
    && !!effectiveConnectionDetails
    && isCompatProvider(effectiveConnectionDetails.providerType)
    && !modelSupportsImages(effectiveConnectionDetails, currentModel)

  return (
    <form onSubmit={handleSubmit}>
      <div
        ref={containerRef}
        className={cn(
          'overflow-hidden transition-all',
          // POO-221 D5: desktop column layout — the closed inline-menu anchors (inline-flex spans) otherwise leave an empty 22.5px line box above the editor.
          !compactMode && 'flex flex-col',
          // Container styling - only when not wrapped by InputContainer
          !unstyled && 'rounded-2xl shadow-middle',
          !unstyled && 'bg-background',
          isDraggingOver && 'ring-2 ring-foreground ring-offset-2 ring-offset-background bg-foreground/5'
        )}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        {/* POO-196 UB2 (U11): the persistent entry notice rides ABOVE the
        input — the waiting-time「正在打开项目…」prompt or the post-landing
        guidance. Render-only: the caller owns the content and clears it. */}
        {gateNotice && (
          <div
            role="status"
            data-testid="project-entry-send-notice"
            className="flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2 text-[13px] leading-5 text-info"
          >
            <svg viewBox="0 0 24 24" className="mt-0.5 h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 16v-4M12 8h.01" />
            </svg>
            {/* D3 复审小尾巴：正文文字 text-info-text，容器色留给图标。 */}
            <span className="min-w-0 flex-1 text-info-text">{gateNotice}</span>
          </div>
        )}

        {/* Inline Slash Command Autocomplete — POO-402 U4: flat panel, skills
            group included, pinned to the composer card (rule 12/14). */}
        <InlineSlashCommand
          open={inlineSlash.isOpen}
          onOpenChange={(open) => !open && inlineSlash.close()}
          sections={inlineSlash.sections}
          activeCommands={activeCommands}
          onSelectCommand={handleInlineSlashCommandSelect}
          onSelectFolder={handleInlineSlashFolderSelect}
          onSelectPrompt={handleInlineSlashPromptSelect}
          onSelectSkill={handleInlineSlashSkillSelect}
          filter={inlineSlash.filter}
          position={inlineSlash.position}
          composerRef={containerRef}
        />

        {/* Inline Mention Autocomplete (skills, sources, files) — suppressed
            while the POO-196 asset popover owns the same `@` caret: the two
            never float at once (consensus S-11). POO-618: a flat panel pinned
            to the composer card; the zero-row faces (working-directory start /
            type-to-search hint) ride the basePath + controlled badge signal. */}
        <InlineMentionMenu
          open={inlineMention.isOpen && !assetMention.isOpen}
          onOpenChange={(open) => !open && inlineMention.close()}
          sections={inlineMention.sections}
          onSelect={handleInlineMentionSelect}
          filter={inlineMention.filter}
          position={inlineMention.position}
          workspaceId={workspaceId}
          composerRef={containerRef}
          composerWidth={composerWidth}
          basePath={workingDirectory}
          onOpenWorkingDirectory={onWorkingDirectoryChange ? openWorkingDirectoryFromMentionMenu : undefined}
          listId={mentionListId}
          onActiveOptionChange={handleMentionActiveOptionChange}
        />

        {/* POO-196: @ project-asset mention popover (project sessions only) —
            POO-618: the bare-`@` shelf, the three face exits and the flat
            panel form pinned to the composer card. */}
        <AssetMentionPopover
          state={assetMention}
          onChoose={(hit) => assetMention.choose(hit)}
          onChooseExtra={(item) => item.pick()}
          onOpenLibrary={onOpenProjectFilesView}
          composerRef={containerRef}
          composerWidth={composerWidth}
          listId={assetListId}
          onActiveOptionChange={handleAssetActiveOptionChange}
        />

        {/* POO-402 U3: the inline `$` skill panel (project composer only —
            the panel renders only when its hook opened it). POO-402: a flat
            panel pinned to the composer card — skills only, no tabs, no
            prompts group (the `/` panel owns prompt invocation). */}
        <InlineSkillMention
          open={inlineSkill.isOpen}
          onOpenChange={(open) => !open && inlineSkill.close()}
          skills={composerSkills}
          filter={inlineSkill.filter}
          position={inlineSkill.position}
          onSelect={handleInlineSkillSelect}
          // 复查 F4: the panel's own footer rows do NOT close it — the host
          // closes the `$` panel BEFORE acting, the same beat the 「+」 host
          // uses (otherwise the project-skills page opens under a
          // still-floating panel).
          onCreateSkill={() => { inlineSkill.close(); onCreateSkill?.() }}
          composerWidth={composerWidth}
          // POO-402 规则 12: the panel pins to the composer card's top edge.
          composerRef={containerRef}
        />

        {/* POO-402 U2: the 「+」 flat panel (desktop float) and its compact
            drawer. POO-305's prompt props light the 常用提示词 group up. */}
        <ComposerPlusMenu
          open={plusMenuOpen && !compactMode}
          onOpenChange={(open) => { if (!open) closeComposerPlus(); else setPlusMenuOpen(true) }}
          anchorRef={plusButtonRef}
          // POO-402 规则 01: the panel pins to the composer card's top edge.
          composerRef={containerRef}
          // POO-397 规则 01: the panel is composer-equal-width.
          composerWidth={composerWidth}
          onUpload={() => { setPlusMenuOpen(false); handleAttachClick() }}
          onMentionFile={() => { setPlusMenuOpen(false); openProjectFileMention() }}
          skills={composerSkills}
          skillsLoadFailed={composerSkillsStatus?.loadFailed}
          onSkillsRetry={() => composerSkillsStatus?.retry()}
          onCreateSkill={() => { setPlusMenuOpen(false); onCreateSkill?.() }}
          onPickSkill={(skill) => insertComposerSkillAtCaret(skill)}
          // POO-305 D4: picking a prompt goes through the SAME insertion as
          // the `/` panel (D3); passing `promptTemplates` (non-project:
          // undefined) is what lights the 常用提示词 group up. P2-1: the
          // directory's degradation faces ride along.
          promptTemplates={plusPromptTemplates}
          promptsLoadFailed={composerPromptsStatus?.loadFailed}
          promptsLoading={composerPromptsStatus?.loading}
          onPromptsRetry={() => composerPromptsStatus?.retry?.()}
          onPickPrompt={(template) => handleInlineSlashPromptSelect(template.name)}
          // Absent host callback → the create row renders disabled (same
          // discipline as the skills layer's 添加 row).
          onCreatePrompt={onCreatePrompt
            ? () => { setPlusMenuOpen(false); onCreatePrompt?.() }
            : undefined}
        />
        <ComposerPlusDrawer
          open={plusDrawerOpen && compactMode}
          onOpenChange={(open) => {
            if (!open) setPlusDrawerOpen(false)
            else setPlusDrawerOpen(true)
          }}
          // 修正单 2 N2: the composer re-takes focus when the drawer's close
          // animation ENDS — the drawer forwards Radix's onCloseAutoFocus beat
          // here (the previous immediate + 350ms timer raced vaul's 0.5s
          // animation and never survived it). Covers every close path,
          // including the drawer rows' direct setPlusDrawerOpen(false).
          onRequestComposerFocus={() => richInputRef.current?.focus()}
          onUpload={() => { setPlusDrawerOpen(false); handleAttachClick() }}
          onMentionFile={() => { setPlusDrawerOpen(false); openProjectFileMention() }}
          skills={composerSkills}
          skillsLoadFailed={composerSkillsStatus?.loadFailed}
          onSkillsRetry={() => composerSkillsStatus?.retry()}
          onCreateSkill={() => { setPlusDrawerOpen(false); onCreateSkill?.() }}
          onPickSkill={(skill) => insertComposerSkillAtCaret(skill)}
          // POO-305 D4: same prompts surface in the compact drawer (P2-1:
          // degradation faces included).
          promptTemplates={plusPromptTemplates}
          promptsLoadFailed={composerPromptsStatus?.loadFailed}
          promptsLoading={composerPromptsStatus?.loading}
          onPromptsRetry={() => composerPromptsStatus?.retry?.()}
          onPickPrompt={(template) => handleInlineSlashPromptSelect(template.name)}
          onCreatePrompt={onCreatePrompt
            ? () => { setPlusDrawerOpen(false); onCreatePrompt?.() }
            : undefined}
        />

        {/* Inline Label & State Autocomplete (#labels / #states) — POO-618:
            pure form migration to the flat panel pinned to the composer card. */}
        <InlineLabelMenu
          open={inlineLabel.isOpen}
          onOpenChange={(open) => !open && inlineLabel.close()}
          items={inlineLabel.items}
          onSelect={handleInlineLabelSelect}
          onAddLabel={handleAddLabel}
          filter={inlineLabel.filter}
          position={inlineLabel.position}
          states={inlineLabel.states}
          activeStateId={inlineLabel.activeStateId}
          onSelectState={handleInlineStateSelect}
          composerRef={containerRef}
          composerWidth={composerWidth}
          listId={labelListId}
          onActiveOptionChange={handleLabelActiveOptionChange}
        />

        {/* Controlled EditPopover for "Add New Label" — opens when user selects
            the option from the # menu with no matches.
            Spread the full config so optional fields like `inlineExecution`,
            `displayLabel`, and `displayLabelKey` reach the popover. The previous
            cherry-pick dropped `inlineExecution: true`, which made the popover
            fall back to the same-window deep-link path; that worked inside
            Electron but launched the desktop app from the WebUI via `poloai://`.
            Match the AppShell pattern (which already uses spread). */}
        {addLabelEditConfig && (
          <EditPopover
            trigger={<span className="absolute top-0 left-0 w-0 h-0 overflow-hidden" />}
            open={addLabelPopoverOpen}
            onOpenChange={setAddLabelPopoverOpen}
            {...addLabelEditConfig}
            defaultValue={addLabelPrefill}
            secondaryAction={workspaceRootPath ? {
              label: t('common.editFile'),
              filePath: `${workspaceRootPath}/labels/config.json`,
            } : undefined}
            side="top"
            align="start"
          />
        )}

        {/* Pre-flight image-support warning — only for pi_compat connections
            where the renderer can both detect text-only models and offer to
            flip the per-model supportsImages override on the spot. POO-286
            review R2: admin-managed connections get NO "enable" action — the
            save is server-refused ("Admin-managed connections can only be
            changed by syncing with Admin"), so the button would only ever
            error (e.g. glm-5.3 / deepseek-v4-pro in managed spaces). The
            banner itself still shows. */}
        {showVisionWarning && effectiveConnectionDetails && (
          <ImageSupportWarningBanner
            modelName={currentModelDisplayName}
            {...(effectiveConnectionDetails.managedBy !== 'admin' && {
              onEnable: () => handleToggleModelVision(effectiveConnectionDetails.slug, currentModel, true),
            })}
          />
        )}

        {/* Attachment Preview */}
        <AttachmentPreview
          attachments={attachments}
          onRemove={handleRemoveAttachment}
          disabled={disabled}
          loadingCount={loadingCount}
          storing={storingAttachments}
          counting={countingFolders}
        />

        {/* POO-135: picked web element references queued for the next send.
            Removable one by one; the user's typed text is never touched. */}
        {elementReferencesValue && elementReferencesValue.length > 0 && (
          <div className="px-3 pt-2.5">
            <ElementReferenceChips
              mode="draft"
              references={elementReferencesValue}
              onRemove={(id) => {
                onElementReferencesChangeRef.current?.(
                  (elementReferencesValue ?? []).filter((r) => r.id !== id),
                )
              }}
            />
          </div>
        )}

        {/* POO-196: picked project-asset references queued for the next send. */}
        {projectAssetRefsValue && projectAssetRefsValue.length > 0 && (
          <div className="px-3 pt-2.5">
            <ProjectAssetDraftChips
              drafts={projectAssetRefsValue}
              onRemove={(assetId) => {
                onProjectAssetRefsChangeRef.current?.(
                  (projectAssetRefsValue ?? []).filter((r) => r.assetId !== assetId),
                )
              }}
            />
          </div>
        )}

        {/* POO-450 (U8): captured file-selection references queued for the
            next send (the mini input's handoff lands here). Removable one by
            one; the user's typed text is never touched. */}
        {fileSelectionRefsValue && fileSelectionRefsValue.length > 0 && (
          <div className="px-3 pt-2.5">
            <FileSelectionReferenceChips
              mode="draft"
              references={fileSelectionRefsValue}
              onRemove={(id) => {
                onFileSelectionRefsChangeRef.current?.(
                  (fileSelectionRefsValue ?? []).filter((r) => r.id !== id),
                )
              }}
            />
          </div>
        )}

        {/* Follow-up context chips */}
        <AnimatePresence initial={false}>
          {followUpItems.length > 0 && (
            <motion.div
              key="follow-up-chips"
              layout={animateFollowUpLayout}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18, ease: [0.2, 0, 0.2, 1] }}
              className="overflow-hidden"
            >
              <motion.div layout={animateFollowUpLayout} className="px-3 pt-3.5 pb-0">
                <motion.div layout={animateFollowUpLayout} className="flex flex-wrap gap-1">
                  <AnimatePresence initial={false}>
                    {followUpItems.map((item, idx) => {
                      const chipIndex = item.index ?? idx + 1
                      const tooltipText = item.selectedText.trim() || t('chat.selectedText')
                      const selectedExcerpt = formatFollowUpChipText(item.selectedText, t('chat.selectedText'), 50)
                      const noteExcerpt = formatFollowUpChipText(item.noteLabel, t('chat.followUp'), 50)

                      return (
                        <motion.button
                          key={item.id}
                          type="button"
                          layout={animateFollowUpLayout}
                          initial={{ opacity: 0, y: 6, scale: 0.98 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, y: -4, scale: 0.98 }}
                          transition={{ duration: 0.16, ease: [0.2, 0, 0.2, 1] }}
                          className="inline-flex max-w-full items-center gap-1.5 overflow-hidden rounded-md bg-foreground/2 pl-1.5 pr-2 py-1 text-[14px] text-foreground/80 select-none transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring client-material-fg-secondary"
                          onClick={(event) => {
                            const rect = event.currentTarget.getBoundingClientRect()
                            onFollowUpClick?.(item, {
                              x: rect.left + rect.width / 2,
                              y: rect.top - 8,
                            })
                          }}
                        >
                          <Tooltip delayDuration={250}>
                            <TooltipTrigger asChild>
                              <span
                                role="button"
                                tabIndex={0}
                                className="inline-flex h-4 min-w-4 cursor-pointer items-center justify-center rounded-sm bg-background px-0.5 text-[14px] font-medium text-foreground shadow-minimal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                onMouseDown={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                }}
                                onClick={(event) => {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  onFollowUpIndexClick?.(item)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    onFollowUpIndexClick?.(item)
                                  }
                                }}
                              >
                                {chipIndex}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-[420px] break-words text-xs">
                              {tooltipText}
                            </TooltipContent>
                          </Tooltip>
                          <span className="min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap pr-0.5 text-left">
                            <span className="italic text-foreground/60 client-material-fg-muted">{selectedExcerpt}</span>
                            <span className="mx-1 text-foreground/40 client-material-fg-muted">·</span>
                            <span>{noteExcerpt}</span>
                          </span>
                        </motion.button>
                      )
                    })}
                  </AnimatePresence>
                </motion.div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Rich Text Input with inline mention badges */}
        {/* In compact mode, hide input while the agent is processing — until the
            user clicks / hovers the collapsed bar to expand it back. */}
        {!isCollapsedInCompact && (
        <RichTextInput
          ref={richInputRef}
          value={input}
          onChange={handleInputChange}
          onInput={handleRichInput}
          onCompositionInput={handleCompositionInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onLongTextPaste={handleLongTextPaste}
          onFocus={() => { setIsFocused(true); onFocusChange?.(true) }}
          onBlur={() => {
            // Save caret position before losing focus (for restoration via craft:focus-input)
            lastCaretPositionRef.current = richInputRef.current?.selectionStart ?? null
            setIsFocused(false)
            onFocusChange?.(false)
          }}
          placeholder={effectivePlaceholder}
          disabled={disabled}
          skills={badgeSkills}
          sources={sources}
          workspaceId={workspaceSlug}
          // POO-221 D5: the desktop composer starts at ~two lines (64px);
          // compact keeps its original footprint. Shared RichTextInput —
          // one instance serves both layouts.
          className={cn(
            'pl-5 pr-4 overflow-y-auto',
            compactMode ? 'pt-4 pb-3 min-h-[88px]' : 'pt-3 pb-2 min-h-[64px]',
          )}
          style={{ maxHeight: inputMaxHeight }}
          data-tutorial="chat-input"
          spellCheck={spellCheck}
          // POO-620 PSH-01 — the editor stays the single focus point; the open
          // float's highlighted row rides aria-activedescendant (and the list
          // via aria-controls) so screen readers announce highlight moves.
          // optionId is null on the zero-row faces — the attribute goes away.
          aria-controls={composerAriaActive?.listId}
          aria-activedescendant={composerAriaActive?.optionId ?? undefined}
        />
        )}

        {/* Bottom Row: Controls - wrapped in relative container for status slot overlay */}
        <div className="relative">
          {/* Status slot overlay - escape interrupt (highest priority), browser status, etc. */}
          <ToolbarStatusSlot
            showEscapeOverlay={isProcessing && showEscapeOverlay}
            // The desktop-only persistent interrupt hint; the compact toolbar
            // is too squeezed for an ambient line.
            showEscHint={isProcessing && !compactMode}
            sessionId={sessionId}
          />

          {/* U13: the small help content — every row is a REAL capability of
              this user's platform/preferences (see projectHelpRows); Esc
              closes and refocuses the composer (capture listener above). */}
          {projectComposer && projectInputHelpOpen && (
            <div
              data-testid="project-composer-help-content"
              role="dialog"
              aria-label={t('project.entry.inputHelp')}
              className="absolute bottom-full right-2 z-20 mb-2 w-[320px] rounded-xl border border-border bg-background p-[12px] shadow-middle"
            >
              <p className="m-0 mb-[6px] text-[12px] font-semibold text-foreground">{t('project.entry.inputHelp')}</p>
              <ul className="m-0 flex list-none flex-col gap-[4px] p-0">
                {projectHelpRows.map(row => (
                  <li key={row} className="text-[12px] leading-[1.5] text-muted-foreground">{row}</li>
                ))}
              </ul>
            </div>
          )}

          <div className={cn("flex items-center gap-1 px-2", compactMode ? "py-2" : "py-1.5 border-t border-border/50")}>
          {/* Hidden file input for attach button (shared by compact and desktop) */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleFileInputChange}
          />

          {/* Compact mode: permission mode drawer + standard icon badges for attach/sources/working dir.
              Wrapper absorbs all squeeze so the model label truncates first and the send button stays
              anchored to the right (polo-ai-oss#798). overflow-hidden is safe — Radix Drawer /
              dropdowns inside render via portals, so they aren't clipped. */}
          {compactMode && (
          <div className="flex items-center gap-1 min-w-0 shrink overflow-hidden">
          {onPermissionModeChange && (
            <CompactPermissionModeSelector
              permissionMode={permissionMode}
              onPermissionModeChange={onPermissionModeChange}
              planMode={planMode}
              onPlanModeChange={onPlanModeChange}
            />
          )}
          {/* POO-306 D1/D8: the compact toolbar's 「+」 entry — same menu in
              drawer form. Non-project composers keep the paperclip badge. */}
          {projectComposer ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid="composer-plus-button"
                  aria-label={t('chat.plusButton')}
                  disabled={disabled}
                  onClick={() => {
                    setPlusMenuOpen(false)
                    setPlusDrawerOpen(open => !open)
                  }}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('chat.plusButton')}</TooltipContent>
            </Tooltip>
          ) : (
            <FreeFormInputContextBadge
              icon={<Paperclip className="h-4 w-4" />}
              label={attachments.length > 0
                ? t("chat.filesCount", { count: attachments.length })
                : t("chat.attach")
              }
              isExpanded={false}
              hasSelection={attachments.length > 0}
              showChevron={false}
              onClick={handleAttachClick}
              tooltip={t("chat.attachFilesTooltip")}
              disabled={disabled}
            />
          )}

          {onSourcesChange && (
            <div className="relative shrink min-w-0">
              <FreeFormInputContextBadge
                buttonRef={sourceButtonRef}
                icon={
                  optimisticSourceSlugs.length === 0 ? (
                    <DatabaseZap className="h-4 w-4" />
                  ) : (
                    <div className="flex items-center -ml-0.5">
                      {(() => {
                        const enabledSources = sources.filter(s => optimisticSourceSlugs.includes(s.config.slug))
                        const displaySources = enabledSources.slice(0, 3)
                        const remainingCount = enabledSources.length - 3
                        return (
                          <>
                            {displaySources.map((source, index) => (
                              <div
                                key={source.config.slug}
                                className={cn("relative h-5 w-5 rounded-sm bg-background shadow-minimal flex items-center justify-center", index > 0 && "-ml-1")}
                                style={{ zIndex: index + 1 }}
                              >
                                <SourceAvatar source={source} size="xs" />
                              </div>
                            ))}
                            {remainingCount > 0 && (
                              <div
                                className="-ml-1 h-5 w-5 rounded-sm bg-background shadow-minimal flex items-center justify-center text-[14px] font-medium text-muted-foreground"
                                style={{ zIndex: displaySources.length + 1 }}
                              >
                                +{remainingCount}
                              </div>
                            )}
                          </>
                        )
                      })()}
                    </div>
                  )
                }
                label={
                  optimisticSourceSlugs.length === 0
                    ? t("chat.sourcesTooltip")
                    : (() => {
                        const enabledSources = sources.filter(s => optimisticSourceSlugs.includes(s.config.slug))
                        if (enabledSources.length === 1) return enabledSources[0].config.name
                        return t("chat.sourcesCount", { count: enabledSources.length })
                      })()
                }
                isExpanded={false}
                hasSelection={optimisticSourceSlugs.length > 0}
                showChevron={false}
                isOpen={sourceDropdownOpen}
                disabled={disabled}
                onClick={() => setSourceDropdownOpen(prev => !prev)}
                tooltip={t("chat.sourcesTooltip")}
              />
              <CompactSourceSelector
                open={sourceDropdownOpen}
                onOpenChange={setSourceDropdownOpen}
                sources={sources}
                selectedSlugs={optimisticSourceSlugs}
                onToggleSlug={(slug) => {
                  const isEnabled = optimisticSourceSlugs.includes(slug)
                  const newSlugs = isEnabled
                    ? optimisticSourceSlugs.filter(currentSlug => currentSlug !== slug)
                    : [...optimisticSourceSlugs, slug]
                  setOptimisticSourceSlugs(newSlugs)
                  onSourcesChange?.(newSlugs)
                }}
              />
            </div>
          )}
          {onWorkingDirectoryChange && (
            <CompactWorkingDirectorySelector
              workingDirectory={workingDirectory}
              onWorkingDirectoryChange={onWorkingDirectoryChange}
              sessionFolderPath={sessionFolderPath}
              isEmptySession={false}
              workspaceId={workspaceId}
              // P1-4: the compact drawer opens through the same controlled
              // signal as the desktop badge — the `@` start face's tail row.
              openSignal={workingDirectoryOpenSignal}
            />
          )}
          </div>
          )}

          {/* Desktop: full badges row with labels and working directory */}
          {!compactMode && (
          <div className="flex items-center gap-1 min-w-32 shrink overflow-hidden">
          {/* 1. Attach Files Badge — POO-306 D1: in the project composer the
              paperclip becomes the 「+」 unified entry (upload moves INTO the
              menu as its first row); every other input keeps the paperclip. */}
          {projectComposer ? (
            /* The anchor ref sits on a plain wrapper span — NOT on the
               TooltipTrigger child: Radix's Slot re-attaches the child
               subtree across renders and a same-commit layout effect can
               observe a detached node (POO-306 harness-proven). The span is
               geometrically identical (inline-flex, same toolbar slot). */
            <span ref={plusButtonRef} className="inline-flex">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    data-testid="composer-plus-button"
                    aria-label={t('chat.plusButton')}
                    aria-expanded={plusMenuOpen}
                    disabled={disabled}
                    onClick={() => {
                      setPlusDrawerOpen(false)
                      setPlusMenuOpen(open => !open)
                    }}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{t('chat.plusButton')}</TooltipContent>
              </Tooltip>
            </span>
          ) : (
            <FreeFormInputContextBadge
              icon={<Paperclip className="h-4 w-4" />}
              label={attachments.length > 0
                ? t("chat.filesCount", { count: attachments.length })
                : t("chat.attachFiles")
              }
              isExpanded={isEmptySession}
              hasSelection={attachments.length > 0}
              showChevron={false}
              onClick={handleAttachClick}
              tooltip={t("chat.attachFilesTooltip")}
              disabled={disabled}
            />
          )}

          {/* POO-221 D3: permission-mode + session-state slot (ChatInputZone-owned) */}
          {toolbarLeadingSlot}

          {/* 2. Source Selector Badge - only show if onSourcesChange is provided */}
          {onSourcesChange && (
            <div className="relative shrink min-w-0 overflow-hidden">
              <FreeFormInputContextBadge
                buttonRef={sourceButtonRef}
                icon={
                  optimisticSourceSlugs.length === 0 ? (
                    <DatabaseZap className="h-4 w-4" />
                  ) : (
                    <div className="flex items-center -ml-0.5">
                      {(() => {
                        const enabledSources = sources.filter(s => optimisticSourceSlugs.includes(s.config.slug))
                        const displaySources = enabledSources.slice(0, 3)
                        const remainingCount = enabledSources.length - 3
                        return (
                          <>
                            {displaySources.map((source, index) => (
                              <div
                                key={source.config.slug}
                                className={cn("relative h-5 w-5 rounded-sm bg-background shadow-minimal flex items-center justify-center", index > 0 && "-ml-1")}
                                style={{ zIndex: index + 1 }}
                              >
                                <SourceAvatar source={source} size="xs" />
                              </div>
                            ))}
                            {remainingCount > 0 && (
                              <div
                                className="-ml-1 h-5 w-5 rounded-sm bg-background shadow-minimal flex items-center justify-center text-[14px] font-medium text-muted-foreground"
                                style={{ zIndex: displaySources.length + 1 }}
                              >
                                +{remainingCount}
                              </div>
                            )}
                          </>
                        )
                      })()}
                    </div>
                  )
                }
                label={
                  optimisticSourceSlugs.length === 0
                    ? t("chat.chooseSources")
                    : (() => {
                        const enabledSources = sources.filter(s => optimisticSourceSlugs.includes(s.config.slug))
                        if (enabledSources.length === 1) return enabledSources[0].config.name
                        if (enabledSources.length === 2) return enabledSources.map(s => s.config.name).join(', ')
                        return t("chat.sourcesCount", { count: enabledSources.length })
                      })()
                }
                isExpanded={isEmptySession}
                hasSelection={optimisticSourceSlugs.length > 0}
                showChevron={true}
                isOpen={sourceDropdownOpen}
                disabled={disabled}
                data-tutorial="source-selector-button"
                onClick={() => setSourceDropdownOpen(prev => !prev)}
                tooltip={t("chat.sourcesTooltip")}
              />

              <SourceSelectorPopover
                open={sourceDropdownOpen}
                onOpenChange={setSourceDropdownOpen}
                anchorRef={sourceButtonRef}
                sources={sources}
                selectedSlugs={optimisticSourceSlugs}
                onToggleSlug={(slug) => {
                  const isEnabled = optimisticSourceSlugs.includes(slug)
                  const newSlugs = isEnabled
                    ? optimisticSourceSlugs.filter(currentSlug => currentSlug !== slug)
                    : [...optimisticSourceSlugs, slug]
                  setOptimisticSourceSlugs(newSlugs)
                  onSourcesChange?.(newSlugs)
                }}
              />
            </div>
          )}

          {/* 3. Working Directory Selector Badge */}
          {onWorkingDirectoryChange && (
            <WorkingDirectoryBadge
              workingDirectory={workingDirectory}
              onWorkingDirectoryChange={onWorkingDirectoryChange}
              sessionFolderPath={sessionFolderPath}
              isEmptySession={isEmptySession}
              workspaceId={workspaceId}
              openSignal={workingDirectoryOpenSignal}
            />
          )}
          </div>
          )}

          {/* Spacer — doubles as a tap / hover target while the input is
              collapsed during processing in compact mode, so the user can
              type a follow-up without waiting for the agent to finish. */}
          {isCollapsedInCompact ? (
            <button
              type="button"
              onClick={onRequestExpand}
              onMouseEnter={onRequestExpand}
              aria-label={t('chat.tapToType')}
              className="flex-1 h-7 mx-1 flex items-center justify-center text-foreground/30 hover:text-foreground/60 transition-colors cursor-pointer rounded-md hover:bg-foreground/5 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring client-material-fg-muted client-material-fg-hover"
            >
              <ChevronUp className="h-4 w-4" />
            </button>
          ) : (
            <div className="flex-1" />
          )}

          {/* Right side: context usage + send - never shrink so they're always visible */}
          <div className="flex items-center shrink-0">

          {/* POO-221 D3: 「信息」 slot (ChatInputZone-owned); desktop only —
              this right group is shared with the compact toolbar. */}
          {!compactMode && toolbarTrailingSlot}

          {/* U13: the project composer's always-present 「输入帮助」 icon —
              hover/focus tooltip, click/keyboard opens the small help panel
              (real send/newline/Shift+Tab/@/#/sidebar/focus rows only). */}
          {projectComposer && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid="project-composer-help"
                  aria-label={t('project.entry.inputHelp')}
                  aria-expanded={projectInputHelpOpen}
                  disabled={disabled}
                  onClick={() => setProjectInputHelpOpen(open => !open)}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent mr-1"
                >
                  <HelpCircle className="h-4 w-4" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('project.entry.inputHelp')}</TooltipContent>
            </Tooltip>
          )}

          {/* 5.5 Context Usage Warning Badge - shows when approaching auto-compaction threshold */}
          {(() => {
            // Calculate usage percentage based on compaction threshold (~77.5% of context window),
            // not the full context window - this gives users meaningful warnings before compaction kicks in.
            // SDK triggers compaction at ~155k tokens for a 200k context window.
            // Falls back to known per-model context window when SDK hasn't reported usage yet.
            const effectiveContextWindow = contextStatus?.contextWindow || getModelContextWindow(currentModel)
            const compactionThreshold = effectiveContextWindow
              ? Math.round(effectiveContextWindow * 0.775)
              : null
            const usagePercent = contextStatus?.inputTokens && compactionThreshold
              ? Math.min(99, Math.round((contextStatus.inputTokens / compactionThreshold) * 100))
              : null
            // Show badge when >= 80% of compaction threshold AND not currently compacting
            // Hide for Codex and Copilot models which don't support context compaction
            const showWarning = usagePercent !== null && usagePercent >= 80 && !contextStatus?.isCompacting

            if (!showWarning) return null

            const handleCompactClick = () => {
              if (!isProcessing) {
                onSubmit('/compact', [])
              }
            }

            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={handleCompactClick}
                    disabled={isProcessing}
                    className="inline-flex items-center h-6 px-2 text-[14px] font-medium bg-info/10 rounded-md shadow-tinted select-none cursor-pointer hover:bg-info/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{
                      '--shadow-color': 'var(--info-rgb)',
                      color: 'color-mix(in oklab, var(--info) 30%, var(--foreground))',
                    } as React.CSSProperties}
                  >
                    {usagePercent}%
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {isProcessing
                    ? t('chat.contextUsage.wait', { usagePercent })
                    : t('chat.contextUsage.compact', { usagePercent })
                  }
                </TooltipContent>
              </Tooltip>
            )
          })()}

          {/* 6. Send/Stop Button - Always show stop when processing */}
          {isProcessing ? (
            <Button
              type="button"
              size="icon"
              variant="secondary"
              aria-label={t('chat.stopResponse')}
              className="send-btn h-7 w-7 rounded-full shrink-0 hover:bg-foreground/15 active:bg-foreground/20 ml-2"
              onClick={() => handleStop(false)}
            >
              <Square className="h-3 w-3 fill-current" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label={t('shortcuts.sendMessage')}
              className="send-btn h-7 w-7 rounded-full shrink-0 ml-2"
              disabled={!hasContent || disabled || disableSend}
              data-tutorial="send-button"
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
          )}
          </div>
          </div>
        </div>
      </div>
    </form>
  )
}

/**
 * Format path for display, with home directory shortened
 */
function formatPathForDisplay(path: string | undefined, homeDir: string): string {
  if (!path) return ''
  let displayPath = path
  if (homeDir && path.startsWith(homeDir)) {
    const relativePath = path.slice(homeDir.length)
    // Remove leading separator if present, show root separator if empty
    displayPath = relativePath.startsWith(PATH_SEP)
      ? relativePath.slice(1)
      : (relativePath || PATH_SEP)
  }
  return `in ${displayPath}`
}

/**
 * WorkingDirectoryBadge - Context badge for selecting working directory
 * Uses cmdk for filterable folder list when there are more than 5 recent folders.
 */
function WorkingDirectoryBadge({
  workingDirectory,
  onWorkingDirectoryChange,
  sessionFolderPath,
  isEmptySession = false,
  workspaceId,
  openSignal = 0,
}: {
  workingDirectory?: string
  onWorkingDirectoryChange: (path: string) => void
  sessionFolderPath?: string
  isEmptySession?: boolean
  workspaceId?: string
  /**
   * POO-618 定案 Q2 — controlled open signal from the composer's floats: an
   * increment that differs from the last seen value opens the popover once.
   * The generic `@` menu's 「设置工作目录后可搜文件」 row raises it (no
   * global DOM queries).
   */
  openSignal?: number
}) {
  const { t } = useTranslation()
  const [popoverOpen, setPopoverOpen] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const closePopover = React.useCallback(() => setPopoverOpen(false), [])
  const lastOpenSignalRef = React.useRef(openSignal)

  React.useEffect(() => {
    if (openSignal !== lastOpenSignalRef.current) {
      lastOpenSignalRef.current = openSignal
      setPopoverOpen(true)
    }
  }, [openSignal])

  const {
    homeDir,
    gitBranch,
    filter,
    setFilter,
    sortedRecent: filteredRecent,
    hasFolder,
    folderName,
    showReset,
    showFilter,
    handleSelectRecent,
    handleReset,
    handleRemoveRecent,
    handleChooseFolder,
    serverBrowser: {
      showServerBrowser,
      serverBrowserMode,
      cancelServerBrowser,
      confirmServerBrowser,
    },
  } = useWorkingDirectoryState({
    workingDirectory,
    onWorkingDirectoryChange,
    sessionFolderPath,
    workspaceId,
    isOpen: popoverOpen,
    onClose: closePopover,
  })

  // Autofocus the filter input on popover open. Lives in the consumer (not
  // the hook) because the compact drawer surface has no autofocus.
  React.useEffect(() => {
    if (popoverOpen && showFilter) {
      const timer = setTimeout(() => {
        inputRef.current?.focus()
      }, 0)
      return () => clearTimeout(timer)
    }
  }, [popoverOpen, showFilter])

  // Styles matching todo-filter-menu.tsx for consistency
  const MENU_CONTAINER_STYLE = 'min-w-[200px] max-w-[400px] overflow-hidden rounded-lg bg-background text-foreground shadow-modal-small p-0'
  const MENU_LIST_STYLE = 'max-h-[200px] overflow-y-auto p-1 [&_[cmdk-list-sizer]]:space-y-px'
  const MENU_ITEM_STYLE = 'flex cursor-pointer select-none items-center gap-2 rounded-md px-3 py-1.5 text-[14px] outline-none'

  return (
    <>
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <span className="shrink min-w-0 overflow-hidden">
          <FreeFormInputContextBadge
            icon={<Icon_Home className="h-4 w-4" />}
            label={folderName ?? t('chat.workInFolder')}
            isExpanded={isEmptySession}
            hasSelection={hasFolder}
            showChevron={true}
            isOpen={popoverOpen}
            tooltip={
              hasFolder ? (
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">{t("chat.workingDirectory")}</span>
                  <span className="text-xs opacity-70 client-material-fg-muted">{formatPathForDisplay(workingDirectory, homeDir)}</span>
                  {gitBranch && <span className="text-xs opacity-70 client-material-fg-muted">{t("chat.onBranch", { branch: gitBranch })}</span>}
                </span>
              ) : t("chat.chooseWorkingDirectory")
            }
          />
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={8} className={MENU_CONTAINER_STYLE}>
        <CommandPrimitive shouldFilter={showFilter}>
          {/* Filter input - only shown when more than 5 recent folders */}
          {showFilter && (
            <div className="border-b border-border/50 px-3 py-2">
              <CommandPrimitive.Input
                ref={inputRef}
                value={filter}
                onValueChange={setFilter}
                placeholder={t("chat.filterFolders")}
                className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground/50 placeholder:select-none"
              />
            </div>
          )}

          <CommandPrimitive.List className={MENU_LIST_STYLE}>
            {/* Current Folder Display - shown at top with checkmark */}
            {hasFolder && (
              <CommandPrimitive.Item
                value={`current-${workingDirectory}`}
                className={cn(MENU_ITEM_STYLE, 'pointer-events-none bg-foreground/5')}
                disabled
              >
                <Icon_Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="flex-1 min-w-0 truncate">
                  <span>{folderName}</span>
                  <span className="text-muted-foreground ml-1.5">{formatPathForDisplay(workingDirectory, homeDir)}</span>
                </span>
                <Check className="h-4 w-4 shrink-0" />
              </CommandPrimitive.Item>
            )}

            {/* Separator after current folder */}
            {hasFolder && filteredRecent.length > 0 && (
              <div className="h-px bg-border my-1 mx-1" />
            )}

            {/* Recent Directories - filterable (current directory already filtered out via filteredRecent) */}
            {filteredRecent.map((path) => {
              const recentFolderName = getPathBasename(path) || t('chat.folderFallback')
              return (
                <CommandPrimitive.Item
                  key={path}
                  value={`${recentFolderName} ${path}`}
                  onSelect={() => handleSelectRecent(path)}
                  className={cn(MENU_ITEM_STYLE, 'group/item data-[selected=true]:bg-foreground/5')}
                >
                  <Icon_Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="flex-1 min-w-0 truncate">
                    <span>{recentFolderName}</span>
                    <span className="text-muted-foreground ml-1.5">{formatPathForDisplay(path, homeDir)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={(e) => handleRemoveRecent(e, path)}
                    data-touch-reveal="true"
                    className="shrink-0 h-3 w-3 rounded-sm flex items-center justify-center opacity-0 group-hover/item:opacity-100 text-muted-foreground hover:text-foreground hover:bg-foreground/10 transition-all"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </CommandPrimitive.Item>
              )
            })}

            {/* Empty state when filtering */}
            {showFilter && (
              <CommandPrimitive.Empty className="py-3 text-center text-sm text-muted-foreground">
                {t('chat.noFoldersFound')}
              </CommandPrimitive.Empty>
            )}
          </CommandPrimitive.List>

          {/* Bottom actions - always visible, outside scrollable area */}
          <div className="border-t border-border/50 p-1">
            <button
              type="button"
              onClick={handleChooseFolder}
              className={cn(MENU_ITEM_STYLE, 'w-full hover:bg-foreground/5')}
            >
              {t('chat.chooseFolder')}
            </button>
            {showReset && (
              <button
                type="button"
                onClick={handleReset}
                className={cn(MENU_ITEM_STYLE, 'w-full hover:bg-foreground/5')}
              >
                {t('common.reset')}
              </button>
            )}
          </div>
        </CommandPrimitive>
      </PopoverContent>
    </Popover>
    <ServerDirectoryBrowser
      open={showServerBrowser}
      mode={serverBrowserMode}
      onSelect={confirmServerBrowser}
      onCancel={cancelServerBrowser}
      initialPath={workingDirectory}
    />
    </>
  )
}
