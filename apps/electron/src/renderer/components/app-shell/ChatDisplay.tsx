import * as React from "react"
import { useTranslation } from "react-i18next"
import { useEffect, useState, useMemo, useCallback } from "react"
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  ExternalLink,
  Info,
  X,
} from "lucide-react"
import { motion, AnimatePresence } from "motion/react"
import { toast } from "sonner"

import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { Markdown, CollapsibleMarkdownProvider, StreamingMarkdown, type RenderMode } from "@/components/markdown"
import { createChatReferenceOpener } from '@/lib/open-chat-reference'
import { AnimatedCollapsibleContent } from "@/components/ui/collapsible"
import {
  Spinner,
  parseReadResult,
  parseBashResult,
  parseGrepResult,
  parseGlobResult,
  extractOverlayData,
  extractOverlayCards,
  ActivityCardsOverlay,
  CodePreviewOverlay,
  MultiDiffPreviewOverlay,
  TerminalPreviewOverlay,
  GenericOverlay,
  JSONPreviewOverlay,
  DocumentFormattedMarkdownOverlay,
  detectLanguage,
  type ActivityItem,
  type FileChange,
  type DiffViewerSettings,
} from "@polo-ai/ui"
import { clearGenUiToolInputDeltasForSession } from "@polo-ai/ui/chat/genuiToolInputDeltas"
import { MemoryNoticeLine } from "@polo-ai/ui"
import type { MemoryReferenceItem } from "@polo-ai/ui"
// POO-332 T5 (D7 #5): the live transfer progress snapshots (transient atom
// store) + the row actions type the TurnCard mounts pass through.
import { useAtomValue } from "jotai"
import { chatTransferProgressAtomFamily } from "@/atoms/chat-transfer-progress"
import { inputSettingsAtom } from "@/atoms/app-settings"
import type { ChatTransferRowActions } from "@polo-ai/ui/chat/ChatTransferRow"
import { useFocusZone } from "@/hooks/keyboard"
import { useTheme } from "@/hooks/useTheme"
import type { Session, Message, FileAttachment, StoredAttachment, PermissionRequest, CredentialRequest, CredentialResponse, LoadedSource, LoadedSkill } from "../../../shared/types"
import type { WebElementReference } from "@polo-ai/core/types"
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from "@polo-ai/shared/agent/modes"
import type { ThinkingLevel } from "@polo-ai/shared/agent/thinking-levels"
import {
  TurnCard,
  UserMessageBubble,
  groupMessagesByTurn,
  formatTurnAsMarkdown,
  formatActivityAsMarkdown,
  getAssistantTurnUiKey,
  asRecord,
  getAnnotationNoteText,
  isAnnotationFollowUpSent,
  extractAnnotationSelectedText,
  normalizeFollowUpText,
  type DistillEntryResult,
  type DistillRelatedSummary,
  type DistillSuggestion,
  type Turn,
  type AssistantTurn,
  type UserTurn,
  type SystemTurn,
  type AuthRequestTurn,
  type UsedSkill,
} from "@polo-ai/ui"
import { MemoizedAuthRequestCard } from "@/components/chat/AuthRequestCard"
import { ElementReferenceChips } from "@/components/chat/ElementReferenceChips"
import { FileSelectionReferenceChips } from "@/components/file-editor/FileSelectionReferenceChips"
import { ProjectAssetChip } from "@/components/project-context/ProjectAssetChip"
import { publishGuidedCreateInChat, publishOpenUsedSkill } from "@/components/project-skills/project-skills-utils"
import { buildAnchoredCardBuckets, type AnchoredStreamCard } from "./chat-anchored-cards"
import { useProjectCallableSkills } from "@/atoms/projectCallableSkills"
import { useProjectPrompts } from "@/atoms/projectPrompts"
import { expandPromptInvocation } from "@/lib/project-prompts"
import type { ProjectAssetMentionDraft } from "@/atoms/project-context"
import type { ProjectAssetReference } from "@polo-ai/shared/protocol"
import type { FileSelectionReference } from "@polo-ai/shared/protocol"
import { useOptionalProductSpaceContext } from "@/context/ProductSpaceContext"
import { ChatInputZone, type ChatInputStatusBanner, type StructuredInputState, type StructuredResponse, type PermissionResponse, type AdminApprovalResponse } from "./input"
import { isPlanModeExecuteRemnantMessage } from './input/PlanModeRequestPill'
import type { RichTextInputHandle } from "@/components/ui/rich-text-input"
import { useBackgroundTasks } from "@/hooks/useBackgroundTasks"
import { useTurnCardExpansion } from "@/hooks/useTurnCardExpansion"
import { useUserMessageRecap } from "@/hooks/useUserMessageRecap"
import { useNavigation } from "@/contexts/NavigationContext"
import { useAppShellContext } from "@/context/AppShellContext"
import { navigate, routes } from "@/lib/navigate"
import { CHAT_LAYOUT } from "@/config/layout"
import { collectFileChangesFromActivities, getFirstFileChangeIdForActivity } from "@/lib/file-changes"
import { resolveBranchNewPanelOption } from "./branching"
import { handleErrorMessageAction } from "./error-message-actions"
import { localizeChatBillingMessage } from "@/lib/chat-billing-error"
import { UserMessageRecap } from "./UserMessageRecap"
import {
  createStickyBottomScrollGate,
  resolveRecapPreview,
  selectLatestSentUserTurn,
  tailwindPaddingTopPx,
  type StickyBottomScrollGate,
} from "./user-message-recap"

// ============================================================================
// CSS Custom Highlight API helper
// ============================================================================

/** Access CSS.highlights lazily — avoids stale ref from module-init / HMR timing */
function getCSSHighlights(): Map<string, Highlight> | undefined {
  try {
    return (CSS as any).highlights as Map<string, Highlight> | undefined
  } catch {
    return undefined
  }
}

// ============================================================================
// Overlay State Types
// ============================================================================

/** State for multi-diff overlay (Edit/Write activities) */
interface MultiDiffOverlayState {
  type: 'multi-diff'
  changes: FileChange[]
  consolidated: boolean
  focusedChangeId?: string
}

/** State for markdown overlay (pop-out, turn details, generic activities) */
interface MarkdownOverlayState {
  type: 'markdown'
  content: string
  /** When true, show raw markdown source in code viewer instead of rendered preview */
  forceCodeView?: boolean
}

/** Union of all overlay states, or null for no overlay */
type OverlayState =
  | { type: 'activity'; activity: ActivityItem }
  | MultiDiffOverlayState
  | MarkdownOverlayState
  | null

function isStackedActivityTool(activity: ActivityItem): boolean {
  const toolName = activity.toolName?.toLowerCase() || ''
  return toolName === 'bash' || toolName.startsWith('mcp__') || toolName.startsWith('browser_')
}

/**
 * POO-421 B2: field equality for the pending follow-up projections. The items
 * are plain records (primitive fields + the annotation's `meta` object, whose
 * identity follows its untouched message object), so an element-wise compare
 * decides whether a recomputed list is semantically the SAME list — equal
 * means the previous array reference is handed downstream (identity guard for
 * the inputProps memo chain during text-delta streaming).
 */
function samePendingFollowUpAnnotations(
  a: PendingFollowUpAnnotation[],
  b: PendingFollowUpAnnotation[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    const left = a[index]
    const right = b[index]
    if (left.messageId !== right.messageId
      || left.annotationId !== right.annotationId
      || left.note !== right.note
      || left.selectedText !== right.selectedText
      || left.createdAt !== right.createdAt
      || left.color !== right.color
      || left.meta !== right.meta) {
      return false
    }
  }
  return true
}

/**
 * POO-196: the persisted @ project-asset snapshot on a user message. Read
 * structurally for the same reason as the session's productSpaceId: the
 * Message contract field is landing with the shared-layer work, and this read
 * is correct at runtime either way.
 */
function readMessageProjectAssetRefs(message: Message): ProjectAssetReference[] {
  return (message as { projectAssetRefs?: ProjectAssetReference[] }).projectAssetRefs ?? []
}

/**
 * POO-450 (U8): the persisted file-selection snapshots on a user message.
 * Read structurally for the same reason as the project-asset refs above —
 * the Message contract field lands with the shared layer, and this read is
 * correct at runtime either way.
 */
function readMessageFileSelectionRefs(message: Message): FileSelectionReference[] {
  return (message as { fileSelectionReferences?: FileSelectionReference[] }).fileSelectionReferences ?? []
}

function getTurnKey(turn: Turn): string {
  if (turn.type === 'user') return `user-${turn.message.id}`
  if (turn.type === 'system') return `system-${turn.message.id}`
  if (turn.type === 'auth-request') return `auth-${turn.message.id}`
  return `turn-${turn.turnId}-${turn.timestamp}`
}

interface ChatDisplayProps {
  session: Session | null
  onSendMessage: (message: string, attachments?: FileAttachment[], skillSlugs?: string[], elementReferences?: WebElementReference[], projectAssetRefs?: ProjectAssetMentionDraft[], fileSelectionReferences?: FileSelectionReference[]) => void
  /**
   * POO-467 (B4): the bell deep link's target message. When set (and the
   * transcript is ready), the display expands the reverse pagination until
   * the message's turn is visible and scrolls it to center — the same
   * mechanics as scrollToFollowUpTurn, generalized to ANY turn type (the
   * bell may target an error row or a user-visible event, not just an
   * assistant response). `onFocusMessageHandled` fires once consumed (or
   * given up on) so the caller can clear the one-shot target.
   */
  focusMessageId?: string | null
  onFocusMessageHandled?: () => void
  /** POO-366: the click opts (`relativeToSession` / `rawPath`) ride through to the area opener. */
  onOpenFile: (path: string, opts?: { relativeToSession?: boolean; rawPath?: string }) => void
  onOpenUrl: (url: string) => void
  /** POO-172: dedicated channel for assistant-markdown citation sources
   *  (built-in browser). Business URLs (error cards, user messages) keep
   *  using `onOpenUrl`. */
  onOpenSourceUrl?: (url: string) => void
  // Current model is read-only in the input; admin-managed settings choose it.
  currentModel: string
  /** @deprecated Manual model switching has been removed from the UI. */
  onModelChange?: (model: string, connection?: string) => void
  /** @deprecated Manual connection switching has been removed from the UI. */
  onConnectionChange?: (connectionSlug: string) => void
  /** Ref for the input, used for external focus control */
  textareaRef?: React.RefObject<RichTextInputHandle>
  /** When true, disables input (e.g., when agent needs activation) */
  disabled?: boolean
  /** Pending permission request for this session */
  pendingPermission?: PermissionRequest
  /** Callback to respond to permission request */
  onRespondToPermission?: (
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('../../../shared/types').PermissionResponseOptions
  ) => void
  /** Pending credential request for this session */
  pendingCredential?: CredentialRequest
  /** Callback to respond to credential request */
  onRespondToCredential?: (sessionId: string, requestId: string, response: CredentialResponse) => void
  /** Pending agent question for this session (request_user_input) */
  pendingQuestion?: import('../../../shared/types').QuestionRequest
  /** Callback to resolve a pending question (answer or skip) */
  onRespondToQuestion?: (
    sessionId: string,
    resolution: import('../../../shared/types').QuestionResolution,
  ) => Promise<import('../../../shared/types').QuestionResolutionResult>
  /** @deprecated Manual thinking-level switching has been removed from the UI. */
  thinkingLevel?: ThinkingLevel
  /** @deprecated Manual thinking-level switching has been removed from the UI. */
  onThinkingLevelChange?: (level: ThinkingLevel) => void
  // Advanced options
  /** Current permission mode */
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** POO-565/POO-567: the session plan overlay — chip face + Q3-B placeholder. */
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
  /** POO-567 (Q7-C): the model's pending plan-mode confirmation capsule. */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number }
  /** Enabled permission modes for Shift+Tab cycling */
  enabledModes?: PermissionMode[]
  // Input value preservation (controlled from parent)
  /** Current input value - preserved across mode switches and conversation changes */
  inputValue?: string
  /** Callback when input value changes */
  onInputChange?: (value: string) => void
  /** Persisted attachment draft for this session (hydrated from disk in ChatPage) */
  attachmentsValue?: FileAttachment[]
  /** Callback when attachment draft changes (add, remove, clear on send) */
  onAttachmentsChange?: (attachments: FileAttachment[]) => void
  /** POO-135: picked web element references queued for this session's composer */
  elementReferencesValue?: WebElementReference[]
  /** Callback when a draft reference is removed (send clears the rest) */
  onElementReferencesChange?: (references: WebElementReference[]) => void
  /** POO-450: file-selection reference snapshots queued for this session's composer */
  fileSelectionRefsValue?: FileSelectionReference[]
  /** Callback when a draft file-selection reference is removed (send clears the rest) */
  onFileSelectionRefsChange?: (references: FileSelectionReference[]) => void
  /** POO-196: picked project-asset mentions queued for this session's composer */
  projectAssetRefsValue?: ProjectAssetMentionDraft[]
  /** Callback when a draft project-asset reference is removed (send clears the rest) */
  onProjectAssetRefsChange?: (references: ProjectAssetMentionDraft[]) => void
  // Source selection
  /** Available sources (enabled only) */
  sources?: LoadedSource[]
  /** Callback when source selection changes */
  onSourcesChange?: (slugs: string[]) => void
  // Skill selection (for @mentions)
  /** Available skills for @mention autocomplete */
  skills?: LoadedSkill[]
  // Label selection (for #labels)
  /** Available label configs (tree) for label menu and badge display */
  labels?: import('@polo-ai/shared/labels').LabelConfig[]
  /** Callback when labels change */
  onLabelsChange?: (labels: string[]) => void
  // State/status selection (for # menu and ActiveOptionBadges)
  /** Available workflow states */
  sessionStatuses?: import('@/config/session-status-config').SessionStatus[]
  /** Callback when session state changes */
  onSessionStatusChange?: (stateId: string) => void
  /** Workspace ID for loading skill icons */
  workspaceId?: string
  // Working directory (per session)
  /** Current working directory for this session */
  workingDirectory?: string
  /** Callback when working directory changes */
  onWorkingDirectoryChange?: (path: string) => void
  /** Session folder path (for "Reset to Session Root" option) */
  sessionFolderPath?: string
  // Lazy loading
  /** When true, messages are still loading - show spinner in messages area */
  messagesLoading?: boolean
  /** Message load failure shown instead of an infinite spinner */
  messagesLoadError?: string | null
  /** Whether a retry is currently in flight */
  messagesRetrying?: boolean
  /** Retry lazy-loading the session transcript */
  onRetryMessagesLoad?: () => void
  // Tutorial
  /** Disable send action (for tutorial guidance) */
  disableSend?: boolean
  // Search highlighting (from session list search)
  /** Search query for highlighting matches - passed from session list */
  searchQuery?: string
  /** Whether search mode is active (prevents focus stealing to chat input) */
  isSearchModeActive?: boolean
  /** Callback when match info changes - for immediate UI updates */
  onMatchInfoChange?: (info: { count: number; index: number; isHighlighting: boolean; sessionId: string | null }) => void
  // Compact mode (for EditPopover embedding and auto-compact / WebUI mobile)
  /** Enable compact mode - hides non-essential UI elements for popover embedding */
  compactMode?: boolean
  /** @deprecated Manual compact model selection has been removed from the UI. */
  enableCompactModelPicker?: boolean
  /** Custom placeholder for input (used in compact mode for edit context) */
  placeholder?: string | string[]
  /** Label shown as empty state in compact mode (e.g., "Permission Settings") */
  emptyStateLabel?: string
  /** When true, the session's locked connection has been removed - disables send and shows unavailable state */
  connectionUnavailable?: boolean
  /** Blocking account/config/quota state shown above the input */
  inputStatusBanner?: ChatInputStatusBanner | null
  // POO-196 UB2 (U11): the project entry send gate + notice, forwarded into
  // the composer's submit path (the gate runs inside FreeFormInput BEFORE
  // any draft clear / annotation sent-marker / KB commit) and rendered as
  // the persistent notice above the input. Undefined = the composer behaves
  // exactly as before (non-project consumers keep the original behavior).
  submitGate?: () => boolean
  gateNotice?: string | null
  // POO-367 PFU-16: the user-message hover「沉淀到项目文件」entry (POO-196
  // S-01) was removed — saving to project files goes through the new
  // conversation entries wired by SaveToProjectProvider instead.
  /**
   * POO-358 review fix (M2): the historical distill card's writeDisabled
   * face. TRUE only on an EXPLICIT capability verdict (enterprise space,
   * answer loaded, role member, !canShare) — loading, failure, a personal
   * space and the everyone policy keep the card writable. Deliberately NOT
   * derived from the share-ENTRY visibility flag (the gate that hides the
   * 保存到项目文件 entries): that flag reads false while the capabilities
   * are still loading (the honest hidden-entry face), which must not read
   * as "this viewer lost the write permission".
   */
  distillWriteDisabled?: boolean
  /** POO-215 U1, POO-261 C5: deposit round-trip behind the distillation
   * checklist card (one pcCreateEntry per confirmed suggestion).
   * Present only in an enterprise project session; absent → the card renders
   * without the confirm action. */
  onDistillConfirm?: (entries: Array<{ id: string; title: string; body: string }>) => Promise<DistillEntryResult[]>
  /** POO-261 C5: the card's open-time related-facts precheck (badge +
   * comparison area). Absent → the card renders without the badges. */
  onLoadRelated?: (entry: DistillSuggestion) => Promise<DistillRelatedSummary>
  /** POO-261 C5: full text of one near fact behind the comparison rows. */
  onLoadRelatedEntry?: (entryId: string) => Promise<{ title: string; body: string }>
  /** POO-261 C7/D12 「参考了」: host open for a referenced FILE — POO-304 U3
   * (D12): the PREVIEW in the sidebar file tab. The item is the LOOSE shape
   * (version + name only) so ONE callback serves the refs row (whose
   * ProjectRefItem adapts onto it) and the @ chips. Absent (non-project
   * surface) → the reference items render inert text. */
  onOpenProjectAsset?: (assetId: string, item?: { version?: number | null; name?: string }) => void
  /** POO-261 C7/D12: host open for a referenced fact ENTRY — POO-304 U3
   * (D12): the read-only sidebar entry tab (same loose ride). */
  onOpenProjectEntry?: (entryId: string, item?: { version?: number | null; name?: string }) => void
  /**
   * POO-260 U-C6/U-C12 先位: per-turn used-memory items（注入 ∪ 工具命中）
   * for the 「参考了 N 条记忆」 row, keyed by turn id. Batch 3 (U-C12) wires
   * the data chain; empty/absent → the row renders nothing.
   */
  memoryReferencesByTurnId?: Record<string, MemoryReferenceItem[]>
  /** Host open: jump to the memory entry in the manage page (U-C12 batch 3). */
  onOpenMemoryEntry?: (entryId: string, item: MemoryReferenceItem) => void
  /**
   * POO-260 U-C12: host open for ONE history digest's source session — the
   * host resolves the LOCAL session (reads it via getSessionMessages), finds
   * the user message nearest the digest's occurredAt (原则 22 顶对齐) and
   * navigates with the existing focusMessage deep link. Return false (or
   * absent) → the references row shows the notOnDevice hint instead.
   */
  onOpenHistorySession?: (item: MemoryReferenceItem) => boolean
  /**
   * POO-260 U-C12: host open for the manage page (the 「已记住」 notice
   * line's disclosure-layer entry → the memory manage tab).
   */
  onOpenMemoryManage?: () => void
  /**
   * POO-332 T5 (丙卡 P9): the transfer result rows' jump — the file PAGE with
   * the row highlighted (NOT the sidebar preview; that is onOpenProjectAsset).
   * ChatPage passes handleOpenProjectAsset. Absent → done rows render inert
   * names.
   */
  onOpenProjectFile?: (assetId: string, item?: { version?: number | null; name?: string }) => void
  /**
   * POO-196 UB4 (U13): the project-composer presentation (stable placeholder
   * following the real sendMessageKey preference + the「输入帮助」toolbar
   * affordance). ChatPage passes its committed-scope authority; when absent
   * the structural isProjectSession read below decides — non-project sessions
   * keep the current presentation untouched.
   */
  projectComposer?: boolean
  /**
   * POO-618 定案 Q3 — the @ 弹层三张脸的「查看全部资料」出口: switches to the
   * project files view (ChatPage's existing projectTab entry). Absent → the
   * faces render without the jump button.
   */
  onOpenProjectFilesView?: () => void
  /** POO-253: ephemeral project-skill draft cards — anchored into the
   * message stream at the chronological position where each draft was
   * proposed (chat-anchored-cards.ts), no longer pinned to the bottom. */
  projectSkillDraftCards?: AnchoredStreamCard[]
  /** POO-305 (CMD-06): the ephemeral prompt draft card, same anchoring. */
  projectPromptDraftCards?: AnchoredStreamCard[]
}

import {
  formatFollowUpSection,
  normalizeFollowUpsMarkdown,
  truncateForChipTooltip,
  type PendingFollowUpAnnotation,
} from './ChatDisplay.follow-ups'

/**
 * Imperative handle exposed via forwardRef for navigation between matches
 */
export interface ChatDisplayHandle {
  goToNextMatch: () => void
  goToPrevMatch: () => void
  matchCount: number
  currentMatchIndex: number
  isHighlighting: boolean
}

/**
 * Processing status messages - cycles through these randomly
 * Inspired by Claude Code's playful status messages
 */
const PROCESSING_MESSAGE_KEYS = [
  'chat.processing.thinking',
  'chat.processing.pondering',
  'chat.processing.contemplating',
  'chat.processing.reasoning',
  'chat.processing.processing',
  'chat.processing.computing',
  'chat.processing.considering',
  'chat.processing.reflecting',
  'chat.processing.deliberating',
  'chat.processing.cogitating',
  'chat.processing.ruminating',
  'chat.processing.musing',
  'chat.processing.workingOnIt',
  'chat.processing.onIt',
  'chat.processing.crunching',
  'chat.processing.brewing',
  'chat.processing.connectingDots',
  'chat.processing.mullingItOver',
  'chat.processing.deepInThought',
  'chat.processing.hmm',
  'chat.processing.letMeSee',
  'chat.processing.oneMoment',
  'chat.processing.holdOn',
  'chat.processing.bearWithMe',
  'chat.processing.justASec',
  'chat.processing.hangTight',
  'chat.processing.gettingThere',
  'chat.processing.almost',
  'chat.processing.working',
  'chat.processing.busyBusy',
  'chat.processing.whirring',
  'chat.processing.churning',
  'chat.processing.percolating',
  'chat.processing.simmering',
  'chat.processing.cooking',
  'chat.processing.baking',
  'chat.processing.stirring',
  'chat.processing.spinningUp',
  'chat.processing.warmingUp',
  'chat.processing.revving',
  'chat.processing.buzzing',
  'chat.processing.humming',
  'chat.processing.ticking',
  'chat.processing.clicking',
  'chat.processing.whizzing',
  'chat.processing.zooming',
  'chat.processing.zipping',
  'chat.processing.chugging',
  'chat.processing.trucking',
  'chat.processing.rolling',
]

/**
 * Format elapsed time: "45s" under a minute, "1:02" for 1+ minutes
 */
function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`
}

interface ProcessingIndicatorProps {
  /** Start timestamp (persists across remounts) */
  startTime?: number
  /** Override cycling messages with explicit status (e.g., "Compacting...") */
  statusMessage?: string
  /** POO-479 unit 4: machine phase of the explicit status — when set, the
   *  line renders the localized copy (compacting → chat.processing.compacting,
   *  continuing → chat.processing.continuing) instead of the raw English
   *  message; the「· 已 X」suffix keeps coming from the existing timer.
   *  POO-481 U7: 'verifying' renders chat.processing.verifying (the 独立核验
   *  phase — 说结果不说机制, the raw English never reaches the user). */
  statusType?: 'compacting' | 'continuing' | 'verifying'
  /** POO-436: epoch ms of the OPEN thinking stretch — shows the real
   *  thinking-progress copy while set; the timer clears with the stretch. */
  thinkingSince?: number
}

/**
 * ProcessingIndicator - Shows cycling status messages with elapsed time
 * Matches TurnCard header layout for visual continuity
 * Exported so tests/evidence harnesses can render it in isolation.
 */
export function ProcessingIndicator({ startTime, statusMessage, statusType, thinkingSince }: ProcessingIndicatorProps) {
  const { t } = useTranslation()
  // Wall-clock snapshot ticked every second; elapsed values derive from it.
  const [now, setNow] = React.useState(() => Date.now())
  const mountedAt = React.useRef(Date.now())
  const [messageIndex, setMessageIndex] = React.useState(() =>
    Math.floor(Math.random() * PROCESSING_MESSAGE_KEYS.length)
  )

  // Tick every second; re-sync immediately when the thinking stretch (re)starts
  // so its counter begins at 0 instead of showing a stale wall-clock gap.
  React.useEffect(() => {
    setNow(Date.now())
    const interval = setInterval(() => {
      setNow(Date.now())
    }, 1000)
    return () => clearInterval(interval)
  }, [startTime, thinkingSince])

  const isThinking = typeof thinkingSince === 'number'
  const elapsed = Math.floor((now - (startTime || mountedAt.current)) / 1000)
  // POO-436: each thinking stretch is timed on its own, from its own start.
  const thinkingElapsed = isThinking ? Math.max(0, Math.floor((now - thinkingSince) / 1000)) : 0

  // POO-479 unit 4: a typed status renders the localized phase copy
  // (spec 3.6: 说结果不说机制 — the raw English "Compacting context..."
  // never reaches the user); the「· 已 X」suffix is appended below by the
  // existing timer. Untyped statuses keep the raw message.
  const statusCopy = statusType === 'compacting'
    ? t('chat.processing.compacting')
    : statusType === 'continuing'
      ? t('chat.processing.continuing')
      : statusType === 'verifying'
        ? t('chat.processing.verifying')
        : statusMessage

  // Cycle through messages every 10 seconds (only when not showing status or
  // the real thinking progress)
  React.useEffect(() => {
    if (statusCopy || isThinking) return  // Don't cycle when showing status or thinking progress
    const interval = setInterval(() => {
      setMessageIndex(prev => {
        // Pick a random different message
        let next = Math.floor(Math.random() * PROCESSING_MESSAGE_KEYS.length)
        while (next === prev && PROCESSING_MESSAGE_KEYS.length > 1) {
          next = Math.floor(Math.random() * PROCESSING_MESSAGE_KEYS.length)
        }
        return next
      })
    }, 10000)
    return () => clearInterval(interval)
  }, [statusCopy, isThinking])

  // Use status message if provided, then the real thinking progress
  // ("深度思考中 · 已 N 秒" — content-free, only the elapsed time), otherwise
  // cycle through default messages.
  const thinkingMessage = isThinking
    ? t('chat.processing.thinkingElapsed', { elapsed: formatElapsed(thinkingElapsed) })
    : undefined
  const displayMessage = statusCopy || thinkingMessage || t(PROCESSING_MESSAGE_KEYS[messageIndex])
  // Stable crossfade identity ONLY while the thinking progress is what's
  // displayed: the timer keeps ONE identity so per-second elapsed updates
  // swap in place. Status and rotation copy key on their own text so
  // consecutive DIFFERENT messages still crossfade (POO-436 review: pinning
  // 'status' killed that fade). A statusMessage wins the display, so it also
  // owns the key while present.
  const crossfadeKey = isThinking && !statusCopy ? 'thinking' : displayMessage

  return (
    <div className="flex items-center gap-2 px-3 py-1 -mb-1 text-[14px] text-muted-foreground">
      {/* Spinner in same location as TurnCard chevron */}
      <div className="w-3 h-3 flex items-center justify-center shrink-0">
        <Spinner className="text-[14px]" />
      </div>
      {/* Label with crossfade animation on content change only. While the
          thinking timer is up the key is pinned so the per-second elapsed
          updates swap text in place instead of re-running the fade. */}
      <span className="relative h-5 flex items-center">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={crossfadeKey}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.4, ease: 'easeInOut' }}
          >
            {displayMessage}
          </motion.span>
        </AnimatePresence>
        {!thinkingMessage && elapsed >= 1 && (
          <span className="text-muted-foreground/60 ml-1 tabular-nums">
            {formatElapsed(elapsed)}
          </span>
        )}
      </span>
    </div>
  )
}

/**
 * Scrolls to target element on mount, before browser paint.
 * Uses useLayoutEffect to ensure scroll happens before content is visible.
 */
function ScrollOnMount({
  targetRef,
  onScroll,
  skip = false
}: {
  targetRef: React.RefObject<HTMLDivElement | null>
  onScroll?: () => void
  skip?: boolean
}) {
  React.useLayoutEffect(() => {
    if (skip) return
    targetRef.current?.scrollIntoView({ behavior: 'instant' })
    onScroll?.()
  }, [skip])
  return null
}

/**
 * ChatDisplay - Main chat interface for a selected session
 *
 * Structure:
 * - Session Header: Avatar + workspace name
 * - Messages Area: Scrollable list of MessageBubble components
 * - Input Area: Textarea + Send button
 *
 * Shows empty state when no session is selected
 */
export const ChatDisplay = React.forwardRef<ChatDisplayHandle, ChatDisplayProps>(function ChatDisplay({
  session,
  focusMessageId,
  onFocusMessageHandled,
  onSendMessage,
  onOpenFile,
  onOpenUrl,
  onOpenSourceUrl,
  currentModel,
  textareaRef: externalTextareaRef,
  disabled = false,
   pendingPermission,
   onRespondToPermission,
   pendingCredential,
   onRespondToCredential,
   pendingQuestion,
   onRespondToQuestion,
  // Advanced options
  // POO-363 规则 01: default to the shared default mode, not a hardcoded one.
  permissionMode = DEFAULT_PERMISSION_MODE,
  onPermissionModeChange,
  planMode = false,
  onPlanModeChange,
  pendingPlanModeRequest,
  enabledModes,
  // Input value preservation
  inputValue,
  onInputChange,
  attachmentsValue,
  onAttachmentsChange,
  elementReferencesValue,
  onElementReferencesChange,
  fileSelectionRefsValue,
  onFileSelectionRefsChange,
  projectAssetRefsValue,
  onProjectAssetRefsChange,
  // Sources
  sources,
  onSourcesChange,
  // Skills (for @mentions)
  skills,
  // Labels (for #labels)
  labels,
  onLabelsChange,
  // States (for # menu and badge)
  sessionStatuses,
  onSessionStatusChange,
  workspaceId,
  // Working directory
  workingDirectory,
  onWorkingDirectoryChange,
  sessionFolderPath,
  // Lazy loading
  messagesLoading = false,
  messagesLoadError,
  messagesRetrying = false,
  onRetryMessagesLoad,
  // Tutorial
  disableSend = false,
  // Search highlighting
  searchQuery: externalSearchQuery,
  isSearchModeActive = false,
  onMatchInfoChange,
  // Compact mode (for EditPopover embedding and auto-compact / WebUI mobile)
  compactMode = false,
  placeholder,
  emptyStateLabel,
  // Connection unavailable
  connectionUnavailable = false,
  inputStatusBanner,
  submitGate,
  gateNotice,
  distillWriteDisabled = false,
  onDistillConfirm,
  onLoadRelated,
  onLoadRelatedEntry,
  onOpenProjectAsset,
  onOpenProjectEntry,
  onOpenProjectFile,
  memoryReferencesByTurnId,
  onOpenMemoryEntry,
  onOpenHistorySession,
  onOpenMemoryManage,
  onOpenProjectFilesView,
  projectComposer,
  projectSkillDraftCards,
  projectPromptDraftCards,
}, ref) {
  const { t, i18n: i18nInstance } = useTranslation()

  // POO-332 T5 (D7 #5): the live chat-transfer progress snapshots (keyed by
  // the invoking tool call's id) overlay the upload rows; the retry/cancel
  // clicks ride the accept-and-return chatTransfer channels and the row then
  // refreshes from the settled marker. Transient — never persisted.
  const chatTransferProgressByToolUseId = useAtomValue(chatTransferProgressAtomFamily(session?.id ?? ''))
  const chatTransferActions = useMemo<ChatTransferRowActions>(() => ({
    onRetry: transferId => {
      void window.electronAPI.chatTransferRetry({ sessionId: session?.id ?? '', transferId }).catch(() => { })
    },
    onCancel: transferId => {
      void window.electronAPI.chatTransferCancel({ sessionId: session?.id ?? '', transferId }).catch(() => { })
    },
    onOpenAsset: (assetId, item) => onOpenProjectFile?.(assetId, item),
  }), [session?.id, onOpenProjectFile])

  // POO-416 C3: STABLE adapters for the conversation-reference chips. The
  // TurnCard memo comparator compares onOpenProjectAsset/onOpenProjectEntry
  // by identity — fresh inline arrows re-rendered every completed history
  // card on every ChatDisplay render (per streaming delta), defeating the
  // turn structure sharing above. Adapting through stable callbacks keeps
  // the identical forwarding behavior.
  const handleOpenProjectAssetForTurn = useCallback(
    (assetId: string, item?: { version?: number | null; name?: string }) => onOpenProjectAsset?.(assetId, item),
    [onOpenProjectAsset],
  )
  const handleOpenProjectEntryForTurn = useCallback(
    (entryId: string, item?: { version?: number | null; name?: string }) => onOpenProjectEntry?.(entryId, item),
    [onOpenProjectEntry],
  )

  // POO-304 (D2): the unified conversation-reference opener. Project-file /
  // fact-entry links in chat markdown open through `browserArea.openFile`
  // with a `ref`; until U2 teaches Main about refs the wire guard rejects
  // the request and this surfaces the localized hint (accepted U1 interim).
  //
  // The callbacks read the CURRENT session/t/preview through a ref (the same
  // discipline as useLinkInterceptor's options ref) and keep a STABLE
  // identity for the whole mount: the memoized bubble comparator and
  // Markdown's components memo compare identities, so an unstable callback
  // would recreate the markdown anchor components every render (replacing
  // their DOM nodes under live clicks).
  const chatReferenceOptionsRef = React.useRef({
    sessionId: null as string | null,
    t,
    onPreview: onOpenFile,
    productSpaceId: null as string | null,
    projectId: null as string | null,
  })
  // P0 review fix: the session's project scope rides the ref too — the
  // project-file / fact-entry link ref needs it to scope the tab's pc* calls
  // (FP-06; the structural read matches the session-bound fields below).
  chatReferenceOptionsRef.current = {
    sessionId: session?.id ?? null,
    t,
    onPreview: onOpenFile,
    productSpaceId: (session as { productSpaceId?: string } | null)?.productSpaceId ?? null,
    projectId: (session as { projectId?: string } | null)?.projectId ?? null,
  }
  const openChatReference = React.useMemo(
    () => createChatReferenceOpener({
      getSessionId: () => chatReferenceOptionsRef.current.sessionId,
      t: (key, options) => chatReferenceOptionsRef.current.t(key, options),
      onPreview: (path) => chatReferenceOptionsRef.current.onPreview(path),
      getProjectScope: () => ({
        productSpaceId: chatReferenceOptionsRef.current.productSpaceId,
        projectId: chatReferenceOptionsRef.current.projectId,
      }),
    }),
    [],
  )
  const onProjectFileClick = React.useCallback(
    (assetId: string, version: string | null, title?: string) => {
      void openChatReference({ kind: 'project-file', assetId, version }, title).catch((error) => {
        console.error('Failed to open project-file reference:', error)
      })
    },
    [openChatReference],
  )
  const onFactEntryClick = React.useCallback(
    (entryId: string, version: string | null, title?: string) => {
      void openChatReference({ kind: 'fact-entry', entryId, version }, title).catch((error) => {
        console.error('Failed to open fact-entry reference:', error)
      })
    },
    [openChatReference],
  )

  // Panel focus state (for multi-panel auto-scroll behavior)
  const appShellContext = useAppShellContext()
  const isFocusedPanel = appShellContext?.isFocusedPanel ?? true

  // POO-196: the project-context surface (tab strip data + @ mention) exists
  // for a session bound to the COMMITTED space — enterprise (POO-196) or
  // personal (POO-269 UI-2b, D14). The session's productSpaceId is read
  // structurally: the field is being added to the shared Session contract,
  // and the structural read keeps this file compiling (and correct at
  // runtime) whether or not the type declaration has landed.
  const productSpace = useOptionalProductSpaceContext()
  const sessionProductSpaceId = (session as { productSpaceId?: string } | null)?.productSpaceId
    ?? null
  // POO-269 UI-2b (D14): a session bound to the committed PERSONAL space that
  // carries a project binding gets the same scope wall as an enterprise space
  // session — no working-directory picker, no data-source picker, no personal
  // skill/source sections (与企业项目会话一致). Pure project-less sessions in
  // the personal space keep their personal add-ons untouched.
  const isPersonalProjectSession = productSpace?.activeProductSpace?.kind === 'personal'
    && !!sessionProductSpaceId
    && productSpace?.activeProductSpaceId === sessionProductSpaceId
    && !!(session as { projectId?: string } | null)?.projectId
  // POO-269 UI-2b: renamed from isEnterpriseSpace — the wall is about the
  // SESSION being a committed-scope PROJECT session, not about the space
  // kind: an enterprise space session OR a personal PROJECT session.
  const isCommittedSpaceSession = productSpace?.activeProductSpace?.kind === 'enterprise'
    || isPersonalProjectSession
  const isProjectSession = !!sessionProductSpaceId
    && isCommittedSpaceSession
    && productSpace?.activeProductSpaceId === sessionProductSpaceId
  // POO-205 C7b (P1-5): a session bound to the committed space never reads
  // personal scope. The composer drops the working-directory picker, the
  // data-source picker and the personal skill/source sections of the @ menu —
  // the same wall the server enforces on the RPCs.
  const isCommittedScopeSession = isCommittedSpaceSession && !!sessionProductSpaceId
  // U13: project sessions (and the project empty state, which passes its own
  // flag) get the stable project composer presentation; the ChatPage prop
  // (its committed-scope authority) wins when provided, the structural read
  // backfills for direct mounts.
  const projectComposerMode = projectComposer ?? isProjectSession
  // POO-421 B2: the mention search binds only the session's PROJECT ID — key
  // the memo on that value instead of the `session` object, whose identity
  // changes on every streamed text delta and would otherwise rebuild
  // `projectAssetMention` (a dep of the inputProps memo below) per delta.
  const sessionProjectIdForMention = session?.projectId
  const projectAssetMention = React.useMemo(() => (
    isProjectSession && sessionProjectIdForMention && workspaceId && sessionProductSpaceId
      ? {
        search: (q: string) => window.electronAPI.pcSearchAssets({
          workspaceId,
          productSpaceId: sessionProductSpaceId!,
          projectId: sessionProjectIdForMention!,
          q,
          limit: 20,
        }),
        // POO-618 定案 Q1: the bare-`@` 资料货架 — the same scope triple, the
        // active view's recent-first order, shelf budget 20.
        listDefault: () => window.electronAPI.pcListAssets({
          workspaceId,
          productSpaceId: sessionProductSpaceId!,
          projectId: sessionProjectIdForMention!,
          view: 'active',
          limit: 20,
        }),
      }
      : undefined
  ), [isProjectSession, sessionProjectIdForMention, workspaceId, sessionProductSpaceId])

  // POO-306 D4: the project's callable-skill directory for the composer
  // ('+' menu / '$' panel / badge merge). Loaded ONLY for project sessions —
  // non-project composers keep every personal surface untouched.
  const projectCallableSkills = useProjectCallableSkills(
    isProjectSession && session && workspaceId && sessionProductSpaceId && session.projectId
      ? { workspaceId, productSpaceId: sessionProductSpaceId!, projectId: session.projectId! }
      : null,
  )
  // POO-421 B2: the hook returns a FRESH wrapper object per render; the
  // composer consumes the fields, so destructure them once — the inputProps
  // memo below can then depend on the individually-stable field identities
  // (atom list, boolean, stable reload callback) instead of the wrapper.
  const projectCallableSkillsList = projectCallableSkills.skills
  const projectCallableSkillsLoadFailed = projectCallableSkills.loadFailed
  const reloadProjectCallableSkills = projectCallableSkills.reload

  // POO-305 D1/D3: the project's prompt directory — feeds the `/` panel's
  // 「常用提示词」 group, the 「+」 fourth row and (later in this card) the
  // prompts page. Loaded ONLY for project sessions; a failed load keeps the
  // previous list and the slash panel simply drops its group (D1).
  const projectPrompts = useProjectPrompts(
    isProjectSession && session && workspaceId && sessionProductSpaceId && session.projectId
      ? { workspaceId, productSpaceId: sessionProductSpaceId!, projectId: session.projectId! }
      : null,
  )
  const projectPromptTemplates = projectPrompts.prompts
  const projectPromptsLoadFailed = projectPrompts.loadFailed
  const reloadProjectPrompts = projectPrompts.reload

  // POO-421 B2: the CURRENT session behind a ref, for the composer callbacks
  // below — a `[session]` dep re-created them (and with them the inputProps
  // memo) on every streamed text delta, while they only ever read fields that
  // do not change during streaming. Same discipline as openUsedSkillSessionRef
  // and followUpSendGateRef below (POO-416 review fix 2).
  const composerSessionRef = React.useRef(session)
  composerSessionRef.current = session

  // POO-403 U4: the composer's 「创建技能…」 tail row asks the shell (via
  // the guided-create bus) to open a new session prefilled with the system
  // skill-creator mention — it no longer opens the skills view.
  const handleCreateSkillInChat = useCallback(() => {
    const projectId = (composerSessionRef.current as { projectId?: string } | null)?.projectId
    if (!projectId) return
    publishGuidedCreateInChat({ projectId, kind: 'skill' })
  }, [])

  // POO-403 U4: 「新建常用提示词…」 joins the same guided-create flow —
  // kind 'prompt' (the system skill-creator opens with the prompt opening
  // line); the prompts view's create dialog is no longer the entry.
  const handleCreatePromptInChat = useCallback(() => {
    const projectId = (composerSessionRef.current as { projectId?: string } | null)?.projectId
    if (!projectId) return
    publishGuidedCreateInChat({ projectId, kind: 'prompt' })
  }, [])

  // POO-293: a「已使用技能」name opens the skill's detail in the project
  // skills view — the same renderer-local bus the draft cards use. The event
  // carries the session's project binding so AppShell can scope-check it;
  // sessions without a projectId have no skills view to open.
  // POO-416 review fix 2 (props audit): completed TurnCards skip re-render,
  // so the frozen callback a card captured kept the session snapshot — a
  // project binding landing after mount left the click silently inert
  // (projectId stayed undefined in the frozen closure). Read the CURRENT
  // session through a ref and keep a stable identity.
  const openUsedSkillSessionRef = React.useRef(session)
  openUsedSkillSessionRef.current = session
  const handleOpenUsedSkill = useCallback((skill: UsedSkill) => {
    const projectId = (openUsedSkillSessionRef.current as { projectId?: string } | null)?.projectId
    if (!projectId) return
    publishOpenUsedSkill({ projectId, skill })
  }, [])

  // Input is only disabled when explicitly disabled (e.g., agent needs activation)
  // User can type during streaming - submitting will stop the stream and send
  const isInputDisabled = disabled
  const messagesEndRef = React.useRef<HTMLDivElement>(null)
  const scrollViewportRef = React.useRef<HTMLDivElement>(null)
  const prevSessionIdRef = React.useRef<string | null>(null)
  // Reverse pagination: show last N turns initially, load more on scroll up
  const TURNS_PER_PAGE = 20
  const [visibleTurnCount, setVisibleTurnCount] = React.useState(TURNS_PER_PAGE)
  // Sticky-bottom: When true, auto-scroll on content changes. Toggled by user scroll behavior.
  const isStickToBottomRef = React.useRef(true)
  const [awayFromBottomSessionId, setAwayFromBottomSessionId] = useState<string | null>(null)
  const [latestFeedback, setLatestFeedback] = useState<{ sessionId: string; turnKey: string } | null>(null)
  const latestFeedbackTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  // Last viewport geometry observed by the scroll handler and the resize
  // observer. It tells an upward user scroll apart from the sticky-bottom
  // follow moving downward through a temporary growth gap (POO170-R1-01).
  const settledScrollGeometryRef = React.useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const clearLatestFeedback = useCallback(() => {
    if (latestFeedbackTimerRef.current !== null) clearTimeout(latestFeedbackTimerRef.current)
    latestFeedbackTimerRef.current = null
    setLatestFeedback(null)
  }, [])
  // Key feedback to its conversation in render as well as cancelling its timer.
  // A switch must never expose the previous conversation's announcement.
  React.useLayoutEffect(() => {
    clearLatestFeedback()
    return () => {
      if (latestFeedbackTimerRef.current !== null) clearTimeout(latestFeedbackTimerRef.current)
      latestFeedbackTimerRef.current = null
    }
  }, [session?.id, isFocusedPanel, clearLatestFeedback])
  // Debounced bottom-follow with a fire-time sticky re-check, so a Recap click
  // that unstuck the bottom cannot be yanked back by an already-scheduled
  // resize scroll (POO-111 race).
  const stickyBottomScrollGateRef = React.useRef<StickyBottomScrollGate | null>(null)
  if (!stickyBottomScrollGateRef.current) {
    stickyBottomScrollGateRef.current = createStickyBottomScrollGate({
      isSticky: () => isStickToBottomRef.current,
    })
  }
  // Mirror isFocusedPanel into a ref so the ResizeObserver closure reads the latest value
  const isFocusedPanelRef = React.useRef(isFocusedPanel)
  isFocusedPanelRef.current = isFocusedPanel
  // Skip smooth scroll briefly after session switch (instant scroll already happened)
  const skipSmoothScrollUntilRef = React.useRef(0)
  // Track message commit boundaries so we can auto-scroll when a new user message
  // actually lands in state (important when attachments delay optimistic insertion).
  const prevLastMessageIdRef = React.useRef<string | null>(null)
  const prevMessageCountRef = React.useRef(0)
  const prevSessionIdForCommitScrollRef = React.useRef<string | null>(null)
  const internalTextareaRef = React.useRef<RichTextInputHandle>(null)
  const textareaRef = externalTextareaRef || internalTextareaRef
  // POO-391 U3: the send key for the inline follow-up composer follows the
  // shared `inputSettingsAtom` (kept fresh by the `input:changed` push), so a
  // settings change lands here without a conversation switch. Hydration is
  // owned by the composer's module-level ensureInputSettingsLoaded() — this
  // surface always co-mounts with the composer, so it never duplicates the
  // request and never imports the (much heavier) composer module.
  const sendMessageKey = useAtomValue(inputSettingsAtom).sendMessageKey
  const [openAnnotationRequest, setOpenAnnotationRequest] = React.useState<{
    messageId: string
    annotationId: string
    mode: 'view' | 'edit'
    anchorX?: number
    anchorY?: number
    nonce: number
  } | null>(null)
  const followUpOpenNonceRef = React.useRef(0)

  // Navigation for session branching
  const { navigate } = useNavigation()

  // POO-416 review fix 2: completed TurnCards skip re-render, so the inline
  // branch closure a card captured froze its session snapshot — the
  // auto-generated title landing after mount made「分支」name branches from
  // the STALE title. Read the CURRENT session / createSession / navigation /
  // i18n through a ref (same discipline as chatReferenceOptionsRef) and keep
  // a stable identity so the card's frozen reference is always current. The
  // supportsBranching gate stays at the JSX call site so non-branching
  // sessions still receive `undefined` (no BranchDropdown rendered).
  const turnBranchStateRef = React.useRef({
    session,
    createSession: appShellContext?.onCreateSession,
    navigate,
    t,
  })
  turnBranchStateRef.current = {
    session,
    createSession: appShellContext?.onCreateSession,
    navigate,
    t,
  }
  const handleBranchTurn = React.useCallback(async (messageId: string, options?: { newPanel?: boolean }) => {
    const { session, createSession, navigate, t } = turnBranchStateRef.current
    // Belt-and-suspenders for a card frozen while the gate was open: if the
    // session stopped supporting branching since, do nothing (the call-site
    // gate + the comparator's onBranch check hide the affordance on the next
    // ChatDisplay render anyway).
    if (!session?.supportsBranching) return
    try {
      const child = await createSession(
        session.workspaceId,
        {
          branchFromMessageId: messageId,
          branchFromSessionId: session.id,
          // POO-179: the branch name is persisted session
          // metadata, so it stays the untranslated baseline
          // form; localizing it here would freeze a
          // translation into the session list forever.
          name: `Branch of ${session.name || 'Untitled'}`,
          // Keep branch on the same backend/provider by inheriting parent session settings.
          llmConnection: session.llmConnection,
          model: session.model,
          permissionMode: session.permissionMode,
          workingDirectory: session.workingDirectory,
          enabledSourceSlugs: session.enabledSourceSlugs,
        }
      )
      navigate(routes.view.allSessions(child.id), { newPanel: resolveBranchNewPanelOption(options) })
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : t('chat.failedToCreateBranch')
      // POO-205 C6: coded project-binding errors map to
      // their per-locale copy (the transport preserves
      // the code; the raw message is the server's
      // canonical zh-Hans text, not the user's locale).
      const code = (error as { code?: unknown } | null)?.code
      // Matching stays on the raw server error text; only the
      // replacement guidance copy is localized.
      const message = code === 'BRANCH_PROJECT_MISMATCH'
        ? t('errors.branchProjectMismatch')
        : code === 'prj_not_found'
        // POO-205 C7a: branch source membership is
        // re-proved server-side — reuse the projects
        // panel's recovery copy (C1), no new key.
        ? t('projectMembers.error.notFound')
        : code === 'PROJECT_CONTEXT_UNAVAILABLE'
        ? t('errors.projectContextUnavailable')
        : rawMessage.includes('source and target providers must match')
        || rawMessage.includes('same provider/backend')
        ? t('chat.branchProviderMismatch')
        : rawMessage
      toast.error(t('toast.couldNotCreateBranch'), { description: message })
    }
  }, [])

  // Get isDark from useTheme hook for overlay theme
  // This accounts for scenic themes (like Haze) that force dark mode
  const { isDark } = useTheme()

  // Register as focus zone - when zone gains focus, focus the textarea
  // Guard with isFocusedPanelRef so only the focused panel responds in multi-panel layouts
  const { zoneRef, isFocused } = useFocusZone({
    zoneId: 'chat',
    enabled: isFocusedPanel,
    focusFirst: () => {
      if (isFocusedPanelRef.current) {
        textareaRef.current?.focus()
      }
    },
  })

  // Background tasks management
  const { tasks: backgroundTasks, killTask } = useBackgroundTasks({
    sessionId: session?.id ?? ''
  })

  // TurnCard expansion state — persisted to localStorage across session switches
  const {
    expandedTurns,
    toggleTurn,
    expandedActivityGroups,
    setExpandedActivityGroups,
  } = useTurnCardExpansion(session?.id)


  // ============================================================================
  // Search Highlighting (from session list search)
  // ============================================================================
  // Current match index for navigation (internal state, exposed via ref)
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0)
  const turnRefs = React.useRef<Map<string, HTMLDivElement>>(new Map())
  // Inject ::highlight() styles at runtime to avoid LightningCSS build warnings
  // (the optimizer doesn't recognize ::highlight as a valid pseudo-element yet)
  React.useEffect(() => {
    const id = 'search-highlight-styles'
    if (document.getElementById(id)) return
    const style = document.createElement('style')
    style.id = id
    style.textContent = `
      ::highlight(search-passive) { background-color: rgb(253 224 71 / 0.3); color: inherit; }
      ::highlight(search-active) { background-color: rgb(253 224 71); color: rgb(0 0 0 / 0.9); }
    `
    document.head.appendChild(style)
  }, [])
  // Flag to control when scrolling to matches should happen
  // Only scroll when: session changes with search active, or user clicks navigation
  const shouldScrollToMatchRef = React.useRef(false)
  const prevSessionIdForScrollRef = React.useRef<string | null>(null)

  // Use the external search query from props
  const searchQuery = externalSearchQuery || ''
  // Require 2+ characters to activate in-chat search (aligned with session list isSearchMode)
  const isSearchActive = searchQuery.trim().length >= 2

  // Focus textarea when zone gains focus via keyboard (Tab, Cmd+3, ArrowRight)
  // Requires isFocused to be true - respects zone architecture
  // Does NOT auto-focus just because session changed (that would steal focus from SessionList)
  // Uses isSearchModeActive (prop) instead of isSearchActive (query-based) to prevent
  // focus stealing when search is open but query is empty
  // In multi-panel layouts, only the focused panel should auto-focus its textarea
  useEffect(() => {
    if (session && !isSearchModeActive && isFocused && isFocusedPanel) {
      textareaRef.current?.focus()
    }
  }, [session?.id, isFocused, isSearchModeActive, isFocusedPanel])

  // Reset match state when session or search query changes
  useEffect(() => {
    const isSessionSwitch = prevSessionIdForScrollRef.current !== null && prevSessionIdForScrollRef.current !== session?.id
    prevSessionIdForScrollRef.current = session?.id ?? null

    // If session switched with search active, trigger scroll to first match
    if (isSessionSwitch && isSearchActive) {
      shouldScrollToMatchRef.current = true
    }

    setCurrentMatchIndex(0)
  }, [session?.id, searchQuery, isSearchActive])

  // Helper to count occurrences of a substring
  const countOccurrences = useCallback((text: string, query: string): number => {
    const lowerText = text.toLowerCase()
    const lowerQuery = query.toLowerCase()
    let count = 0
    let pos = 0
    while ((pos = lowerText.indexOf(lowerQuery, pos)) !== -1) {
      count++
      pos += lowerQuery.length
    }
    return count
  }, [])

  // Find ALL individual match occurrences (not just turns)
  // Returns array with unique matchId for each occurrence
  const matchingOccurrences = useMemo(() => {
    if (!searchQuery.trim() || !session?.messages) return []
    const startTime = performance.now()
    const query = searchQuery.toLowerCase()
    const turns = groupMessagesByTurn(session.messages, { isSessionProcessing: session.isProcessing })
    const matches: { matchId: string; turnId: string; turnIndex: number; matchIndexInTurn: number }[] = []

    for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
      const turn = turns[turnIndex]
      let textContent = ''
      let turnId = ''

      // Use getTurnKey() for consistent IDs between text scan and DOM refs
      turnId = getTurnKey(turn)

      if (turn.type === 'user') {
        const content = turn.message.content as unknown
        if (typeof content === 'string') {
          textContent = content
        } else if (Array.isArray(content)) {
          textContent = content
            .filter((block: { type?: string }) => block.type === 'text')
            .map((block: { text?: string }) => block.text || '')
            .join('\n')
        }
      } else if (turn.type === 'assistant') {
        if (turn.response?.text) {
          textContent = turn.response.text
        }
      } else if (turn.type === 'system') {
        textContent = turn.message.content
      }

      // Count occurrences in this turn's text content
      const occurrenceCount = countOccurrences(textContent, query)
      for (let i = 0; i < occurrenceCount; i++) {
        matches.push({
          matchId: `${turnId}-match-${i}`,
          turnId,
          turnIndex,
          matchIndexInTurn: i,
        })
      }
    }
    return matches
  }, [searchQuery, session?.messages, session?.isProcessing, countOccurrences])

  // Auto-expand pagination when search is active to show all matching turns
  // This ensures match count is stable and all matches are highlightable from the start
  useEffect(() => {
    if (!isSearchActive || matchingOccurrences.length === 0) return

    // Find the earliest matching turn index (reduce to avoid RangeError on large arrays)
    const earliestMatchTurnIndex = matchingOccurrences.reduce(
      (min, m) => m.turnIndex < min ? m.turnIndex : min,
      matchingOccurrences[0]!.turnIndex
    )
    const totalTurns = groupMessagesByTurn(session?.messages || [], { isSessionProcessing: session?.isProcessing }).length

    // Calculate how many turns we need to show to include all matches
    // totalTurns - visibleTurnCount = startIndex, so we need visibleTurnCount = totalTurns - earliestMatchTurnIndex + buffer
    const requiredVisibleCount = totalTurns - earliestMatchTurnIndex + 5 // +5 buffer for context

    if (requiredVisibleCount > visibleTurnCount) {
      setVisibleTurnCount(requiredVisibleCount)
    }
  }, [isSearchActive, matchingOccurrences, session?.messages, session?.isProcessing, visibleTurnCount])

  // Extract unique turn IDs that have matches (for highlighting)
  const matchingTurnIds = useMemo(() => {
    const uniqueTurnIds = new Set(matchingOccurrences.map(m => m.turnId))
    return Array.from(uniqueTurnIds)
  }, [matchingOccurrences])

  // With CSS Custom Highlight API, navigation is driven by logical matches — no DOM verification needed.
  const validMatches = matchingOccurrences

  // Auto-scroll to match ONLY when there's exactly one match
  // Multiple matches: user navigates with chevrons to avoid jarring scroll
  useEffect(() => {
    if (validMatches.length === 1 && isSearchActive) {
      shouldScrollToMatchRef.current = true
    }
  }, [validMatches.length, isSearchActive])

  // Scroll to current match turn
  // Only scrolls when shouldScrollToMatchRef is true (single match auto-scroll or nav button click)
  useEffect(() => {
    if (!shouldScrollToMatchRef.current) return

    if (validMatches.length > 0 && currentMatchIndex < validMatches.length) {
      const matchData = validMatches[currentMatchIndex]
      const { turnId, turnIndex } = matchData
      const totalTurns = totalTurnCountRef.current

      // Check if the match is outside the visible range
      const currentStartIndex = Math.max(0, totalTurns - visibleTurnCount)
      if (turnIndex < currentStartIndex) {
        const newVisibleCount = totalTurns - turnIndex + 5
        setVisibleTurnCount(newVisibleCount)
        return
      }

      // Scroll the turn into view
      const turnEl = turnRefs.current.get(turnId)
      if (turnEl) {
        const rect = turnEl.getBoundingClientRect()
        const buffer = 128
        const isVisible = rect.top >= buffer && rect.bottom <= window.innerHeight - buffer
        if (!isVisible) {
          turnEl.scrollIntoView({ behavior: 'instant', block: 'center' })
        }
      }
      shouldScrollToMatchRef.current = false
    }
  }, [validMatches, currentMatchIndex, session?.id, visibleTurnCount])

  // ---------------------------------------------------------------------------
  // CSS Custom Highlight API — non-destructive text highlighting
  // Creates browser-native highlight ranges over matching text without
  // modifying the DOM tree. Safe with React re-renders and streaming.
  // Uses cross-node matching: concatenates text across node boundaries
  // to find matches that span multiple DOM nodes (e.g. Shiki-split tokens).
  // ---------------------------------------------------------------------------

  const MAX_HIGHLIGHT_RANGES = 5000
  // Store computed ranges so the active-match effect can restyle without re-walking the DOM
  const highlightRangesRef = React.useRef<Range[]>([])

  // Effect 1: Walk DOM and collect highlight ranges when search/session/pagination changes
  useEffect(() => {
    const cssHighlights = getCSSHighlights()
    highlightRangesRef.current = []

    // Clear previous highlights
    try {
      cssHighlights?.delete('search-passive')
      cssHighlights?.delete('search-active')
    } catch { /* API unavailable — no-op */ }

    if (!searchQuery.trim() || !isSearchActive || !cssHighlights) return

    const query = searchQuery.toLowerCase()
    const matchingTurnIdSet = new Set(matchingTurnIds)
    if (matchingTurnIdSet.size === 0) return

    const rafId = requestAnimationFrame(() => {
      const allRanges: Range[] = []

      turnRefs.current.forEach((container, turnKey) => {
        if (allRanges.length >= MAX_HIGHLIGHT_RANGES) return
        if (!matchingTurnIdSet.has(turnKey)) return

        // For assistant turns, narrow search to response content root
        const searchRoot = container.querySelector('[data-search-root="response"]') || container

        // Collect ALL eligible text nodes (no query filter — needed for cross-node matching)
        const walker = document.createTreeWalker(
          searchRoot,
          NodeFilter.SHOW_TEXT,
          {
            acceptNode: (node) => {
              const parent = node.parentElement
              if (!parent) return NodeFilter.FILTER_REJECT
              const tag = parent.tagName.toLowerCase()
              if (tag === 'script' || tag === 'style') return NodeFilter.FILTER_REJECT
              if (parent.closest('[data-search-exclude="true"]')) return NodeFilter.FILTER_REJECT
              return NodeFilter.FILTER_ACCEPT
            },
          }
        )

        // Build concatenated string with node offset mapping for cross-node matching
        const textNodes: Text[] = []
        let currentNode: Node | null
        while ((currentNode = walker.nextNode())) {
          textNodes.push(currentNode as Text)
        }
        if (textNodes.length === 0) return

        const nodeOffsets: { node: Text; start: number; end: number }[] = []
        let totalLength = 0
        for (const node of textNodes) {
          const text = node.textContent || ''
          nodeOffsets.push({ node, start: totalLength, end: totalLength + text.length })
          totalLength += text.length
        }
        const concatenated = textNodes.map(n => n.textContent || '').join('')
        const lowerConcatenated = concatenated.toLowerCase()

        // Find all matches in the concatenated string
        let searchPos = 0
        while (searchPos < lowerConcatenated.length && allRanges.length < MAX_HIGHLIGHT_RANGES) {
          const idx = lowerConcatenated.indexOf(query, searchPos)
          if (idx === -1) break
          const matchEnd = idx + query.length

          // Create a Range spanning the match (may cross node boundaries)
          try {
            const range = new Range()
            let startSet = false

            for (const offset of nodeOffsets) {
              if (offset.end <= idx) continue
              if (offset.start >= matchEnd) break

              if (!startSet) {
                range.setStart(offset.node, idx - offset.start)
                startSet = true
              }
              range.setEnd(offset.node, Math.min(offset.end - offset.start, matchEnd - offset.start))
            }

            if (startSet) {
              allRanges.push(range)
            }
          } catch {
            // Range creation can fail if node was removed during walk
          }

          searchPos = matchEnd
        }
      })

      // Store ranges for the active-match effect to use
      highlightRangesRef.current = allRanges

      if (allRanges.length === 0 && matchingTurnIdSet.size > 0) {
        console.warn('[search-highlight] 0 ranges from', matchingTurnIdSet.size, 'matching turns — possible turn ID mismatch')
      }

      if (allRanges.length === 0) return

      try {
        // Apply all ranges as passive initially — the active-match effect will restyle
        cssHighlights.set('search-passive', new Highlight(...allRanges))
      } catch {
        // Highlight API call failed — degrade gracefully
      }
    })

    return () => cancelAnimationFrame(rafId)
  }, [searchQuery, isSearchActive, matchingTurnIds, session?.id, visibleTurnCount])

  // Effect 2: Update active/passive highlight split when navigation index changes
  // Lightweight — just reshuffles existing Range objects between two Highlight instances
  useEffect(() => {
    const cssHighlights = getCSSHighlights()
    const allRanges = highlightRangesRef.current
    if (!cssHighlights || allRanges.length === 0) return

    try {
      const activeRange = allRanges[currentMatchIndex]
      if (activeRange) {
        const passiveRanges = allRanges.filter((_, i) => i !== currentMatchIndex)
        cssHighlights.set('search-passive', new Highlight(...passiveRanges))
        cssHighlights.set('search-active', new Highlight(activeRange))
      } else {
        cssHighlights.set('search-passive', new Highlight(...allRanges))
        cssHighlights.delete('search-active')
      }
    } catch { /* graceful degradation */ }
  }, [currentMatchIndex])

  // Navigate to next match (no looping - stops at last match)
  const goToNextMatch = useCallback(() => {
    if (validMatches.length === 0) return
    setCurrentMatchIndex(prev => {
      // Don't loop - stop at last match
      if (prev >= validMatches.length - 1) return prev
      shouldScrollToMatchRef.current = true
      return prev + 1
    })
  }, [validMatches])

  // Navigate to previous match (no looping - stops at first match)
  const goToPrevMatch = useCallback(() => {
    if (validMatches.length === 0) return
    setCurrentMatchIndex(prev => {
      // Don't loop - stop at first match
      if (prev <= 0) return prev
      shouldScrollToMatchRef.current = true
      return prev - 1
    })
  }, [validMatches])

  // With CSS Highlight API, highlighting is instant — no settling phase
  const isHighlighting = false

  // Expose navigation via imperative handle (for session list navigation controls)
  React.useImperativeHandle(ref, () => ({
    goToNextMatch,
    goToPrevMatch,
    matchCount: validMatches.length,
    currentMatchIndex,
    isHighlighting,
  }), [goToNextMatch, goToPrevMatch, validMatches.length, currentMatchIndex])

  // Notify parent when match info (count, index, highlighting state) changes
  useEffect(() => {
    onMatchInfoChange?.({
      count: validMatches.length,
      index: currentMatchIndex,
      isHighlighting,
      sessionId: session?.id ?? null,
    })
  }, [validMatches.length, currentMatchIndex, isHighlighting, session?.id, onMatchInfoChange])

  // ============================================================================
  // Overlay State Management
  // ============================================================================

  // Overlay state - controls which overlay is shown (if any)
  const [overlayState, setOverlayState] = useState<OverlayState>(null)

  // Diff viewer settings - loaded from user preferences on mount, persisted on change
  // These settings are stored in ~/.polo-ai/preferences.json (not localStorage)
  const [diffViewerSettings, setDiffViewerSettings] = useState<Partial<DiffViewerSettings>>({})

  // Load diff viewer settings from preferences on mount
  useEffect(() => {
    window.electronAPI.readPreferences().then(({ content }) => {
      try {
        const prefs = JSON.parse(content)
        if (prefs.diffViewer) {
          setDiffViewerSettings(prefs.diffViewer)
        }
      } catch {
        // Ignore parse errors, use defaults
      }
    })
  }, [])

  // Persist diff viewer settings to preferences when changed
  const handleDiffViewerSettingsChange = useCallback((settings: DiffViewerSettings) => {
    setDiffViewerSettings(settings)
    // Read current preferences, merge in new settings, write back
    window.electronAPI.readPreferences().then(({ content }) => {
      try {
        const prefs = JSON.parse(content)
        prefs.diffViewer = settings
        prefs.updatedAt = Date.now()
        window.electronAPI.writePreferences(JSON.stringify(prefs, null, 2))
      } catch {
        // If preferences malformed, create fresh with just diffViewer
        window.electronAPI.writePreferences(JSON.stringify({ diffViewer: settings, updatedAt: Date.now() }, null, 2))
      }
    })
  }, [])

  // Close overlay handler
  const handleCloseOverlay = useCallback(() => {
    setOverlayState(null)
  }, [])

  // Extract overlay cards for activity-based overlays (Input/Output, future extensible)
  const overlayCards = useMemo(() => {
    if (!overlayState || overlayState.type !== 'activity') return []
    return extractOverlayCards(overlayState.activity)
    // POO-179: card labels/fallbacks are display copy — re-derive on language change.
  }, [overlayState, i18nInstance.language])

  // Parsed output data for legacy output-only activity overlays
  const activityOutputOverlayData = useMemo(() => {
    if (!overlayState || overlayState.type !== 'activity') return null
    return extractOverlayData(overlayState.activity)
    // POO-179: derived titles/fallbacks are display copy — re-derive on language change.
  }, [overlayState, i18nInstance.language])

  // Stacked input/output cards are only enabled for Bash and MCP tools
  const useStackedActivityOverlay = useMemo(() => {
    if (!overlayState || overlayState.type !== 'activity') return false
    return isStackedActivityTool(overlayState.activity)
  }, [overlayState])

  // Pop-out handler - opens message in overlay (read-only markdown)
  const handlePopOut = useCallback((message: Message) => {
    if (!session) return
    setOverlayState({
      type: 'markdown',
      content: message.content,
    })
  }, [session])

  // Ref to track total turn count for scroll handler
  const totalTurnCountRef = React.useRef(0)

  // Latest message metadata (for commit-time auto-scroll)
  const messageCount = session?.messages.length ?? 0
  const lastMessage = messageCount > 0 ? session?.messages[messageCount - 1] : undefined
  const lastMessageId = lastMessage?.id
  const lastMessageRole = lastMessage?.role

  const pendingFollowUpAnnotationsComputed = useMemo<PendingFollowUpAnnotation[]>(() => {
    if (!session?.messages?.length) return []

    const pending: PendingFollowUpAnnotation[] = []

    for (const message of session.messages) {
      if (message.role !== 'assistant' && message.role !== 'plan') continue
      if (!message.annotations?.length) continue

      for (const annotation of message.annotations) {
        const note = getAnnotationNoteText(annotation)
        if (!note) continue
        if (isAnnotationFollowUpSent(annotation)) continue

        pending.push({
          messageId: message.id,
          annotationId: annotation.id,
          note,
          selectedText: extractAnnotationSelectedText(annotation, message.content),
          createdAt: annotation.updatedAt ?? annotation.createdAt,
          color: annotation.style?.color,
          meta: asRecord(annotation.meta) ?? undefined,
        })
      }
    }

    return pending.sort((a, b) => a.createdAt - b.createdAt)
  }, [session?.messages])
  // POO-421 B2: keep the derived list's IDENTITY when its content did not
  // change. Every streamed text delta rebuilds `session.messages` (the
  // streaming message grows), which recomputes this list into a deep-equal
  // but fresh array — that would cascade through `followUpInputItems` and
  // into the `inputProps` memo and re-render the composer per delta. The
  // annotation-bearing message objects keep their identity across deltas, so
  // comparing the derived FIELDS decides precisely: equal fields → previous
  // reference, any real change → new reference.
  const pendingFollowUpAnnotationsRef = React.useRef<PendingFollowUpAnnotation[]>([])
  const pendingFollowUpAnnotations = useMemo<PendingFollowUpAnnotation[]>(() => {
    const previous = pendingFollowUpAnnotationsRef.current
    if (samePendingFollowUpAnnotations(previous, pendingFollowUpAnnotationsComputed)) {
      return previous
    }
    pendingFollowUpAnnotationsRef.current = pendingFollowUpAnnotationsComputed
    return pendingFollowUpAnnotationsComputed
  }, [pendingFollowUpAnnotationsComputed])

  const followUpInputItems = useMemo(() => {
    return pendingFollowUpAnnotations.map((followUp, idx) => ({
      id: `${followUp.messageId}:${followUp.annotationId}`,
      messageId: followUp.messageId,
      annotationId: followUp.annotationId,
      index: idx + 1,
      noteLabel: normalizeFollowUpText(followUp.note),
      selectedText: truncateForChipTooltip(followUp.selectedText, 260),
      color: followUp.color,
    }))
  }, [pendingFollowUpAnnotations])

  // Resize can change whether the shortcut is needed without changing the
  // user's sticky-bottom preference (e.g. while reading history). The sync is
  // a pure geometry read: it never ends the arrival feedback (POO170-R1-01 —
  // feedback only ends on an upward user scroll below, Recap, session/panel
  // changes, the 1500ms expiry or unmount), and it never assumes that a
  // parked viewport will be scrolled by a pending follow. Growth can land
  // while the 500ms session-switch guard skips that follow, so skipping the
  // entry sync on growth would leave real distance unsurfaced
  // (POO170-R2-01); the entry simply reflects the geometry and the follow
  // clears it again if it does run.
  const updateLatestShortcut = useCallback(() => {
    const viewport = scrollViewportRef.current
    if (!viewport) return
    const away = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight >= 20
    setAwayFromBottomSessionId(away ? session?.id ?? null : null)
  }, [session?.id])

  // Track scroll position to toggle sticky-bottom behavior
  // - User scrolls up → unstick (stop auto-scrolling)
  // - User scrolls back to bottom → re-stick (resume auto-scrolling)
  // Also handles loading more turns when scrolling near top
  const handleScroll = React.useCallback(() => {
    const viewport = scrollViewportRef.current
    if (!viewport) return
    const { scrollTop, scrollHeight, clientHeight } = viewport
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight
    // 20px threshold for "at bottom" detection
    isStickToBottomRef.current = distanceFromBottom < 20
    updateLatestShortcut()
    // Only a viewport that moved upward is the user leaving the latest
    // position. The sticky-bottom follow itself also produces scroll events
    // across a temporary gap (content grew below), and those move downward.
    const settled = settledScrollGeometryRef.current
    if (distanceFromBottom >= 20 && settled !== null && scrollTop < settled.scrollTop) clearLatestFeedback()
    settledScrollGeometryRef.current = { scrollHeight, scrollTop }

    // Load more turns when scrolling near top (within 100px)
    if (scrollTop < 100) {
      setVisibleTurnCount(prev => {
        // Check if there are more turns to load
        const currentStartIndex = Math.max(0, totalTurnCountRef.current - prev)
        if (currentStartIndex <= 0) return prev // Already showing all

        // Remember scroll height before adding more items
        const prevScrollHeight = viewport.scrollHeight

        // Schedule scroll position adjustment after render
        requestAnimationFrame(() => {
          const newScrollHeight = viewport.scrollHeight
          viewport.scrollTop = newScrollHeight - prevScrollHeight + scrollTop
        })

        return prev + TURNS_PER_PAGE
      })
    }
  }, [updateLatestShortcut, clearLatestFeedback])

  // Set up scroll event listener. Re-bound per session id so a null→session
  // caller attaches after the viewport mounts instead of never (POO-111
  // RECAP-04); `session?.id` is only a re-bind trigger here.
  React.useEffect(() => {
    void session?.id
    const viewport = scrollViewportRef.current
    if (!viewport) return
    viewport.addEventListener('scroll', handleScroll)
    updateLatestShortcut()
    return () => viewport.removeEventListener('scroll', handleScroll)
  }, [handleScroll, session?.id, updateLatestShortcut])

  // Auto-scroll using ResizeObserver for streaming content
  // Initial scroll is handled by ScrollOnMount (useLayoutEffect, before paint)
  React.useEffect(() => {
    const viewport = scrollViewportRef.current
    if (!viewport) return

    const prevSessionId = prevSessionIdRef.current
    const isSessionSwitch = prevSessionId !== session?.id
    prevSessionIdRef.current = session?.id ?? null

    // On session switch: reset UI state (scroll handled by ScrollOnMount)
    if (isSessionSwitch) {
      isStickToBottomRef.current = true
      setAwayFromBottomSessionId(null)
      setVisibleTurnCount(TURNS_PER_PAGE)
      // P0-2 buffer hygiene: the previous session's ephemeral
      // tool_input_delta buffers have no live consumer once we switch away —
      // drop them so a mid-stream switch never leaves stale partials resident
      // for the session's lifetime (the per-toolUseId cleanup in TurnCard only
      // runs for the turn currently rendered there).
      if (prevSessionId) clearGenUiToolInputDeltasForSession(prevSessionId)
    }

    // Debounced scroll for streaming - waits for layout to settle.
    // The gate re-checks stickiness when the timer fires, so a Recap click
    // that unstuck the bottom between schedule and fire is respected.
    const stickyBottomScrollGate = stickyBottomScrollGateRef.current

    const resizeObserver = new ResizeObserver(() => {
      // Refresh the settled baseline so a follow-on scroll event compares
      // against post-resize geometry instead of stale pre-resize values.
      settledScrollGeometryRef.current = { scrollHeight: viewport.scrollHeight, scrollTop: viewport.scrollTop }
      updateLatestShortcut()
      // POO-467 E2E BUG-1: while a deep-link target is pending (waiting to
      // appear or holding its landing), the viewport belongs to the focus
      // intent — neither bottom-follow may fight it.
      if (focusHoldRef.current) return
      // Unfocused panels: always scroll to bottom instantly (user isn't reading them)
      if (!isFocusedPanelRef.current) {
        messagesEndRef.current?.scrollIntoView({ behavior: 'instant' })
        return
      }

      // Focused panel: respect sticky-bottom preference
      if (!isStickToBottomRef.current) return

      // Clear pending scroll and wait for layout to settle
      stickyBottomScrollGate?.schedule(() => {
        // BUG-1: same deep-link ownership as the observer above (a follow
        // scheduled before the focus intent armed must not fire past it).
        if (focusHoldRef.current) return
        // Skip smooth scroll if we just did an instant scroll (session switch/lazy load)
        if (Date.now() < skipSmoothScrollUntilRef.current) return
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
      })
    })

    // Observe the scroll content container (first child of viewport)
    const content = viewport.firstElementChild
    if (content) {
      resizeObserver.observe(content)
    }
    resizeObserver.observe(viewport)

    return () => {
      resizeObserver.disconnect()
      stickyBottomScrollGate?.cancel()
    }
  }, [session?.id, updateLatestShortcut])

  // Commit-time auto-scroll for new user messages.
  // This complements submit-time scrolling and covers cases where attachments delay
  // optimistic message insertion (e.g., thumbnail generation/resizing).
  React.useEffect(() => {
    const currentSessionId = session?.id ?? null

    // Reset baseline on session switch; defer to ScrollOnMount/session-switch logic.
    if (prevSessionIdForCommitScrollRef.current !== currentSessionId) {
      prevSessionIdForCommitScrollRef.current = currentSessionId
      prevLastMessageIdRef.current = lastMessageId ?? null
      prevMessageCountRef.current = messageCount
      return
    }

    const previousCount = prevMessageCountRef.current
    const previousLastId = prevLastMessageIdRef.current
    const messageActuallyChanged = !!lastMessageId && lastMessageId !== previousLastId
    const countIncreased = messageCount > previousCount

    // Update baselines before early returns to keep refs consistent.
    prevLastMessageIdRef.current = lastMessageId ?? null
    prevMessageCountRef.current = messageCount

    if (!messageActuallyChanged || !countIncreased) return
    if (lastMessageRole !== 'user') return

    // Sending a message should always re-stick to bottom.
    isStickToBottomRef.current = true

    requestAnimationFrame(() => {
      // Re-check before executing: a Recap click may have unstuck the bottom
      // after this scroll was scheduled.
      if (!isStickToBottomRef.current) return
      messagesEndRef.current?.scrollIntoView({
        behavior: isFocusedPanelRef.current ? 'smooth' : 'instant',
      })
    })
  }, [session?.id, messageCount, lastMessageId, lastMessageRole])

  // Handle message submission from InputContainer
  // Backend handles interruption and queueing if currently processing
  // POO-421 B2: stable identity — `session` is read through composerSessionRef
  // (it only contributes the id here, which does not change during streaming),
  // and the remaining deps are individually stable across text deltas, so the
  // inputProps memo below holds through a pure streaming storm.
  // ==========================================================================
  // POO-567 (Q5-B/Q4-A): the plan card's 要改 / 不做了 exits.
  //
  // 要改 (Q5-B): the click ONLY focuses the main composer and prefills the
  // revise lead-in (via the existing craft:insert-text channel). NO server
  // call — the plan card stays awaiting and the prefill stays a draft
  // (PUI-02 semantics). When the user actually SENDS, handleSubmit routes
  // the text through `resolvePlanReview {action:'revise'}` (the revise exit
  // marks the old plan superseded and the base's revise turn carries the
  // marker). The routing is armed per click and validated at send time
  // against the live transcript — if the plan was resolved in the meantime,
  // the send falls through the NORMAL path so text is never lost.
  // ==========================================================================
  const planReviseTargetRef = React.useRef<{ planPath: string; messageId: string } | null>(null)

  const handleRevisePlan = useCallback((planPath: string | undefined, messageId?: string) => {
    const current = composerSessionRef.current
    if (!current) return
    // Resolve the target against the live transcript — the awaiting plan
    // this card's button belonged to. POO-567 review P2-3 gap ①: when the
    // click carries a messageId (a real plan card), THAT card must still be
    // awaiting — a resolved card never arms (and never silently re-targets
    // another awaiting plan); only the bare-planPath legacy path may fall
    // back to the latest awaiting plan.
    const clickedAwaiting = current.messages.find(m =>
      m.role === 'plan'
      && (messageId ? m.id === messageId : true)
      && m.planReviewState === undefined
      && (!planPath || m.planPath === planPath)
    )
    if (messageId && !clickedAwaiting) return
    const planMessage = clickedAwaiting
      ?? (messageId ? undefined : current.messages.findLast(m => m.role === 'plan' && m.planReviewState === undefined))
    if (!planMessage?.planPath) return
    planReviseTargetRef.current = { planPath: planMessage.planPath, messageId: planMessage.id }
    // POO-567 review P1-4: the prefill rides mode 'if-empty' — a draft that
    // already has content means the user is writing their feedback, so the
    // insert only FOCUSES (never overwrites); an empty draft gets the
    // lead-in (the full-replace default stays reserved for the file-editor
    // handoff).
    window.dispatchEvent(new CustomEvent('craft:insert-text', {
      detail: { text: t('plan.revisePrefill'), sessionId: current.id, mode: 'if-empty' },
    }))
  }, [t])

  // POO-567 (Q7-C): the capsule's two buttons ride the resolvePlanModeRequest
  // session command — 'enter' flips the overlay (turn continues either way);
  // 'execute' declines and keeps the record's remnant line server-side.
  const handleResolvePlanModeRequest = useCallback((action: 'enter' | 'execute') => {
    const current = composerSessionRef.current
    const request = pendingPlanModeRequestRef.current
    if (!current || !request) return
    void window.electronAPI.sessionCommand(current.id, {
      type: 'resolvePlanModeRequest',
      requestId: request.requestId,
      action,
    }).catch((error) => {
      toast.error(t('chat.unknownError'), {
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }, [t])

  // The prop mirror for the callback above (composerSessionRef covers the
  // session; the request itself rides a ref so the callback stays stable).
  const pendingPlanModeRequestRef = React.useRef(pendingPlanModeRequest)
  pendingPlanModeRequestRef.current = pendingPlanModeRequest

  const handleDiscardPlan = useCallback((planPath: string | undefined, messageId?: string) => {
    const current = composerSessionRef.current
    if (!current) return
    const planMessage = current.messages.findLast(m =>
      m.role === 'plan'
      && m.planReviewState === undefined
      && (messageId ? m.id === messageId : true)
      && (!planPath || m.planPath === planPath)
    )
    const targetPath = planMessage?.planPath ?? planPath
    if (!targetPath) return
    void window.electronAPI.sessionCommand(current.id, {
      type: 'resolvePlanReview',
      action: 'discard',
      planPath: targetPath,
    }).catch((error) => {
      toast.error(t('chat.unknownError'), {
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }, [t])

  const handleSubmit = useCallback((message: string, attachments?: FileAttachment[], skillSlugs?: string[], elementReferences?: WebElementReference[], projectAssetRefs?: ProjectAssetMentionDraft[], fileSelectionReferences?: FileSelectionReference[]) => {
    const session = composerSessionRef.current
    const hasBaseMessage = message.trim().length > 0

    // POO-567 (Q5-B): an armed revise target routes the send through the
    // revise exit — the text becomes the feedback message (server-side send
    // path), the old plan is marked superseded immediately. Guards: the
    // plan must STILL be awaiting (validated live — another window may have
    // resolved it), the draft must be text-only (the revise command carries
    // no attachments; with attachments the normal send acts as the feedback
    // instead), and skill mentions must be absent (the revise command
    // carries none — a $skill send keeps the normal path, review P2-3 ③).
    // The arm clears on every send either way — EXCEPT the lead-in-only
    // guard below, which keeps it armed for the real feedback send.
    const reviseTarget = planReviseTargetRef.current
    planReviseTargetRef.current = null
    if (session && reviseTarget && hasBaseMessage
      && !attachments?.length && !elementReferences?.length
      && !projectAssetRefs?.length && !fileSelectionReferences?.length
      && !skillSlugs?.length) {
      const stillAwaiting = session.messages.some(m =>
        m.role === 'plan'
        && m.id === reviseTarget.messageId
        && m.planPath === reviseTarget.planPath
        && m.planReviewState === undefined
      )
      // POO-567 review P2-3 gap ②: a draft that is ONLY the revise lead-in
      // is not feedback — do not send it; focus the composer so the user
      // completes their feedback. The arm stays alive for that send while
      // the plan is still awaiting (a stale arm would die silently).
      if (message.trim() === t('plan.revisePrefill').trim()) {
        if (stillAwaiting) planReviseTargetRef.current = reviseTarget
        window.dispatchEvent(new CustomEvent('craft:focus-input', { detail: { sessionId: session.id } }))
        return
      }
      if (stillAwaiting) {
        void window.electronAPI.sessionCommand(session.id, {
          type: 'resolvePlanReview',
          action: 'revise',
          planPath: reviseTarget.planPath,
          feedback: message.trim(),
        }).catch((error) => {
          toast.error(t('chat.unknownError'), {
            description: error instanceof Error ? error.message : String(error),
          })
        })
        isStickToBottomRef.current = true
        requestAnimationFrame(() => {
          if (!isStickToBottomRef.current) return
          messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
        })
        return
      }
    }
    const followUpSection = formatFollowUpSection(pendingFollowUpAnnotations, {
      includeTopSeparator: hasBaseMessage,
    })
    const messageWithFollowUps = followUpSection.length > 0
      ? (hasBaseMessage ? `${message}\n\n${followUpSection}` : followUpSection)
      : message
    const normalizedMessage = normalizeFollowUpsMarkdown(messageWithFollowUps)

    // POO-305 D2 (CMD-03): send-time expansion — entry 1 of 2 (the
    // conversation input). The message-leading `/名称` expands into the
    // prompt's body (the stored user message); a non-matching name goes out
    // verbatim. Skill mentions were resolved upstream; the expanded body is
    // an ordinary message (it may itself point at skills).
    const expandedMessage = isProjectSession
      ? expandPromptInvocation(normalizedMessage, projectPromptTemplates)
      : normalizedMessage

    // Force stick-to-bottom when user sends a message
    isStickToBottomRef.current = true
    onSendMessage(expandedMessage, attachments, skillSlugs, elementReferences, projectAssetRefs, fileSelectionReferences)

    // Persist sent marker on follow-up annotations so TurnCard can distinguish
    // sent vs pending follow-ups. If user edits a follow-up later, TurnCard
    // clears these markers and the annotation becomes pending again.
    if (session && pendingFollowUpAnnotations.length > 0) {
      const sentAt = Date.now()
      void Promise.all(pendingFollowUpAnnotations.map((followUp) => {
        const currentMeta = followUp.meta ?? {}
        const currentFollowUpMeta = asRecord(currentMeta.followUp) ?? {}

        return window.electronAPI.sessionCommand(session.id, {
          type: 'updateAnnotation',
          messageId: followUp.messageId,
          annotationId: followUp.annotationId,
          patch: {
            meta: {
              ...currentMeta,
              followUp: {
                ...currentFollowUpMeta,
                text: followUp.note,
                lastSentAt: sentAt,
                lastSentText: followUp.note,
              },
            },
          },
        })
      })).catch((error) => {
        console.error('[ChatDisplay] Failed to mark follow-up annotations as sent:', error)
      })
    }

    // Immediately scroll to bottom after sending - use requestAnimationFrame
    // to ensure the DOM has updated with the new message. Re-checks sticky so
    // a Recap click landing in between is not overridden.
    requestAnimationFrame(() => {
      if (!isStickToBottomRef.current) return
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    })
  }, [onSendMessage, isProjectSession, projectPromptTemplates, pendingFollowUpAnnotations, t])

  // POO-416 review fix 2 (props audit): same frozen-closure hazard as the
  // branch handler — a completed card's follow-up「保存并发送」kept the send
  // gate (session + disabled/connection flags) from its last render, so a
  // flag flipping afterwards never reached the frozen copy. Read the current
  // gate through a ref and keep a stable identity.
  const followUpSendGateRef = React.useRef({ session, isInputDisabled, disableSend, connectionUnavailable, t })
  followUpSendGateRef.current = { session, isInputDisabled, disableSend, connectionUnavailable, t }
  const handleSaveAndSendFollowUp = useCallback((_target: {
    messageId: string
    annotationId: string
    note: string
    selectedText: string
  }) => {
    const { session, isInputDisabled, disableSend, connectionUnavailable, t } = followUpSendGateRef.current
    if (!session) return

    if (isInputDisabled || disableSend || connectionUnavailable) {
      toast.error(t('toast.cannotSendRightNow'), {
        description: t('chat.sendingDisabled'),
      })
      return
    }

    // Mimic pressing Send in the input after Save completes.
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('craft:submit-input', {
        detail: { sessionId: session.id },
      }))
    }, 0)
  }, [])

  // Handle stop request from InputContainer
  // silent=true when redirecting (sending new message), silent=false when user clicks Stop button
  // POO-421 B2: stable identity — `session` comes from composerSessionRef and
  // `t` is the only other dep; both stay put during pure text streaming.
  const handleStop = useCallback((silent = false) => {
    const session = composerSessionRef.current
    if (!session?.isProcessing) return
    window.electronAPI.cancelProcessing(session.id, silent).catch(error => {
      console.error('[ChatDisplay] Failed to cancel processing:', error)
      // Redirect-internal stops stay silent; user-initiated stops surface the
      // failure so the session is not stuck "generating" with no feedback.
      // isProcessing stays untouched - it is driven by server events.
      if (!silent) {
        toast.error(t('toast.stopResponseFailed'))
      }
    })
  }, [t])

  // Per-frame scroll compensation during input height animation
  // Only compensate when user is "stuck to bottom" - otherwise let them control their scroll position
  const handleAnimatedHeightChange = React.useCallback((delta: number) => {
    if (!isStickToBottomRef.current) return
    const viewport = scrollViewportRef.current
    if (!viewport) return
    // Adjust scroll to maintain position relative to content
    viewport.scrollTop += delta
  }, [])

  // Handle structured input responses (permissions, credentials, questions)
  // POO-421 B2: stable identity — the deps are the App-level request records
  // and responder callbacks, which do not change during pure text streaming.
  const handleStructuredResponse = useCallback((response: StructuredResponse): void | Promise<void> => {
    if ((response.type === 'permission' || response.type === 'admin_approval') && pendingPermission && onRespondToPermission) {
      if (response.type === 'permission') {
        const permResponse = response as PermissionResponse
        // POO-425: forward response options (「始终允许」 sends
        // `persistent: true`); browser_action keeps its digest/phase payload.
        const options = (permResponse.browserActionDigest || permResponse.options)
          ? {
              ...(permResponse.browserActionDigest ? { browserActionDigest: permResponse.browserActionDigest, browserActionPhase: permResponse.browserActionPhase } : {}),
              ...permResponse.options,
            }
          : undefined
        onRespondToPermission(
          pendingPermission.sessionId,
          pendingPermission.requestId,
          permResponse.allowed,
          permResponse.alwaysAllow,
          options
        )
        return
      }

      const adminResponse = response as AdminApprovalResponse
      onRespondToPermission(
        pendingPermission.sessionId,
        pendingPermission.requestId,
        adminResponse.approved,
        false,
        { rememberForMinutes: adminResponse.rememberForMinutes }
      )
    } else if (response.type === 'credential' && pendingCredential && onRespondToCredential) {
      const credResponse = response as CredentialResponse
      onRespondToCredential(
        pendingCredential.sessionId,
        pendingCredential.requestId,
        credResponse
      )
    } else if (response.type === 'question' && pendingQuestion && onRespondToQuestion) {
      // Awaited by QuestionRequest: a transient_failure rejection keeps the
      // card's state; terminal results unmount it via the App-level cleanup.
      return onRespondToQuestion(pendingQuestion.sessionId, { action: 'answer', response: response.response })
        .then(() => undefined)
    } else if (response.type === 'question_cancel' && pendingQuestion && onRespondToQuestion) {
      return onRespondToQuestion(pendingQuestion.sessionId, { action: 'cancel', requestId: response.requestId })
        .then(() => undefined)
    }
  }, [pendingPermission, onRespondToPermission, pendingCredential, onRespondToCredential, pendingQuestion, onRespondToQuestion])

  // Build structured input state from pending requests (permissions take priority)
  const structuredInput: StructuredInputState | undefined = React.useMemo(() => {
    if (pendingPermission) {
      if (pendingPermission.type === 'admin_approval') {
        return {
          type: 'admin_approval',
          data: {
            appName: pendingPermission.appName || pendingPermission.toolName || 'System action',
            reason: pendingPermission.reason || pendingPermission.description,
            impact: pendingPermission.impact,
            command: pendingPermission.command || '',
            requiresSystemPrompt: pendingPermission.requiresSystemPrompt ?? true,
            rememberForMinutes: pendingPermission.rememberForMinutes ?? 10,
          },
        }
      }
      return { type: 'permission', data: pendingPermission }
    }
    if (pendingCredential) {
      return { type: 'credential', data: pendingCredential }
    }
    if (pendingQuestion) {
      return { type: 'question', data: pendingQuestion }
    }
    return undefined
  }, [pendingPermission, pendingCredential, pendingQuestion])

  // Memoize turn grouping - avoids O(n) iteration on every render/keystroke
  // POO-416 C3: the previous result feeds back into groupMessagesByTurn so
  // turns with unchanged sources keep their object identity — that lets the
  // TurnCard memo comparator (activities/response identity checks) skip every
  // historical card during streaming instead of re-rendering the whole
  // conversation per text delta.
  const previousTurnsRef = React.useRef<Turn[]>([])
  // POO-260 U-C12: the injected-set map for the 「参考了 N 条记忆」 row —
  // read from the server-stamped final assistant messages
  // (takeMemoryReferencesForTurn 生产调用); keyed by backend turnId.
  const stampedMemoryReferencesByTurnId = React.useMemo(() => {
    const map: Record<string, MemoryReferenceItem[]> = {}
    for (const message of session?.messages ?? []) {
      if (message.role !== 'assistant' || !message.turnId) continue
      const refs = message.memoryReferences
      if (!Array.isArray(refs) || refs.length === 0) continue
      const list = map[message.turnId] ?? (map[message.turnId] = [])
      for (const ref of refs) {
        if (list.some(existing => existing.id === ref.id)) continue
        list.push({ id: ref.id, ...(ref.title ? { title: ref.title } : {}), via: 'injected' })
      }
    }
    return map
  }, [session?.messages])

  const allTurns = React.useMemo(() => {
    const nextTurns = session
      ? groupMessagesByTurn(session.messages, { isSessionProcessing: session.isProcessing }, previousTurnsRef.current)
      : []
    previousTurnsRef.current = nextTurns
    return nextTurns
  }, [session?.messages, session?.isProcessing])

  // Keep ref in sync for scroll handler
  totalTurnCountRef.current = allTurns.length

  // Reverse pagination: only render last N turns for fast initial render
  const startIndex = Math.max(0, allTurns.length - visibleTurnCount)
  const turns = allTurns.slice(startIndex)
  const hasMoreAbove = startIndex > 0

  // POO-253 / CMD-06: ephemeral draft cards anchored at their chronological
  // position (chat-anchored-cards.ts). Each card inserts BEFORE the first
  // turn that started after the draft was proposed; bucket keys are indexes
  // into allTurns, remapped onto the pagination slice at read time.
  const anchoredCardBuckets = React.useMemo(() => {
    const cards = [...(projectSkillDraftCards ?? []), ...(projectPromptDraftCards ?? [])]
    if (cards.length === 0) return null
    return buildAnchoredCardBuckets(allTurns.map(turn => turn.timestamp), cards)
  }, [projectSkillDraftCards, projectPromptDraftCards, allTurns])

  const draftCardsBucketAt = useCallback((localIndex: number): AnchoredStreamCard[] | null => {
    // Bucket keys are indexes into allTurns; the local index maps through the
    // pagination slice.
    return anchoredCardBuckets?.get(startIndex + localIndex) ?? null
  }, [anchoredCardBuckets, startIndex])

  // ============================================================================
  // Latest-user-message Recap (POO-111)
  // ============================================================================

  // The latest *sent* user turn — pending/queued sends never replace it, and
  // interleaved system/error/auth turns don't hide it.
  const recapTargetInfo = useMemo(() => selectLatestSentUserTurn(allTurns), [allTurns])
  const recapTarget = useMemo(() => {
    if (!recapTargetInfo) return null
    return { turnKey: getTurnKey(recapTargetInfo.turn), turnIndex: recapTargetInfo.index }
  }, [recapTargetInfo])

  // Reveal offset derived from the same CHAT_LAYOUT spacing the message list
  // uses (container padding + user-message top padding), so the target lands
  // just below the fade mask without a second hardcoded constant.
  const recapTopOffsetPx = compactMode
    ? tailwindPaddingTopPx('py-4', 'pt-2')
    : tailwindPaddingTopPx(CHAT_LAYOUT.containerPaddingY, CHAT_LAYOUT.userMessagePadding)

  const ensureRecapTargetRendered = useCallback((turnIndex: number) => {
    if (turnIndex < 0) return
    setVisibleTurnCount(prev => Math.max(prev, allTurns.length - turnIndex))
  }, [allTurns.length])

  const recap = useUserMessageRecap({
    sessionId: session?.id ?? null,
    target: recapTarget,
    startIndex,
    scrollViewportRef,
    turnRefs,
    topOffsetPx: recapTopOffsetPx,
    paused: messagesLoading,
    ensureTargetRendered: ensureRecapTargetRendered,
  })

  // Single-line visible-text preview; single attachments show their file name,
  // everything blank falls back to a localized "your latest message" label.
  const recapPreview = useMemo(() => {
    if (!recapTargetInfo) return ''
    const resolved = resolveRecapPreview(recapTargetInfo.turn.message)
    if (resolved.kind === 'text') return resolved.text
    if (resolved.kind === 'attachments') {
      return resolved.names.length === 1 && resolved.names[0]
        ? resolved.names[0]
        : t('chat.recap.attachmentsOnly', { count: resolved.names.length })
    }
    return t('chat.recap.latestMessage')
  }, [recapTargetInfo, t])

  // Stop bottom-follow *synchronously* on click. The browser only dispatches
  // the scroll event for the reveal's scrollTo after the next rendering step,
  // so a streaming chunk's already-pending 200ms gate timer could still fire
  // with stickiness true and yank the user back down before that event lands.
  const handleRecapClick = useCallback(() => {
    clearLatestFeedback()
    isStickToBottomRef.current = false
    stickyBottomScrollGateRef.current?.cancel()
    recap.reveal()
  }, [recap, clearLatestFeedback])

  const showLatestFeedback = isFocusedPanel && latestFeedback?.sessionId === session?.id
  const handleJumpToLatest = useCallback(() => {
    const viewport = scrollViewportRef.current
    const latestTurn = turns[turns.length - 1]
    if (!session || !isFocusedPanelRef.current || !viewport || !latestTurn) return
    clearLatestFeedback()
    stickyBottomScrollGateRef.current?.cancel()
    isStickToBottomRef.current = true
    // Use the existing anchor, instantly: feedback is only emitted after the
    // viewport has actually arrived, including with reduced motion enabled.
    messagesEndRef.current?.scrollIntoView({ behavior: 'instant', block: 'end' })
    // The anchor precedes the message column's bottom padding. Include that
    // padding so arrival uses the same 20px rule as ordinary user scrolling.
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight
    updateLatestShortcut()
    if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight >= 20) return
    const turnKey = getTurnKey(latestTurn)
    turnRefs.current.get(turnKey)?.focus({ preventScroll: true })
    setLatestFeedback({ sessionId: session.id, turnKey })
    latestFeedbackTimerRef.current = setTimeout(() => {
      latestFeedbackTimerRef.current = null
      setLatestFeedback(null)
    }, 1500)
  }, [session, turns, clearLatestFeedback, updateLatestShortcut])

  const assistantTurnIndexByMessageId = useMemo(() => {
    const map = new Map<string, number>()
    allTurns.forEach((turn, index) => {
      if (turn.type !== 'assistant') return
      const messageId = turn.response?.messageId
      if (messageId) map.set(messageId, index)
    })
    return map
  }, [allTurns])

  // POO-467 (B4): the deep-link map covers EVERY turn type — a bell event may
  // target the transcript's error row (「没跑成」) as well as an assistant
  // response (「做完了」). First turn wins for duplicate ids.
  const focusTurnIndexByMessageId = useMemo(() => {
    const map = new Map<string, number>()
    allTurns.forEach((turn, index) => {
      if (turn.type === 'assistant') {
        const messageId = turn.response?.messageId
        if (messageId && !map.has(messageId)) map.set(messageId, index)
        return
      }
      const messageId = turn.message?.id
      if (messageId && !map.has(messageId)) map.set(messageId, index)
    })
    return map
  }, [allTurns])

  // The deep-link scroll: expand the reverse pagination until the target turn
  // is visible, then scroll it to center (same mechanics as
  // scrollToFollowUpTurn). The intent is consumed only when the landing has
  // SURVIVED the surrounding layout churn (POO-467 E2E BUG-1): on a first
  // open, the loading-spinner exit, async markdown growth and the default
  // jump-to-latest all scroll the viewport AFTER the focus call ran, which
  // used to strand the target out of view with the intent already consumed
  // and nothing left to retry. So the run keeps the intent alive for a hold
  // window — re-scrolling whenever the target is found out of view — and
  // consumes exactly once the position held stable. A target that never
  // materializes (message pruned, foreign session, or simply not rendered
  // yet) is bounded purely by a time TTL (5 s): while the transcript is still
  // filling in the run WAITS for the message instead of giving up on a
  // rebuild count, whose rhythm differs on a first open.
  const FOCUS_GIVE_UP_TTL_MS = 5000
  const FOCUS_LANDING_HOLD_MS = 1000
  // A smooth scrollIntoView is still animating for a few hundred ms — judge
  // the landing only after the animation had time to settle, or every tick
  // would re-scroll mid-flight.
  const FOCUS_LANDING_SETTLE_MS = 450
  const FOCUS_LANDING_TICK_MS = 200
  const focusTargetSinceRef = React.useRef<{ id: string; at: number } | null>(null)
  const focusGiveUpTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusLandingRef = React.useRef<{
    id: string
    startedAt: number
    firstLandedAt: number | null
    lastScrollAt: number
    timer: ReturnType<typeof setTimeout> | null
    cancelled: boolean
    block: ScrollLogicalPosition
  } | null>(null)
  // True while a deep-link target is pending (waiting to appear, landing, or
  // holding): the viewport belongs to the focus intent, and the default
  // bottom-follow (unfocused instant follow and sticky-bottom follow) must
  // not fight it until the intent is consumed or abandoned.
  const focusHoldRef = React.useRef(false)
  useEffect(() => {
    if (!focusMessageId || !session || messagesLoading) return
    const releaseHold = () => { focusHoldRef.current = false }
    const consume = () => {
      releaseHold()
      if (focusLandingRef.current?.timer) clearTimeout(focusLandingRef.current.timer)
      focusLandingRef.current = null
      onFocusMessageHandled?.()
    }
    const turnIndex = focusTurnIndexByMessageId.get(focusMessageId)
    if (turnIndex == null) {
      // Target not rendered yet (transcript still loading in, visible window
      // not expanded to it): keep WAITING — the give-up is time-bounded only.
      if (focusTargetSinceRef.current?.id !== focusMessageId) {
        focusTargetSinceRef.current = { id: focusMessageId, at: Date.now() }
        if (focusGiveUpTimerRef.current) clearTimeout(focusGiveUpTimerRef.current)
        const armedFor = focusMessageId
        focusHoldRef.current = true
        focusGiveUpTimerRef.current = setTimeout(() => {
          focusGiveUpTimerRef.current = null
          // Still the SAME unconsumed target after the TTL → abandon it (a
          // newer target re-armed its own timer and is left alone).
          if (focusTargetSinceRef.current?.id === armedFor) {
            focusTargetSinceRef.current = null
            if (focusLandingRef.current?.id === armedFor) {
              if (focusLandingRef.current.timer) clearTimeout(focusLandingRef.current.timer)
              focusLandingRef.current.cancelled = true
            }
            releaseHold()
            onFocusMessageHandled?.()
          }
        }, FOCUS_GIVE_UP_TTL_MS)
      } else if (Date.now() - focusTargetSinceRef.current.at > FOCUS_GIVE_UP_TTL_MS) {
        focusTargetSinceRef.current = null
        if (focusGiveUpTimerRef.current) {
          clearTimeout(focusGiveUpTimerRef.current)
          focusGiveUpTimerRef.current = null
        }
        releaseHold()
        onFocusMessageHandled?.()
        return
      }
      return
    }
    focusTargetSinceRef.current = null
    if (focusGiveUpTimerRef.current) {
      clearTimeout(focusGiveUpTimerRef.current)
      focusGiveUpTimerRef.current = null
    }
    // One landing run per target id — the effect re-runs on every transcript
    // recompute while the intent is armed, and the running loop must not be
    // restarted (its timers are the hold's memory).
    if (focusLandingRef.current?.id === focusMessageId) return
    if (focusLandingRef.current) {
      focusLandingRef.current.cancelled = true
      if (focusLandingRef.current.timer) clearTimeout(focusLandingRef.current.timer)
    }
    focusHoldRef.current = true
    // Notification reading is start-to-finish: the user taps the bell to read
    // what the AI answered THEM. The event's message id points at the reply
    // turn, but the landing spot is the turn BEFORE it — the user's own
    // message stays visible at the viewport top as the context, the reply
    // unrolls directly below from its first line, and reading flows straight
    // down (a tall reply just keeps scrolling). Landing at the bottom (the
    // first real-machine fix) showed only the reply's tail and made the user
    // hunt back up for their own question; landing on the reply alone showed
    // the answer without the question (12-23 user follow-up). Only step back
    // onto an actual user turn — an error/info event is itself the thing to
    // read, and its head is the landing spot as-is.
    let contextIndex = turnIndex
    if (allTurns[contextIndex - 1]?.type === 'user') contextIndex -= 1
    const targetTurn = allTurns[contextIndex]
    if (!targetTurn) return
    const targetKey = getTurnKey(targetTurn)
    const block: ScrollLogicalPosition = 'start'
    const run: NonNullable<typeof focusLandingRef.current> = {
      id: focusMessageId,
      startedAt: Date.now(),
      firstLandedAt: null,
      lastScrollAt: Date.now(),
      timer: null,
      cancelled: false,
      block,
    }
    focusLandingRef.current = run

    const tickLanding = () => {
      if (run.cancelled || focusLandingRef.current !== run) return
      const now = Date.now()
      if (now - run.startedAt > FOCUS_GIVE_UP_TTL_MS) {
        // TTL expired — abandon quietly; the default bottom behavior resumes.
        consume()
        return
      }
      const container = turnRefs.current.get(targetKey)
      if (!container || !container.isConnected) {
        run.timer = setTimeout(tickLanding, FOCUS_LANDING_TICK_MS)
        return
      }
      // In view = the turn's HEAD is at the viewport top (what block:'start'
      // produces): the user's message visible as context, reply unrolling
      // below. No measurable layout (height 0 — test DOM) counts as in view.
      const viewport = scrollViewportRef.current
      const vr = viewport?.getBoundingClientRect()
      const tr = container.getBoundingClientRect()
      const inView = !vr || vr.height === 0 || tr.height === 0
        || (tr.top >= vr.top - 16 && tr.top <= vr.bottom)
      if (!inView && now - run.lastScrollAt >= FOCUS_LANDING_SETTLE_MS) {
        container.scrollIntoView({ behavior: 'smooth', block: run.block })
        run.lastScrollAt = now
        if (run.firstLandedAt == null) run.firstLandedAt = now
      }
      if (run.firstLandedAt == null) {
        run.timer = setTimeout(tickLanding, FOCUS_LANDING_TICK_MS)
        return
      }
      if (now - run.lastScrollAt >= FOCUS_LANDING_HOLD_MS) {
        // The landing held: consume exactly once.
        consume()
        return
      }
      run.timer = setTimeout(tickLanding, FOCUS_LANDING_TICK_MS)
    }
    // First landing scroll NOW — the pre-existing immediate behavior — then
    // let the tick loop guard it against the layout churn.
    const ensureVisibleCount = allTurns.length - contextIndex
    if (ensureVisibleCount > visibleTurnCount) setVisibleTurnCount(ensureVisibleCount)
    const container = turnRefs.current.get(targetKey)
    if (container && container.isConnected) {
      container.scrollIntoView({ behavior: 'smooth', block: run.block })
      run.firstLandedAt = Date.now()
    }
    run.timer = setTimeout(tickLanding, FOCUS_LANDING_TICK_MS)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMessageId, session?.id, messagesLoading, focusTurnIndexByMessageId])

  // POO-467 (m2 review): the give-up timer must not outlive the transcript.
  useEffect(() => () => {
    if (focusGiveUpTimerRef.current) clearTimeout(focusGiveUpTimerRef.current)
    if (focusLandingRef.current?.timer) clearTimeout(focusLandingRef.current.timer)
  }, [])

  // POO-421 B2: the follow-up click targets (turn index map, turn list,
  // visible count) are rebuilt per streamed text delta (`allTurns` recomputes
  // from the growing messages array). Mirror them in a ref so both click
  // handlers keep ONE identity across the storm — same read-latest-through-ref
  // discipline as POO-416's stable adapters, and the handlers still always
  // act on the current turn layout at click time.
  const followUpTargetsRef = React.useRef({ assistantTurnIndexByMessageId, allTurns, visibleTurnCount })
  followUpTargetsRef.current = { assistantTurnIndexByMessageId, allTurns, visibleTurnCount }

  const scrollToFollowUpTurn = useCallback((item: {
    messageId: string
    annotationId: string
  }) => {
    const { assistantTurnIndexByMessageId, allTurns, visibleTurnCount } = followUpTargetsRef.current
    const targetTurnIndex = assistantTurnIndexByMessageId.get(item.messageId)
    if (targetTurnIndex == null) return

    const ensureVisibleCount = allTurns.length - targetTurnIndex

    const scrollToTurn = () => {
      const targetTurn = allTurns[targetTurnIndex]
      if (!targetTurn) return false

      const turnKey = getTurnKey(targetTurn)
      const turnContainer = turnRefs.current.get(turnKey)
      if (!turnContainer) return false

      turnContainer.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return true
    }

    if (ensureVisibleCount > visibleTurnCount) {
      setVisibleTurnCount(ensureVisibleCount)
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!scrollToTurn()) {
            setTimeout(() => {
              void scrollToTurn()
            }, 80)
          }
        })
      })
      return
    }

    if (!scrollToTurn()) {
      requestAnimationFrame(() => {
        void scrollToTurn()
      })
    }
  }, [])

  const handleFollowUpChipClick = useCallback((item: {
    messageId: string
    annotationId: string
  }, anchor?: { x: number; y: number }) => {
    const { assistantTurnIndexByMessageId, allTurns, visibleTurnCount } = followUpTargetsRef.current
    const targetTurnIndex = assistantTurnIndexByMessageId.get(item.messageId)
    if (targetTurnIndex != null) {
      const ensureVisibleCount = allTurns.length - targetTurnIndex
      if (ensureVisibleCount > visibleTurnCount) {
        setVisibleTurnCount(ensureVisibleCount)
      }
    }

    followUpOpenNonceRef.current += 1
    setOpenAnnotationRequest({
      messageId: item.messageId,
      annotationId: item.annotationId,
      mode: 'view',
      anchorX: anchor?.x,
      anchorY: anchor?.y,
      nonce: followUpOpenNonceRef.current,
    })
  }, [])

  const handleFollowUpIndexClick = useCallback((item: {
    messageId: string
    annotationId: string
  }) => {
    scrollToFollowUpTurn(item)
  }, [scrollToFollowUpTurn])

  // POO-421 B2 (rule 05): ONE stable `inputProps` object for the composer.
  // Every session event rebuilds the ChatDisplay render, so a fresh literal
  // here re-rendered the memoized ChatInputZone on EVERY streamed text delta
  // (9ms of commit work each) even though nothing in the composer changed.
  // The deps list is exhaustive (react-hooks rule verifies it); the
  // per-session values flow in as primitives or identity-shared references
  // (labels, enabledSourceSlugs, llmConnection survive a delta spread), and
  // the callbacks above are identity-stable across pure text streaming — so
  // processing start/end, attachment/draft/skill/plus-panel changes, goal
  // mode, enabled sources and working-directory edits all still recompute
  // this object and re-render the composer exactly as before.
  const inputProps = useMemo(() => ({
    placeholder,
    projectComposer: projectComposerMode,
    disabled: isInputDisabled,
    isProcessing: session?.isProcessing,
    onAnimatedHeightChange: handleAnimatedHeightChange,
    onSubmit: handleSubmit,
    submitGate,
    gateNotice,
    onStop: handleStop,
    textareaRef,
    currentModel,
    enabledModes,
    // POO-567: the plan overlay rides the composer too — the compact chip
    // face and the Q3-B placeholder.
    planMode,
    onPlanModeChange,
    structuredInput,
    onStructuredResponse: handleStructuredResponse,
    inputValue,
    onInputChange,
    attachmentsValue,
    onAttachmentsChange,
    elementReferencesValue,
    onElementReferencesChange,
    fileSelectionRefsValue,
    onFileSelectionRefsChange,
    projectAssetRefsValue: isProjectSession ? projectAssetRefsValue : undefined,
    onProjectAssetRefsChange: isProjectSession ? onProjectAssetRefsChange : undefined,
    projectAssetMention,
    // POO-618 定案 Q3: the @ 弹层空态脸的「查看全部资料」跳转。
    onOpenProjectFilesView,
    // POO-205 C7b (P1-5): committed-scope PROJECT sessions
    // (enterprise space sessions and, POO-269 UI-2b, personal
    // project sessions) get NO personal scope surfaces — empty
    // source/skill lists (no @ menu entries) and no pickers
    // (FreeFormInput hides them when the callbacks are absent).
    // Personal project-less sessions are untouched.
    sources: isCommittedScopeSession ? [] : sources,
    enabledSourceSlugs: session?.enabledSourceSlugs,
    onSourcesChange: isCommittedScopeSession ? undefined : onSourcesChange,
    skills: isCommittedScopeSession ? [] : skills,
    // POO-306 D4: the callable-skill directory rides the NEW props —
    // it never enters the `skills`/`sources` mention surfaces above.
    composerSkills: isProjectSession ? projectCallableSkillsList : undefined,
    // POO-306 D4 prop slot, POO-403 U4 semantics: the tail row now
    // GUIDES a skill creation in chat (guided-create bus), it does
    // not open the skills view.
    onCreateSkill: isProjectSession ? handleCreateSkillInChat : undefined,
    composerSkillsStatus: isProjectSession && projectCallableSkillsLoadFailed
      ? { loadFailed: true, retry: reloadProjectCallableSkills }
      : undefined,
    // POO-305 D3: the prompt directory rides the same new-props
    // discipline as composerSkills above.
    promptTemplates: isProjectSession ? projectPromptTemplates : undefined,
    // POO-305 D1/P2-1: the prompt directory's failure face mirrors
    // composerSkillsStatus above — 暂不可用 + 重试 in the 「+」
    // fourth layer when the LATEST load failed.
    composerPromptsStatus: isProjectSession && projectPromptsLoadFailed
      ? { loadFailed: true, retry: reloadProjectPrompts }
      : undefined,
    // POO-403 U4: 「新建常用提示词…」 joins the guided-create flow
    // (kind 'prompt') instead of the prompts view's create dialog.
    onCreatePrompt: isProjectSession && session?.projectId
      ? handleCreatePromptInChat
      : undefined,
    workspaceId,
    workingDirectory: isCommittedScopeSession ? undefined : workingDirectory,
    onWorkingDirectoryChange: isCommittedScopeSession ? undefined : onWorkingDirectoryChange,
    disableSend: disableSend || connectionUnavailable,
    connectionUnavailable,
    isEmptySession: session?.messages.length === 0,
    currentConnection: session?.llmConnection,
    contextStatus: {
      isCompacting: session?.currentStatus?.statusType === 'compacting',
      inputTokens: session?.tokenUsage?.inputTokens,
      contextWindow: session?.tokenUsage?.contextWindow,
    },
    followUpItems: followUpInputItems,
    onFollowUpClick: handleFollowUpChipClick,
    onFollowUpIndexClick: handleFollowUpIndexClick,
  }), [
    placeholder,
    projectComposerMode,
    isInputDisabled,
    session?.isProcessing,
    handleAnimatedHeightChange,
    handleSubmit,
    submitGate,
    gateNotice,
    handleStop,
    textareaRef,
    currentModel,
    enabledModes,
    planMode,
    onPlanModeChange,
    structuredInput,
    handleStructuredResponse,
    inputValue,
    onInputChange,
    attachmentsValue,
    onAttachmentsChange,
    elementReferencesValue,
    onElementReferencesChange,
    fileSelectionRefsValue,
    onFileSelectionRefsChange,
    isProjectSession,
    projectAssetRefsValue,
    onProjectAssetRefsChange,
    projectAssetMention,
    onOpenProjectFilesView,
    isCommittedScopeSession,
    sources,
    session?.enabledSourceSlugs,
    onSourcesChange,
    skills,
    projectCallableSkillsList,
    handleCreateSkillInChat,
    handleCreatePromptInChat,
    projectCallableSkillsLoadFailed,
    reloadProjectCallableSkills,
    projectPromptTemplates,
    projectPromptsLoadFailed,
    reloadProjectPrompts,
    session?.projectId,
    workspaceId,
    workingDirectory,
    onWorkingDirectoryChange,
    disableSend,
    connectionUnavailable,
    session?.messages.length,
    session?.llmConnection,
    session?.currentStatus?.statusType,
    session?.tokenUsage?.inputTokens,
    session?.tokenUsage?.contextWindow,
    followUpInputItems,
    handleFollowUpChipClick,
    handleFollowUpIndexClick,
  ])

  // POO-421 B2: stable kill-task adapter for the memoized ChatInputZone — the
  // inline arrow re-created it per render and defeated the memo.
  const handleKillTask = useCallback((taskId: string) => {
    killTask(taskId, backgroundTasks.find(t => t.id === taskId)?.type ?? 'shell')
  }, [killTask, backgroundTasks])

  // Compute if we should skip scroll-to-bottom (when search is active on session switch)
  // At render time, prevSessionIdForScrollRef still has the OLD session ID, so we can detect the switch
  const isSessionSwitchForScroll = prevSessionIdForScrollRef.current !== null && prevSessionIdForScrollRef.current !== session?.id
  const skipScrollToBottom = isSessionSwitchForScroll && isSearchActive
  const hasUnrenderedLoadedMessages = !messagesLoading
    && turns.length === 0
    && ((session?.messages?.length ?? 0) > 0 || (session?.messageCount ?? 0) > 0)

  return (
    <div ref={zoneRef} className="flex h-full flex-col min-w-0" data-focus-zone="chat">
      {session ? (
        <div className="flex flex-1 flex-col min-h-0 min-w-0 relative">
          {/* Content layer */}
          <div className="flex flex-1 flex-col min-h-0 min-w-0 relative z-10">
          {/* === MESSAGES AREA: Scrollable list of message bubbles === */}
          <div className="relative flex-1 min-h-0">
            {isFocusedPanel && awayFromBottomSessionId === session.id && turns.length > 0 && !messagesLoading && (
              <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-3">
                {/* POO-452 B2 (D2 双线): shadow-tinted 已是 1px 细线，去掉真 border
                    描边类（含 hover:border-border）避免叠双线 */}
                <button
                  type="button"
                  onClick={handleJumpToLatest}
                  className="pointer-events-auto flex h-8 max-w-full items-center gap-1.5 rounded-full bg-background px-3 text-[14px] text-muted-foreground shadow-tinted transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-info focus-visible:outline-offset-2"
                >
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('chat.jumpToLatest')}</span>
                </button>
              </div>
            )}
            <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {showLatestFeedback ? t('chat.latestReached') : ''}
            </div>
            {/* Latest-user-message Recap — a sibling OUTSIDE the fade mask so the mask never dims it */}
            {recap.visible && recapTarget && (
              <UserMessageRecap
                preview={recapPreview}
                ariaLabel={t('chat.recap.jumpToMessage')}
                onClick={handleRecapClick}
                compactMode={compactMode}
              />
            )}
            {/* Mask wrapper - fades content at top and bottom over transparent/image backgrounds */}
            <div
              className="h-full"
              style={{
                maskImage: 'linear-gradient(to bottom, transparent 0%, black 32px, black calc(100% - 32px), transparent 100%)',
                WebkitMaskImage: 'linear-gradient(to bottom, transparent 0%, black 32px, black calc(100% - 32px), transparent 100%)'
              }}
            >
              <ScrollArea className="h-full min-w-0" viewportRef={scrollViewportRef}>
              <div className={cn(
                CHAT_LAYOUT.maxWidth,
                "mx-auto min-w-0",
                compactMode ? "px-3 py-4 space-y-2" : [CHAT_LAYOUT.containerPadding, CHAT_LAYOUT.messageSpacing]
              )}>
                {/* Session-level AnimatePresence: Prevents layout jump when switching sessions */}
                <AnimatePresence mode={compactMode ? "sync" : "wait"} initial={false}>
                  <motion.div
                    key={compactMode ? 'compact-session' : session?.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={compactMode ? { duration: 0 } : { duration: 0.1, ease: 'easeOut' }}
                  >
                    {/* Loading/Content AnimatePresence: sync mode avoids stale loading exits masking ready content */}
                    <AnimatePresence mode="sync" initial={false}>
                    {messagesLoading ? (
                      /* Loading State: Show spinner while messages are being lazy loaded */
                      <motion.div
                        key="loading"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={compactMode ? { duration: 0 } : { duration: 0.1 }}
                        className="flex items-center justify-center h-64"
                      >
                        <Spinner className="text-foreground/30" />
                      </motion.div>
                    ) : messagesLoadError ? (
                      <motion.div
                        key="load-error"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={compactMode ? { duration: 0 } : { duration: 0.1 }}
                        className="flex items-center justify-center h-64 px-4"
                      >
                        {/* POO-452 B2 (D2 双线): shadow-tinted（destructive 色）已是 1px
                            细线，去掉真 border 描边类避免叠双线 */}
                        <div
                          className="max-w-sm rounded-lg px-4 py-3 text-center shadow-tinted"
                          style={{
                            backgroundColor: 'oklch(from var(--destructive) l c h / 0.03)',
                            '--shadow-color': 'var(--destructive-rgb)',
                          } as React.CSSProperties}
                        >
                          <AlertTriangle className="mx-auto mb-2 h-4 w-4 text-destructive/70" />
                          <div className="text-sm font-medium text-destructive">{t('chat.loadConversationFailed')}</div>
                          <p className="mt-1 break-words text-xs text-destructive/70">{messagesLoadError}</p>
                          {onRetryMessagesLoad && (
                            <button
                              type="button"
                              onClick={onRetryMessagesLoad}
                              disabled={messagesRetrying}
                              className="mt-3 rounded border border-destructive/20 px-2 py-0.5 text-xs text-destructive/70 transition-colors hover:border-destructive/40 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {messagesRetrying ? t('chat.retrying') : t('common.retry')}
                            </button>
                          )}
                        </div>
                      </motion.div>
                    ) : (
                    /* Turn-based Message Display - memoized to avoid re-grouping on every render */
                    /* AnimatePresence handles the fade-in animation when transitioning from loading */
                    <motion.div
                      key={compactMode ? 'loaded-compact' : `loaded-${session?.id}`}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={compactMode ? { duration: 0 } : { duration: 0.1, ease: 'easeOut' }}
                      data-recap-session={session.id}
                    >
                  {/* Scroll to bottom before paint - fires via useLayoutEffect */}
                  {/* Skip when search is active on session switch - scroll to first match instead */}
                  <ScrollOnMount
                    targetRef={messagesEndRef}
                    skip={skipScrollToBottom}
                    onScroll={() => {
                      skipSmoothScrollUntilRef.current = Date.now() + 500
                    }}
                  />
                  {/* Empty state for compact mode - inviting conversational prompt, centered in full popover */}
                  {compactMode && turns.length === 0 && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center select-none gap-1 pointer-events-none">
                      <span className="text-sm text-muted-foreground">{t("editPopover.whatToChange")}</span>
                      <span className="text-xs text-muted-foreground/50">{t("editPopover.justDescribe")}</span>
                    </div>
                  )}
                  {!compactMode && hasUnrenderedLoadedMessages && (
                    <div className="flex h-64 items-center justify-center px-4 text-center">
                      <div className="max-w-sm rounded-lg border border-border/50 bg-foreground/[0.03] px-4 py-3">
                        <CircleAlert className="mx-auto mb-2 h-4 w-4 text-foreground/50" />
                        <div className="text-sm font-medium text-foreground/70">{t('chat.noRenderableMessages')}</div>
                        <p className="mt-1 text-xs text-foreground/50">{t('chat.reloadUnsupportedHistory')}</p>
                      </div>
                    </div>
                  )}
                  {/* Load more indicator - shown when there are older messages */}
                  {hasMoreAbove && (
                    <div className="text-center text-muted-foreground/60 text-xs py-3 select-none">
                      ↑ {t('chat.scrollUpForEarlier', { count: startIndex })}
                    </div>
                  )}
                  {(() => {
                  const turnElements = turns.map((turn, index) => {
                    // Compute turn key and check if it's a search match
                    const turnKey = getTurnKey(turn)
                    const isCurrentMatch = isSearchActive && matchingTurnIds[currentMatchIndex] === turnKey
                    const isAnyMatch = isSearchActive && matchingTurnIds.includes(turnKey)
                    const isLatestHighlighted = showLatestFeedback && latestFeedback?.turnKey === turnKey

                    // User turns - render with MemoizedMessageBubble
                    // Extra padding creates visual separation from AI responses
                    if (turn.type === 'user') {
                      // POO-567 review P1-3: the RESTART-path declined
                      // continuation is a USER message carrying the trail
                      // statusType — render the same remnant divider as the
                      // info-role record (thin rule + muted line), never a
                      // chat bubble.
                      if (isPlanModeExecuteRemnantMessage(turn.message)) {
                        return (
                          <div
                            key={turnKey}
                            ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                            tabIndex={-1}
                            data-testid="plan-mode-request-remnant"
                            className="my-2 flex items-center gap-3 select-none"
                            aria-label={turn.message.content}
                          >
                            <div className="h-px flex-1 bg-border/60" />
                            <span className="shrink-0 text-[12px] text-muted-foreground">
                              {t('plan.request.executeRemnant')}
                            </span>
                            <div className="h-px flex-1 bg-border/60" />
                          </div>
                        )
                      }
                      return (
                        <div
                          key={turnKey}
                          ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                          // Programmatic focus target for the Recap reveal
                          // (not tabbable; keeps focus when the button unmounts).
                          tabIndex={-1}
                          data-latest-highlight={isLatestHighlighted || undefined}
                          className={cn(
                            compactMode ? "pt-2 pb-1" : CHAT_LAYOUT.userMessagePadding,
                            "rounded-lg transition-all duration-200",
                            isLatestHighlighted && "outline outline-2 outline-info outline-offset-2",
                            isCurrentMatch && "ring-2 ring-info ring-offset-2 ring-offset-background",
                            isAnyMatch && !isCurrentMatch && "ring-1 ring-info/30"
                          )}
                        >
                          <MemoizedMessageBubble
                            message={turn.message}
                            onOpenFile={onOpenFile}
                            onOpenUrl={onOpenUrl}
                            onOpenSourceUrl={onOpenSourceUrl}
                            onProjectFileClick={onProjectFileClick}
                            onFactEntryClick={onFactEntryClick}
                            onOpenProjectAsset={onOpenProjectAsset}
                            sessionId={session?.id}
                            workspaceId={session?.workspaceId}
                            compactMode={compactMode}
                          />
                        </div>
                      )
                    }

                    // System turns (error, status, info, warning) - render with MemoizedMessageBubble
                    if (turn.type === 'system') {
                      // POO-260 U-C12: the 「已记住：……」 notice line rides ITS
                      // OWN info message (statusType 'memory_notice') — it lands
                      // after the turn it belongs to (沉淀在回合后 15s+ 排水),
                      // renders as the quiet one-line face with the disclosure
                      // layer; persisted (reload-safe), never a chat bubble.
                      if (turn.message.statusType === 'memory_notice') {
                        return (
                          <div
                            key={turnKey}
                            ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                            tabIndex={-1}
                            data-latest-highlight={isLatestHighlighted || undefined}
                            className={cn(
                              "rounded-lg transition-all duration-200",
                              isLatestHighlighted && "outline outline-2 outline-info outline-offset-2",
                            )}
                          >
                            <MemoryNoticeLine
                              message={turn.message.content}
                              onOpenManage={onOpenMemoryManage}
                            />
                          </div>
                        )
                      }
                      // POO-567 (Q8-A 更轻量留痕 → review P1-3): the server
                      // records the 「直接执行」 choice as an info message
                      // carrying statusType plan_mode_declined — classified
                      // by the statusType (the realtime info event and the
                      // reload both match; the old id-prefix rule could not
                      // see live events). Rendered as the compaction-
                      // separator language instead of a bubble: thin rule +
                      // centered ~12px muted text, no fill, no border, no
                      // card.
                      if (isPlanModeExecuteRemnantMessage(turn.message)) {
                        return (
                          <div
                            key={turnKey}
                            ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                            tabIndex={-1}
                            data-testid="plan-mode-request-remnant"
                            className="my-2 flex items-center gap-3 select-none"
                            aria-label={turn.message.content}
                          >
                            <div className="h-px flex-1 bg-border/60" />
                            <span className="shrink-0 text-[12px] text-muted-foreground">
                              {t('plan.request.executeRemnant')}
                            </span>
                            <div className="h-px flex-1 bg-border/60" />
                          </div>
                        )
                      }
                      return (
                        <div
                          key={turnKey}
                          ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                          tabIndex={-1}
                          data-latest-highlight={isLatestHighlighted || undefined}
                          className={cn(
                            "rounded-lg transition-all duration-200",
                            isLatestHighlighted && "outline outline-2 outline-info outline-offset-2",
                            isCurrentMatch && "ring-2 ring-info ring-offset-2 ring-offset-background",
                            isAnyMatch && !isCurrentMatch && "ring-1 ring-info/30"
                          )}
                        >
                          <MemoizedMessageBubble
                            message={turn.message}
                            onOpenFile={onOpenFile}
                            onOpenUrl={onOpenUrl}
                            onOpenSourceUrl={onOpenSourceUrl}
                            onProjectFileClick={onProjectFileClick}
                            onFactEntryClick={onFactEntryClick}
                            sessionId={session?.id}
                            onRetry={(() => {
                              // R-AT: error bubbles keep their existing retry;
                              // the interrupted marker gains a resend affordance
                              // that is interactive ONLY at the transcript tail —
                              // a stale marker mid-history must never resend
                              // ancient context. POO-479 unit 4: the
                              // no_response / compaction_failed stop notes share
                              // the same affordance (plan 终态表 界面 column).
                              const isError = turn.message.role === 'error'
                              const isInterrupted = turn.message.role === 'info'
                                && (turn.message.statusType === 'response_interrupted'
                                  || turn.message.statusType === 'no_response'
                                  || turn.message.statusType === 'compaction_failed'
                                  || turn.message.statusType === 'compaction_loop_breaker')
                              if (!isError && !isInterrupted) return undefined
                              if (isInterrupted && turns.slice(index + 1).some(t => t.type === 'user')) return undefined
                              return () => {
                                const msgs = session?.messages
                                if (!msgs) return
                                const markerIdx = msgs.findIndex(m => m.id === turn.message.id)
                                const lastUserMsg = msgs.slice(0, markerIdx).findLast(m => m.role === 'user')
                                if (lastUserMsg) {
                                  onSendMessage(lastUserMsg.content)
                                }
                              }
                            })()}
                            planResumeDisabled={(() => {
                              // POO-481 U7: a plan_paused marker the transcript
                              // has already moved past (a user message follows)
                              // renders its「继续」button disabled — resuming a
                              // superseded list would resurrect stale state.
                              return turn.message.role === 'info'
                                && turn.message.statusType === 'plan_paused'
                                && turns.slice(index + 1).some(t => t.type === 'user')
                            })()}
                            onPlanResume={appShellContext.onPlanResume}
                          />
                        </div>
                      )
                    }

                    // Auth-request turns - render inline auth UI
                    // mt-2 matches ResponseCard spacing for visual consistency
                    if (turn.type === 'auth-request') {
                      // Interactive only if no user message follows
                      const isAuthInteractive = !turns.slice(index + 1).some(t => t.type === 'user')
                      return (
                        <div
                          key={turnKey}
                          ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                          tabIndex={-1}
                          data-latest-highlight={isLatestHighlighted || undefined}
                          className={cn(
                            "mt-2 rounded-lg transition-all duration-200",
                            isLatestHighlighted && "outline outline-2 outline-info outline-offset-2",
                            isCurrentMatch && "ring-2 ring-info ring-offset-2 ring-offset-background",
                            isAnyMatch && !isCurrentMatch && "ring-1 ring-info/30"
                          )}
                        >
                          <MemoizedAuthRequestCard
                            message={turn.message}
                            sessionId={session.id}
                            onRespondToCredential={onRespondToCredential}
                            isInteractive={isAuthInteractive}
                          />
                        </div>
                      )
                    }

                    // Check if this is the last response (for Accept Plan button visibility)
                    const isLastResponse = index === turns.length - 1 || !turns.slice(index + 1).some(t => t.type === 'user')

                    // Assistant turns - render with TurnCard (buffered streaming)
                    const assistantUiKey = getAssistantTurnUiKey(turn, index)
                    return (
                      <div
                        key={turnKey}
                        ref={el => { if (el) turnRefs.current.set(turnKey, el); else turnRefs.current.delete(turnKey) }}
                        tabIndex={-1}
                        data-latest-highlight={isLatestHighlighted || undefined}
                        className={cn(
                          "pt-2",
                          "rounded-lg transition-all duration-200",
                          isLatestHighlighted && "outline outline-2 outline-info outline-offset-2",
                          isCurrentMatch && "ring-2 ring-info ring-offset-2 ring-offset-background",
                          isAnyMatch && !isCurrentMatch && "ring-1 ring-info/30"
                        )}
                      >
                      <TurnCard
                        sessionId={session.id}
                        sessionFolderPath={session.sessionFolderPath}
                        hasActiveFollowUpAnnotations={pendingFollowUpAnnotations.length > 0}
                        turnId={turn.turnId}
                        activities={turn.activities}
                        response={turn.response}
                        intent={turn.intent}
                        isStreaming={turn.isStreaming}
                        isComplete={turn.isComplete}
                        isExpanded={expandedTurns.has(assistantUiKey)}
                        onExpandedChange={(expanded) => toggleTurn(assistantUiKey, expanded)}
                        expandedActivityGroups={expandedActivityGroups}
                        onExpandedActivityGroupsChange={setExpandedActivityGroups}
                        todos={turn.todos}
                        usedSkills={turn.usedSkills}
                        onOpenSkill={handleOpenUsedSkill}
                        onDistillConfirm={onDistillConfirm}
                        // POO-358 (rule 16): a viewer that can no longer
                        // write project facts sees the historical distill
                        // card with its write affordances disabled + reason.
                        // M2: the verdict is the refreshed capability
                        // answer's (see the prop contract above) — never the
                        // share-entry flag's loading-time false.
                        distillWriteDisabled={distillWriteDisabled}
                        onLoadRelated={onLoadRelated}
                        onLoadRelatedEntry={onLoadRelatedEntry}
                        // POO-304 (U3/D12): the row's item is a ProjectRefItem —
                        // adapted onto the loose chip callback shape.
                        onOpenProjectAsset={handleOpenProjectAssetForTurn}
                        onOpenProjectEntry={handleOpenProjectEntryForTurn}
                        // POO-260 U-C6/U-C12 先位: the memory reference row
                        // （注入 ∪ 工具命中；批 3 接数据链与点击回链）。
                        memoryReferences={memoryReferencesByTurnId?.[turn.turnId] ?? stampedMemoryReferencesByTurnId[turn.turnId]}
                        onOpenMemoryEntry={onOpenMemoryEntry}
                        // POO-332 T5: the transfer rows' live progress + retry/
                        // cancel/jump actions.
                        chatTransferProgressByToolUseId={chatTransferProgressByToolUseId}
                        chatTransferActions={chatTransferActions}
                        onOpenFile={onOpenFile}
                        onOpenUrl={onOpenUrl}
                        onOpenSourceUrl={onOpenSourceUrl}
                        onProjectFileClick={onProjectFileClick}
                        onFactEntryClick={onFactEntryClick}
                        isLastResponse={isLastResponse}
                        compactMode={compactMode}
                        sendMessageKey={sendMessageKey}
                        openAnnotationRequest={openAnnotationRequest}
                        // POO-416 review fix 2: stable ref-reading handler —
                        // a completed card's frozen identity stays current.
                        onBranch={session?.supportsBranching ? handleBranchTurn : undefined}
                        onAddAnnotation={async (messageId, annotation) => {
                          if (!session) return
                          try {
                            await window.electronAPI.sessionCommand(session.id, {
                              type: 'addAnnotation',
                              messageId,
                              annotation,
                            })
                          } catch (error) {
                            toast.error(t('toast.couldNotSaveHighlight'), {
                              description: error instanceof Error ? error.message : t('chat.unknownError'),
                            })
                            throw error
                          }
                        }}
                        onRemoveAnnotation={async (messageId, annotationId) => {
                          if (!session) return
                          try {
                            await window.electronAPI.sessionCommand(session.id, {
                              type: 'removeAnnotation',
                              messageId,
                              annotationId,
                            })
                          } catch (error) {
                            toast.error(t('toast.couldNotRemoveHighlight'), {
                              description: error instanceof Error ? error.message : t('chat.unknownError'),
                            })
                          }
                        }}
                        onUpdateAnnotation={async (messageId, annotationId, patch) => {
                          if (!session) return
                          try {
                            await window.electronAPI.sessionCommand(session.id, {
                              type: 'updateAnnotation',
                              messageId,
                              annotationId,
                              patch,
                            })
                          } catch (error) {
                            toast.error(t('toast.couldNotUpdateHighlight'), {
                              description: error instanceof Error ? error.message : t('chat.unknownError'),
                            })
                            throw error
                          }
                        }}
                        onSaveAndSendFollowUp={handleSaveAndSendFollowUp}
                        onAcceptPlan={() => {
                          const planMessage = session?.messages.findLast(m => m.role === 'plan')
                          const planPath = planMessage?.planPath

                          window.dispatchEvent(new CustomEvent('craft:approve-plan', {
                            detail: {
                              sessionId: session?.id,
                              planPath,
                              includeDraftInput: true,
                              source: 'plan-card',
                            },
                          }))
                        }}
                        onAcceptPlanWithCompact={() => {
                          const planMessage = session?.messages.findLast(m => m.role === 'plan')
                          const planPath = planMessage?.planPath

                          window.dispatchEvent(new CustomEvent('craft:approve-plan-with-compact', {
                            detail: {
                              sessionId: session?.id,
                              planPath,
                              includeDraftInput: true,
                              source: 'plan-card',
                            },
                          }))
                        }}
                        onRevisePlan={handleRevisePlan}
                        onDiscardPlan={handleDiscardPlan}
                        // POO-567 (Q6-A): approval returns to the pre-plan
                        // base mode; the accept exit never touches the base
                        // mode, so the session's CURRENT mode IS the original.
                        planApprovedBaseMode={permissionMode}
                        onPopOut={(text) => {
                          // Open raw markdown source in code viewer
                          setOverlayState({
                            type: 'markdown',
                            content: text,
                            forceCodeView: true,
                          })
                        }}
                        onOpenDetails={() => {
                          // Open turn details in markdown overlay
                          const markdown = formatTurnAsMarkdown(turn)
                          setOverlayState({
                            type: 'markdown',
                            content: markdown,
                          })
                        }}
                        onOpenActivityDetails={(activity) => {
                          // Write tool for .md/.txt → Document overlay (rendered markdown)
                          // rather than multi-diff, since these are better viewed as formatted documents
                          const isDocumentWrite = activity.toolName === 'Write' && (() => {
                            const actInput = activity.toolInput as Record<string, unknown> | undefined
                            const fp = (actInput?.file_path as string) || ''
                            const ext = fp.split('.').pop()?.toLowerCase()
                            return ext === 'md' || ext === 'txt'
                          })()

                          // Edit/Write tool → Multi-file diff overlay (ungrouped, focused on this change)
                          // Exception: Write to .md/.txt files goes to document overlay instead
                          if ((activity.toolName === 'Edit' || activity.toolName === 'Write') && !isDocumentWrite) {
                            const changes = collectFileChangesFromActivities(turn.activities)
                            if (changes.length > 0) {
                              setOverlayState({
                                type: 'multi-diff',
                                changes,
                                consolidated: false, // Ungrouped mode - show individual changes
                                focusedChangeId: getFirstFileChangeIdForActivity(activity.id, changes),
                              })
                            }
                          } else {
                            // All other tools → open generic activity cards overlay (Input/Output)
                            setOverlayState({ type: 'activity', activity })
                          }
                        }}
                        hasEditOrWriteActivities={turn.activities.some(a =>
                          a.toolName === 'Edit' || a.toolName === 'Write'
                        )}
                        onOpenMultiFileDiff={() => {
                          const changes = collectFileChangesFromActivities(turn.activities)
                          if (changes.length > 0) {
                            setOverlayState({
                              type: 'multi-diff',
                              changes,
                              consolidated: true, // Consolidated mode - group by file
                            })
                          }
                        }}
                      />
                      </div>
                    )
                  })
                    // POO-253 / CMD-06 (review P1): anchored cards must be
                    // SIBLINGS of the turn elements in ONE array under ONE
                    // parent, keyed by their own draft id. Two render slots
                    // (a mid-stream group vs a tail slot) would swap the
                    // card's parent the moment a new turn arrives, unmounting
                    // it — the saved badge, editing state, everything would
                    // reset. Same parent ⇒ React MOVES the keyed node instead
                    // of remounting it, and dismissing a card never rebuilds
                    // its neighbouring turn.
                    const items: React.ReactNode[] = []
                    turns.forEach((_turn, index) => {
                      const bucket = draftCardsBucketAt(index)
                      if (bucket) {
                        for (const card of bucket) {
                          // Keyed wrapper (re-review P3): the card's identity
                          // rides the wrapper's key, not the caller's node;
                          // pt-2 restores the spacing the old group container
                          // provided. A keyed wrapper MOVES with the card —
                          // still no remount on migration.
                          items.push(
                            <div key={card.id} className="pt-2">{card.node}</div>,
                          )
                        }
                      }
                      items.push(turnElements[index]!)
                    })
                    const trailingBucket = draftCardsBucketAt(turns.length)
                    if (trailingBucket) {
                      for (const card of trailingBucket) {
                        items.push(
                          <div key={card.id} className="pt-2">{card.node}</div>,
                        )
                      }
                    }
                    return items
                  })()}
                    </motion.div>
                    )}
                    </AnimatePresence>
                  </motion.div>
                </AnimatePresence>
                {/* Processing Indicator - always visible while processing */}
                {session.isProcessing && (() => {
                  // Find the last user message timestamp for accurate elapsed time
                  const lastUserMsg = [...session.messages].reverse().find(m => m.role === 'user')
                  return (
                    <ProcessingIndicator
                      startTime={lastUserMsg?.timestamp}
                      statusMessage={session.currentStatus?.message}
                      statusType={session.currentStatus?.statusType}
                      thinkingSince={session.thinkingSince}
                    />
                  )
                })()}
                {/* Scroll Anchor: For auto-scroll to bottom */}
                <div ref={messagesEndRef} />
              </div>
              </ScrollArea>
            </div>
          </div>

          {/* === INPUT CONTAINER: FreeForm or Structured Input === */}
          <ChatInputZone
            compactMode={compactMode}
            permissionMode={permissionMode}
            onPermissionModeChange={onPermissionModeChange}
            planMode={planMode}
            onPlanModeChange={onPlanModeChange}
            pendingPlanModeRequest={pendingPlanModeRequest}
            onResolvePlanModeRequest={handleResolvePlanModeRequest}
            tasks={backgroundTasks}
            sessionId={session.id}
            sessionFolderPath={sessionFolderPath}
            onKillTask={handleKillTask}
            onInsertMessage={onInputChange}
            sessionLabels={session.labels}
            labels={labels}
            onLabelsChange={onLabelsChange}
            sessionStatuses={sessionStatuses}
            currentSessionStatus={session.sessionStatus || 'todo'}
            onSessionStatusChange={onSessionStatusChange}
            statusBanner={inputStatusBanner}
            inputProps={inputProps}
          />
          </div>
        </div>
      ) : null}

      {/* ================================================================== */}
      {/* Preview Overlays - Rendered outside the main chat flow            */}
      {/* ================================================================== */}

      {/* Activity details overlay */}
      {overlayState?.type === 'activity' && useStackedActivityOverlay && (
        <ActivityCardsOverlay
          isOpen={true}
          onClose={handleCloseOverlay}
          cards={overlayCards}
          title={overlayState.activity.displayName || overlayState.activity.toolName || t('overlay.activity')}
          theme={isDark ? 'dark' : 'light'}
          onOpenUrl={onOpenUrl}
          onOpenFile={onOpenFile}
          // POO-304 修复批 P2-5: tool-output `polo-file://` links open like
          // the bubble ones instead of being dead in the overlay.
          onProjectFileClick={onProjectFileClick}
          onFactEntryClick={onFactEntryClick}
        />
      )}

      {/* Legacy output-only activity overlay for non-bash/non-mcp tools */}
      {overlayState?.type === 'activity' && !useStackedActivityOverlay && activityOutputOverlayData && (
        activityOutputOverlayData.type === 'code' ? (
          <CodePreviewOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={activityOutputOverlayData.content}
            filePath={activityOutputOverlayData.filePath}
            mode={activityOutputOverlayData.mode}
            startLine={activityOutputOverlayData.startLine}
            totalLines={activityOutputOverlayData.totalLines}
            numLines={activityOutputOverlayData.numLines}
            command={activityOutputOverlayData.command}
            error={activityOutputOverlayData.error}
            theme={isDark ? 'dark' : 'light'}
          />
        ) : activityOutputOverlayData.type === 'terminal' ? (
          <TerminalPreviewOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            command={activityOutputOverlayData.command}
            output={activityOutputOverlayData.output}
            exitCode={activityOutputOverlayData.exitCode}
            toolType={activityOutputOverlayData.toolType}
            description={activityOutputOverlayData.description}
            error={activityOutputOverlayData.error}
            theme={isDark ? 'dark' : 'light'}
          />
        ) : activityOutputOverlayData.type === 'json' ? (
          <JSONPreviewOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            data={activityOutputOverlayData.data}
            title={activityOutputOverlayData.title}
            error={activityOutputOverlayData.error}
            theme={isDark ? 'dark' : 'light'}
          />
        ) : activityOutputOverlayData.type === 'document' ? (
          <DocumentFormattedMarkdownOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={activityOutputOverlayData.content}
            onOpenUrl={onOpenUrl}
            onOpenFile={onOpenFile}
            onProjectFileClick={onProjectFileClick}
            onFactEntryClick={onFactEntryClick}
            filePath={activityOutputOverlayData.filePath}
            typeBadge={{
              icon: Info,
              label: activityOutputOverlayData.toolName,
              variant: 'blue',
            }}
            error={activityOutputOverlayData.error}
          />
        ) : detectLanguage(activityOutputOverlayData.content) === 'markdown' ? (
          <DocumentFormattedMarkdownOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={activityOutputOverlayData.content}
            onOpenUrl={onOpenUrl}
            onOpenFile={onOpenFile}
            onProjectFileClick={onProjectFileClick}
            onFactEntryClick={onFactEntryClick}
            typeBadge={{
              icon: Info,
              label: overlayState.activity.displayName || overlayState.activity.toolName || t('overlay.activity'),
              variant: 'blue',
            }}
            error={activityOutputOverlayData.error}
          />
        ) : (
          <GenericOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={activityOutputOverlayData.content}
            title={activityOutputOverlayData.title}
            error={activityOutputOverlayData.error}
            theme={isDark ? 'dark' : 'light'}
          />
        )
      )}

      {/* Multi-diff preview overlay (Edit/Write tools) */}
      {overlayState?.type === 'multi-diff' && (
        <MultiDiffPreviewOverlay
          isOpen={true}
          onClose={handleCloseOverlay}
          changes={overlayState.changes}
          consolidated={overlayState.consolidated}
          focusedChangeId={overlayState.focusedChangeId}
          theme={isDark ? 'dark' : 'light'}
          diffViewerSettings={diffViewerSettings}
          onDiffViewerSettingsChange={handleDiffViewerSettingsChange}
        />
      )}

      {/* Markdown preview overlay (pop-out, turn details) */}
      {/* forceCodeView: show raw markdown source in code viewer (used by "View as Markdown" button) */}
      {/* otherwise: render formatted markdown (used by turn details, etc.) */}
      {overlayState?.type === 'markdown' && (
        overlayState.forceCodeView ? (
          <CodePreviewOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={overlayState.content}
            filePath="response.md"
            language="markdown"
            mode="read"
            theme={isDark ? 'dark' : 'light'}
          />
        ) : (
          <DocumentFormattedMarkdownOverlay
            isOpen={true}
            onClose={handleCloseOverlay}
            content={overlayState.content}
            // Turn-details shows the assistant's full answer — its links are
            // citation sources and route through the dedicated channel.
            onOpenUrl={onOpenSourceUrl ?? onOpenUrl}
            onOpenFile={onOpenFile}
            onProjectFileClick={onProjectFileClick}
            onFactEntryClick={onFactEntryClick}
          />
        )
      )}
    </div>
  )
})

/**
 * MessageBubble - Renders a single message based on its role
 *
 * Message Roles & Styles:
 * - user:      Right-aligned, blue (bg-foreground), white text
 * - assistant: Left-aligned, gray (bg-muted), markdown rendered with clickable links
 * - error:     Left-aligned, red border/bg, warning icon + error message
 * - status:    Centered pill badge with pulsing dot (e.g., t("chat.processing.thinking"))
 *
 * Note: Tool messages are rendered by TurnCard, not MessageBubble
 */
interface MessageBubbleProps {
  message: Message
  onOpenFile: (path: string, opts?: { relativeToSession?: boolean; rawPath?: string }) => void
  onOpenUrl: (url: string) => void
  /** POO-172: citation-source channel for the assistant branch only. */
  onOpenSourceUrl?: (url: string) => void
  /** POO-304 (D1): reference-link routing (project files / fact entries). */
  onProjectFileClick?: (assetId: string, version: string | null, title?: string) => void
  onFactEntryClick?: (entryId: string, version: string | null, title?: string) => void
  /**
   * POO-304 (D12, U3): the @ project-asset chips under a sent message open
   * the file's PREVIEW in the sidebar (the reference carries the referenced
   * version + name). The item is the LOOSE shape — a supertype of the refs
   * row's ProjectRefItem — so the same ChatPage callback serves the chips
   * and the row. Absent → the chips stay inert spans (draft mode and
   * non-project surfaces unchanged).
   */
  onOpenProjectAsset?: (assetId: string, item?: { version?: number | null; name?: string }) => void
  sessionId?: string
  /** POO-108: KB chip previews resolve documents against the session workspace */
  workspaceId?: string
  /**
   * Markdown render mode for assistant messages
   * @default 'minimal'
   */
  renderMode?: RenderMode
  /**
   * Callback to pop out message into a separate window
   */
  onPopOut?: (message: Message) => void
  /** Compact mode - reduces padding for popover embedding */
  compactMode?: boolean
  /** Callback to resend the user message that preceded an error */
  onRetry?: () => void
  /** POO-481 U7: the plan_paused marker's「继续」affordance fires this shell
   *  command (the same fire-and-forget call PlanStrip's resume makes); the
   *  host passes its stable context callback down — the bubble carries no
   *  shell-context import of its own. */
  onPlanResume?: (sessionId: string) => void
  /** POO-481 U7: a plan_paused marker a user message has already answered
   *  keeps its「继续」affordance visible but inert (time-order judged by the
   *  transcript, same rule as the resend affordance). */
  planResumeDisabled?: boolean
  // POO-367 PFU-16: the S-01 hover share props were removed with the entry.
}

/**
 * ErrorMessage - Separate component for error messages to allow useState hook
 */
function ErrorMessage({ message: sourceMessage, onOpenUrl, sessionId, onRetry }: { message: Message; onOpenUrl?: (url: string) => void; sessionId?: string; onRetry?: () => void }) {
  const { t } = useTranslation()
  const message = localizeChatBillingMessage(sourceMessage)
  const hasDetails = (message.errorDetails && message.errorDetails.length > 0) || message.errorOriginal
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const actions = message.errorActions?.filter(a => {
    if (a.action === 'open_url') return !!a.url && !!onOpenUrl
    return true
  })

  return (
    <div className="flex justify-start mt-4">
      {/* Subtle bg (3% opacity) + tinted shadow for softer error appearance */}
      <div
        className="max-w-[80%] shadow-tinted rounded-lg pl-5 pr-4 pt-2 pb-2.5 break-words"
        style={{
          backgroundColor: 'oklch(from var(--destructive) l c h / 0.03)',
          '--shadow-color': 'var(--destructive-rgb)',
        } as React.CSSProperties}
      >
        <div className="text-xs text-destructive/50 mb-0.5 font-semibold">
          {message.errorTitle || t('common.error')}
        </div>
        <p className="text-sm text-destructive">{message.content}</p>

        {/* Action buttons */}
        {actions && actions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {actions.map((action) => (
              <button
                key={action.key}
                onClick={() => {
                  handleErrorMessageAction(action, {
                    sessionId,
                    onOpenUrl,
                    onRetry,
                  })
                }}
                className="text-xs px-2 py-0.5 rounded border border-destructive/20 text-destructive/70 hover:text-destructive hover:border-destructive/40 transition-colors"
              >
                {action.label}{action.action === 'open_url' ? ' ↗' : ''}
              </button>
            ))}
          </div>
        )}

        {/* Collapsible Details Toggle */}
        {hasDetails && (
          <div className="mt-2">
            <button
              onClick={() => setDetailsOpen(!detailsOpen)}
              className="flex items-center gap-1 text-xs text-destructive/70 hover:text-destructive transition-colors"
            >
              {detailsOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <span>{detailsOpen ? t('chat.hideTechnicalDetails') : t('chat.showTechnicalDetails')}</span>
            </button>

            <AnimatedCollapsibleContent isOpen={detailsOpen} className="overflow-hidden">
              <div className="mt-2 pt-2 border-t border-destructive/20 text-xs text-destructive/60 font-mono space-y-0.5">
                {message.errorDetails?.map((detail, i) => (
                  <div key={i}>{detail}</div>
                ))}
                {message.errorOriginal && !message.errorDetails?.some(d => d.includes('Raw error:')) && (
                  <div className="mt-1">Raw: {message.errorOriginal.slice(0, 200)}{message.errorOriginal.length > 200 ? '...' : ''}</div>
                )}
              </div>
            </AnimatedCollapsibleContent>
          </div>
        )}
      </div>
    </div>
  )
}

// ============================================================================
// POO-481 U7 — the plan_completed fold (plan §9)
// ============================================================================

/** One trace row's shape (mirrors core's PlanMessageSummary.trace entries). */
type PlanTraceEntry = NonNullable<Message['planSummary']>['trace'][number]

/** The trace copy keys, keyed by kind — pinned by the plan-copy audit. */
const PLAN_TRACE_AFTER_KEYS = {
  continue: 'chat.plan.trace.continue.after',
  compact: 'chat.plan.trace.compact.after',
  nudge: 'chat.plan.trace.nudge.after',
} as const
const PLAN_TRACE_DURING_KEYS = {
  continue: 'chat.plan.trace.continue.during',
  compact: 'chat.plan.trace.compact.during',
  nudge: 'chat.plan.trace.nudge.during',
} as const

/**
 * POO-481 U7 (plan §9 trace copy): one trace row resolves to its locale key
 * and interpolation. done ≥ 1 reads 「第 n 步完成后」, done = 0 reads
 * 「第 n 步进行中」 (the work was still on step 1); a compaction that ran
 * BEFORE the current step reads 「第 n 步开始前」 with n = done + 1, and a
 * mid-step compaction follows the shared rule. verify_failed counts the
 * steps that failed THAT verification — the row's own failedCount (written
 * at reopen time), because the redo round may grow the list and break the
 * old total − done estimate. Rows written before the field existed fall
 * back to that estimate — for them it is only an ESTIMATE: exact while the
 * list length is unchanged since the failure; a redo round that added
 * steps skews those old rows just the same.
 */
export function planTraceLine(row: PlanTraceEntry, total: number): { key: string; values: Record<string, number> } {
  if (row.kind === 'verify_failed') {
    return { key: 'chat.plan.trace.verifyFailed', values: { count: Math.max(row.failedCount ?? total - row.done, 0) } }
  }
  if (row.kind === 'compact' && row.phase === 'pre') {
    return { key: 'chat.plan.trace.compact.before', values: { n: row.done + 1 } }
  }
  if (row.done >= 1) {
    return { key: PLAN_TRACE_AFTER_KEYS[row.kind], values: { n: row.done } }
  }
  return { key: PLAN_TRACE_DURING_KEYS[row.kind], values: { n: 1 } }
}

/**
 * POO-481 U7 (plan §9): the plan_completed row — one muted line that folds
 * out to the finished list (completed steps strike through) and the trace
 * rows. A separate component so the fold state lives here, like ErrorMessage.
 */
function PlanCompletedRow({ message }: { message: Message }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const summary = message.planSummary
  return (
    <div className="px-3 py-1 text-[13px] select-none text-muted-foreground">
      <button
        type="button"
        data-testid="chat-plan-done"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="flex w-full items-center gap-2 rounded-md text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </span>
        <span className="truncate">{message.content}</span>
      </button>
      <AnimatedCollapsibleContent isOpen={open} className="overflow-hidden">
        {summary && (
          <div data-testid="chat-plan-done-details" className="space-y-0.5 pl-5 pt-1">
            {summary.items.map((item, index) => (
              <div
                key={`item-${index}`}
                className={cn(
                  "min-w-0 truncate",
                  // Completed steps read as done — the strikethrough is the
                  // same treatment the todo list gives completed rows.
                  item.status === 'completed' && "line-through opacity-60",
                )}
              >
                {item.content}
              </div>
            ))}
            {summary.trace.map((row, index) => {
              const line = planTraceLine(row, summary.total)
              return (
                <div
                  key={`trace-${index}`}
                  className="opacity-70"
                >
                  {t(line.key, line.values)}
                </div>
              )
            })}
          </div>
        )}
      </AnimatedCollapsibleContent>
    </div>
  )
}

function MessageBubble({
  message,
  onOpenFile,
  onOpenUrl,
  onOpenSourceUrl,
  onProjectFileClick,
  onFactEntryClick,
  onOpenProjectAsset,
  sessionId,
  workspaceId,
  renderMode = 'minimal',
  onPopOut,
  compactMode,
  onRetry,
  onPlanResume,
  planResumeDisabled,
}: MessageBubbleProps) {
  const { t } = useTranslation()

  // === USER MESSAGE: Right-aligned bubble with attachments above ===
  if (message.role === 'user') {
    return (
      <div className="group/msg relative">
        {/* POO-367 PFU-16: the old S-01 hover「沉淀到项目文件」button is gone —
            saving to project files now rides the conversation entries the host
            wires through SaveToProjectProvider (turn footer / preview card
            header / link context menu). */}
        <UserMessageBubble
          content={message.content}
          attachments={message.attachments}
          badges={message.badges}
          skillMentions={message.skillMentions}
          isPending={message.isPending}
          isQueued={message.isQueued}
          onUrlClick={onOpenUrl}
          onFileClick={onOpenFile}
          onProjectFileClick={onProjectFileClick}
          onFactEntryClick={onFactEntryClick}
          compactMode={compactMode}
        />
        {/* POO-196: the persisted @ project-asset snapshot with its per-reference
            outcome; references that did not resolve say so instead of vanishing.
            POO-304 (D12, U3): a resolved chip opens the file's sidebar preview
            (Q9-A: same look, hover + pointer feedback only). */}
        {readMessageProjectAssetRefs(message).length > 0 && (
          <div className="flex justify-end">
            <ProjectAssetChip
              references={readMessageProjectAssetRefs(message)}
              mode="message"
              onOpen={onOpenProjectAsset
                ? (reference) => onOpenProjectAsset(reference.assetId, { version: reference.version ?? null, name: reference.name })
                : undefined}
            />
          </div>
        )}
        {/* POO-135: point-in-time web element snapshots attached at send time. */}
        {message.elementReferences && message.elementReferences.length > 0 && (
          <div className="flex justify-end">
            <ElementReferenceChips mode="message" references={message.elementReferences} />
          </div>
        )}
        {/* POO-450 (U8): point-in-time file-selection snapshots attached at
            send time (指着说的引用卡 — message state, read-only). Read
            structurally: the Message contract field lands with the shared
            layer and older sessions simply carry none. */}
        {readMessageFileSelectionRefs(message).length > 0 && (
          <div className="flex justify-end">
            <FileSelectionReferenceChips mode="message" references={readMessageFileSelectionRefs(message)} />
          </div>
        )}
      </div>
    )
  }

  // === ASSISTANT MESSAGE: Left-aligned gray bubble with markdown rendering ===
  if (message.role === 'assistant') {
    return (
      <div className="flex justify-start group">
        <div className="relative max-w-[90%] bg-background shadow-minimal rounded-lg pl-6 pr-4 py-3 break-words min-w-0 select-text">
          {/* Pop-out button - visible on hover */}
          {onPopOut && !message.isStreaming && (
            <button
              onClick={() => onPopOut(message)}
              data-touch-reveal="true"
              className="absolute top-2 right-2 p-1.5 rounded-md opacity-0 group-hover:opacity-100 transition-opacity hover:bg-foreground/5"
              title={t("sidebarMenu.openInNewWindow")}
            >
              <ExternalLink className="w-4 h-4 text-muted-foreground hover:text-foreground" />
            </button>
          )}
          {/* Use StreamingMarkdown for block-level memoization during streaming */}
          {message.isStreaming ? (
            <StreamingMarkdown
              content={message.content}
              isStreaming={true}
              mode={renderMode}
              onUrlClick={onOpenSourceUrl ?? onOpenUrl}
              onFileClick={onOpenFile}
              onProjectFileClick={onProjectFileClick}
              onFactEntryClick={onFactEntryClick}
            />
          ) : (
            <CollapsibleMarkdownProvider>
              <Markdown
                mode={renderMode}
                onUrlClick={onOpenSourceUrl ?? onOpenUrl}
                onFileClick={onOpenFile}
                onProjectFileClick={onProjectFileClick}
                onFactEntryClick={onFactEntryClick}
                id={message.id}
                className="text-sm"
                collapsible
              >
                {message.content}
              </Markdown>
            </CollapsibleMarkdownProvider>
          )}
        </div>
      </div>
    )
  }

  // === ERROR MESSAGE: Red bordered bubble with warning icon and collapsible details ===
  if (message.role === 'error') {
    return <ErrorMessage message={message} onOpenUrl={onOpenUrl} sessionId={sessionId} onRetry={onRetry} />
  }

  // === STATUS MESSAGE: Matches ProcessingIndicator layout for visual consistency ===
  if (message.role === 'status') {
    return (
      <div className="flex items-center gap-2 px-3 py-1 -mb-1 text-[14px] text-muted-foreground">
        {/* Spinner in same location as TurnCard chevron */}
        <div className="w-3 h-3 flex items-center justify-center shrink-0">
          <Spinner className="text-[14px]" />
        </div>
        <span>{message.content}</span>
      </div>
    )
  }

  // === INFO MESSAGE: Icon and color based on level ===
  if (message.role === 'info') {
    // Compaction complete message - render as horizontal rule with centered label
    // This persists after reload to show where context was compacted
    if (message.statusType === 'compaction_complete') {
      return (
        <div className="flex items-center gap-3 my-12 px-3">
          <div className="flex-1 h-px bg-border" />
          <span className="text-sm text-muted-foreground/70 select-none">
            {/* POO-452 B2 (D6): 渲染层展示标签接 i18n（DEV-15）；落盘标记未动 */}
            {t('chat.compactedLabel')}
          </span>
          <div className="flex-1 h-px bg-border" />
        </div>
      )
    }

    const level = message.infoLevel || 'info'
    const config = {
      info: { icon: Info, className: 'text-muted-foreground' },
      warning: { icon: AlertTriangle, className: 'text-info' },
      error: { icon: CircleAlert, className: 'text-destructive' },
      success: { icon: CheckCircle2, className: 'text-success' },
    }[level]
    const Icon = config.icon

    // POO-479 unit 4 (spec 3.3/4): the turn-stop notes render the localized
    // chat.turnStop.* copy keyed by the machine statusType — never the stored
    // content. Only「消息没得到回应」(no_response) and「整理没完成」
    // (compaction_failed) carry the「重新发送」affordance, reusing the
    // interrupted marker's button (spec 4: the client-wide buttons stay
    // 继续 / 重新发送 only).
    // POO-481 U7: plan_no_progress (the「连续两轮没有进展」note) joins the
    // same row family, and any note carrying the standalone list's remaining
    // count (message.planRemaining > 0) grows the chat.plan.remaining second
    // line — sessions without the field keep the original row byte-for-byte.
    const turnStopCopy = message.statusType === 'no_response'
      ? t('chat.turnStop.noResponse')
      : message.statusType === 'turn_incomplete'
        ? t('chat.turnStop.incomplete')
        : message.statusType === 'turn_stalled'
          ? t('chat.turnStop.stalled')
          : message.statusType === 'compaction_failed'
            ? t('chat.turnStop.compactionFailed')
            : message.statusType === 'compaction_loop_breaker'
              ? t('chat.turnStop.compactionLoop')
              : message.statusType === 'plan_no_progress'
                ? t('chat.turnStop.planNoProgress')
                : undefined
    if (turnStopCopy) {
      const canResend = (message.statusType === 'no_response' || message.statusType === 'compaction_failed' || message.statusType === 'compaction_loop_breaker') && onRetry
      const planRemaining = message.planRemaining
      if (typeof planRemaining === 'number' && planRemaining > 0) {
        return (
          <div className="flex items-start gap-2 px-3 py-1 text-[13px] select-none text-muted-foreground">
            <div className="mt-[3px] flex h-3 w-3 shrink-0 items-center justify-center">
              <Icon className="w-3 h-3" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span>{turnStopCopy}</span>
                {canResend && (
                  <button
                    type="button"
                    onClick={onRetry}
                    data-testid="chat-interrupted-resend"
                    className="ml-1 rounded-md border border-border px-2 py-0.5 text-[12px] text-foreground transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t('chat.resendLastMessage')}
                  </button>
                )}
              </div>
              {/* The small-print second line: the standalone list's remaining
                  step count at note time (plan §9). */}
              <div data-testid="chat-plan-remaining">
                {t('chat.plan.remaining', { count: planRemaining })}
              </div>
            </div>
          </div>
        )
      }
      return (
        <div className="flex items-center gap-2 px-3 py-1 text-[13px] select-none text-muted-foreground">
          <div className="w-3 h-3 flex items-center justify-center shrink-0">
            <Icon className="w-3 h-3" />
          </div>
          <span>{turnStopCopy}</span>
          {canResend && (
            <button
              type="button"
              onClick={onRetry}
              data-testid="chat-interrupted-resend"
              className="ml-1 rounded-md border border-border px-2 py-0.5 text-[12px] text-foreground transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('chat.resendLastMessage')}
            </button>
          )}
        </div>
      )
    }

    // POO-481 U7 (plan §9): the paused-list marker — the content already
    // carries the localized chat.plan.pausedRemaining copy (main-process
    // fallback). The「继续」affordance fires the planResume session command
    // without awaiting it (the projection event stream owns the UI state);
    // a marker a user message has already answered renders disabled (the
    // transcript's time order, same rule as the resend affordance).
    if (message.statusType === 'plan_paused' && sessionId && onPlanResume) {
      return (
        <div className="flex items-center gap-2 px-3 py-1 text-[13px] select-none text-muted-foreground">
          <div className="w-3 h-3 flex items-center justify-center shrink-0">
            <Icon className="w-3 h-3" />
          </div>
          <span>{message.content}</span>
          <button
            type="button"
            data-testid="chat-plan-continue"
            disabled={planResumeDisabled}
            onClick={() => onPlanResume(sessionId)}
            className="ml-1 rounded-md border border-border px-2 py-0.5 text-[12px] text-foreground transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            {t('chat.plan.resumeMessage')}
          </button>
        </div>
      )
    }

    // POO-481 U7 (plan §9): the done fold — one「已完成 N 步」line collapsing
    // the finished list and the trace rows (PlanCompletedRow owns the fold).
    if (message.statusType === 'plan_completed') {
      return <PlanCompletedRow message={message} />
    }

    // R-AT (体验闭环 F5): the interrupted marker carries a resend affordance —
    // the interrupted request text is one click away instead of requiring the
    // user to scroll up, copy and re-type (零基础恢复路径). The button renders
    // only when the host wired onRetry AND no user message follows the marker
    // (stale markers mid-history stay inert).
    if (message.statusType === 'response_interrupted' && onRetry) {
      // POO-469 (N8-A): a marker with interruptReason 'app-quit' was pushed by
      // the restart backfill for a turn the app quit killed — the affordance
      // reads 「让它接着做」 (continue last run) instead of the plain resend
      // label. The retry action itself is unchanged: re-send the last user
      // message, i.e. continue the interrupted run from that point.
      const isAppQuitInterrupted = message.interruptReason === 'app-quit'
      return (
        <div className="flex items-center gap-2 px-3 py-1 text-[13px] select-none text-muted-foreground">
          <div className="w-3 h-3 flex items-center justify-center shrink-0">
            <Icon className="w-3 h-3" />
          </div>
          <span>{message.content}</span>
          <button
            type="button"
            onClick={onRetry}
            data-testid="chat-interrupted-resend"
            className="ml-1 rounded-md border border-border px-2 py-0.5 text-[12px] text-foreground transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t(isAppQuitInterrupted ? 'chat.continueLastRun' : 'chat.resendLastMessage')}
          </button>
        </div>
      )
    }

    return (
      <div className={cn('flex items-center gap-2 px-3 py-1 text-[14px] select-none', config.className)}>
        <div className="w-3 h-3 flex items-center justify-center shrink-0">
          <Icon className="w-3 h-3" />
        </div>
        <span>{message.content}</span>
      </div>
    )
  }

  // === WARNING MESSAGE: Info themed bubble ===
  if (message.role === 'warning') {
    return (
      <div className="flex justify-start">
        <div className="max-w-[80%] bg-info/10 rounded-lg pl-5 pr-4 pt-2 pb-2.5 break-words select-none">
          <div className="text-xs text-info/50 mb-0.5 font-semibold">
            Warning
          </div>
          {/* D3 复审小尾巴：警告正文文字 text-info-text；上方 text-info/50
          小标签（半透明装饰字）与 bg-info/10 色块不动。 */}
          <p className="text-sm text-info-text">{message.content}</p>
        </div>
      </div>
    )
  }

  return null
}

/**
 * MemoizedMessageBubble - Prevents re-renders of non-streaming messages
 *
 * During streaming, the entire message list gets updated on each delta.
 * This wrapper skips re-renders for messages that haven't changed,
 * significantly improving performance for long conversations.
 */
const MemoizedMessageBubble = React.memo(MessageBubble, (prev, next) => {
  // Always re-render streaming messages (content is changing)
  if (prev.message.isStreaming || next.message.isStreaming) {
    return false
  }
  // Skip re-render if key props unchanged
  return (
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.role === next.message.role &&
    prev.sessionId === next.sessionId &&
    prev.workspaceId === next.workspaceId &&
    prev.message.elementReferences === next.message.elementReferences &&
    readMessageProjectAssetRefs(prev.message) === readMessageProjectAssetRefs(next.message) &&
    readMessageFileSelectionRefs(prev.message) === readMessageFileSelectionRefs(next.message) &&
    prev.message.skillMentions === next.message.skillMentions &&
    prev.compactMode === next.compactMode &&
    // POO-481 U7 review (maintainability): the plan info rows read statusType
    // (branch selector), planRemaining (the second line) and planSummary (the
    // fold payload) — an in-place update that flips any of them must
    // re-render. planSummary is object-identical per info message (built once
    // at push time), so shallow comparison matches this comparator's style.
    prev.message.statusType === next.message.statusType &&
    prev.message.planRemaining === next.message.planRemaining &&
    prev.message.planSummary === next.message.planSummary &&
    // POO-481 U7: the「继续」affordance turns inert when a user message lands
    // after the marker — the flag flip must re-render the bubble. The
    // callback is the shell's stable useCallback'd context function.
    prev.planResumeDisabled === next.planResumeDisabled &&
    prev.onPlanResume === next.onPlanResume &&
    prev.onOpenSourceUrl === next.onOpenSourceUrl &&
    prev.onProjectFileClick === next.onProjectFileClick &&
    prev.onFactEntryClick === next.onFactEntryClick
  )
})
