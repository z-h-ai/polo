import * as React from 'react'
import { useMemo, useEffect, useRef, useCallback, useState } from 'react'
import i18n from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ToolDisplayMeta, AnnotationV1 } from '@polo-ai/core'
import { normalizePath, pathStartsWith, stripPathPrefix } from '@polo-ai/core/utils'
import { isParentTaskTool } from '@polo-ai/shared/utils/toolNames'
import { motion, AnimatePresence } from 'motion/react'
import {
  ChevronRight,
  CheckCircle2,
  XCircle,
  Circle,
  MessageCircleDashed,
  FileText,
  ArrowUpRight,
  Ban,
  Copy,
  Check,
  Maximize2,
  CircleCheck,
  ListTodo,
  Pencil,
  FilePenLine,
  GitBranch,
  HelpCircle,
} from 'lucide-react'
import { cn } from '../../lib/utils'
import { PREVIEW_TEXT_THROTTLE_INTERVAL_MS, useThrottledValue } from '../../lib/useThrottledValue'
import { buildDelegateDisplay } from '../../lib/delegate-display'
import { Markdown, ShallowMemoMarkdown, type OnProjectFileClick, type OnFactEntryClick } from '../markdown'
import { Spinner } from '../ui/LoadingIndicator'
import { type IslandTransitionConfig } from '../ui'
import { AnnotationIslandMenu } from '../annotations/AnnotationIslandMenu'
import {
  type PointerSnapshot,
  buildAnnotationChipEntryTransition,
  buildSelectionEntryTransition,
} from '../annotations/island-motion'
import { Tooltip, TooltipTrigger, TooltipContent } from '../tooltip'
import { parseDiffFromFile, type FileContents } from '@pierre/diffs'
import { getDiffStats, getUnifiedDiffStats } from '../code-viewer'
import { TurnCardActionsMenu } from './TurnCardActionsMenu'
import { GenUICard } from './GenUICard'
import { splitGenUiByReply } from './genui-placement'
import { DistillSuggestionCard, isDistillCapableActivity, parseDistillSuggestions, type DistillEntryResult, type DistillRelatedSummary, type DistillSuggestion } from './DistillSuggestionCard'
import { ProjectReferencesRow } from './ProjectReferencesRow'
import { MemoryReferencesLine, type MemoryReferenceItem } from './MemoryReferencesLine'
import { parseMemoryRefs } from './memory-refs'
import { parseProjectRefs, type ProjectRefItem } from './project-refs'
import { ChatTransferRows, type ChatTransferRowActions } from './ChatTransferRow'
import { chatTransferMemoSignature, chatTransferToolUseIdsOf, type ChatTransferProgressSnapshot } from './chat-transfer-result'
import { ProjectAutomationPill, isProjectAutomationsActivityToolName } from './ProjectAutomationPill'
import { extractGenUiSkeletons, isRenderUiActivityToolName, type GenUiSkeleton } from './genuiSkeleton'
import { useGenUiToolInputPartials, getGenUiToolInputPartials, clearGenUiToolInputDelta } from './genuiToolInputDeltas'
import {
  type GenUiAppCardProps,
  GenUiAppCard,
  mergeGenUiAppCalls,
  parseGenUiAppInput,
  parseGenUiAppResult,
} from './GenUiAppCard'
import { computeLastChildSet, groupActivitiesByParent, isActivityGroup, formatDuration, formatTokens, deriveTurnPhase, shouldShowThinkingIndicator, turnSaveToProjectFiles, countTopLevelActivities, topLevelActivities, type ActivityGroup, type AssistantTurn, type UsedSkill } from './turn-utils'
import { SaveToProjectTurnButton } from './SaveToProjectTurnButton'
import { UsedSkillsRow } from './UsedSkillsRow'
import { extractAnnotationSelectedText } from './follow-up-helpers'
import {
  formatAnnotationFollowUpTooltipText,
  getAnnotationNoteText,
} from '../annotations/follow-up-state'
import {
  ANNOTATION_PREFIX_SUFFIX_WINDOW,
  SELECTION_POINTER_MAX_AGE_MS,
  clamp,
  hasExistingTextRangeAnnotation,
  createSelectionPreviewAnnotation,
  createTextSelectionAnnotation,
  collectTextSegments,
  getCanonicalText,
  resolveNodeOffset,
  type AnnotationOverlayRect,
} from '../annotations/annotation-core'
import {
  annotationColorToCss,
} from '../annotations/annotation-style-tokens'
import { clearBlockAnnotationMarkers, applyBlockAnnotationMarker } from '../annotations/block-markers'
import { canAnnotateMessage, shouldRenderAnnotationIslandInPortal } from '../annotations/annotation-host-config'
import { clearDomSelection } from '../annotations/selection-restore'
import {
  shouldIgnoreSelectionMouseUpTarget,
} from '../annotations/interaction-policy'
import { computeAnnotationOverlayGeometry, type AnnotationOverlayChip } from '../annotations/annotation-overlay-geometry'
import { AnnotationOverlayLayer } from '../annotations/AnnotationOverlayLayer'
import {
  getAnnotationInteractionAnchor,
  getAnnotationInteractionSourceKey,
  hasAnnotationInteraction,
} from '../annotations/interaction-selectors'
import {
  type AnnotationIslandMode,
  type AnchoredSelection,
} from '../annotations/interaction-state-machine'
import { useAnnotationInteractionController } from '../annotations/use-annotation-interaction-controller'
import { useAnnotationIslandPresentation } from '../annotations/use-annotation-island-presentation'
import { useAnnotationIslandEvents } from '../annotations/use-annotation-island-events'
import { useAnnotationCancelRestore } from '../annotations/use-annotation-cancel-restore'
import { DocumentFormattedMarkdownOverlay } from '../overlay'
import { AcceptPlanDropdown } from './AcceptPlanDropdown'
import { CompactAcceptPlanDrawer } from './CompactAcceptPlanDrawer'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '../ui/StyledDropdown'

// ============================================================================
// Utilities
// ============================================================================

/**
 * Friendly skeleton type name (Wave-1.5 N5): the render_ui component registry
 * key localized via genui.skeleton.types.*; a type without a mapped key
 * degrades to the raw registry key (current behavior) instead of the full
 * i18n key path. Resolved at call time — never at module level.
 */
function skeletonTypeDisplayName(type: string): string {
  return i18n.t(`genui.skeleton.types.${type}`, { defaultValue: type })
}

/**
 * Simple markdown stripping for preview text.
 * Removes markdown syntax to show plain text preview.
 * Code block content is preserved as plain text.
 */
function stripMarkdown(text: string): string {
  return text
    // Extract content from fenced code blocks (remove ``` and optional language)
    .replace(/```(?:\w+)?\n?([\s\S]*?)```/g, '$1')
    // Extract content from inline code
    .replace(/`([^`]+)`/g, '$1')
    // Remove headers
    .replace(/^#{1,6}\s+/gm, '')
    // Remove bold/italic
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    // Remove links
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Remove images
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    // Remove blockquotes
    .replace(/^>\s+/gm, '')
    // Remove horizontal rules
    .replace(/^---+$/gm, '')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Compute diff stats for Edit/Write tool inputs.
 * Uses @pierre/diffs for accurate line-by-line diff calculation.
 *
 * Supports both:
 * - Claude Code format: { file_path, old_string, new_string }
 * - Codex format: { changes: Array<{ path, kind, diff }> }
 *
 * @param toolName - 'Edit' or 'Write'
 * @param toolInput - The tool input containing old_string/new_string (Edit) or content (Write)
 * @returns { additions, deletions } or null if not applicable
 */
function computeEditWriteDiffStats(
  toolName: string | undefined,
  toolInput: Record<string, unknown> | undefined
): { additions: number; deletions: number } | null {
  if (!toolInput) return null

  if (toolName === 'Edit') {
    // Check for Codex format: { changes: Array<{ path, kind, diff }> }
    if (toolInput.changes && Array.isArray(toolInput.changes)) {
      let totalAdditions = 0
      let totalDeletions = 0
      for (const change of toolInput.changes as Array<{ path?: string; diff?: string }>) {
        if (change.diff) {
          const stats = getUnifiedDiffStats(change.diff, change.path || 'file')
          if (stats) {
            totalAdditions += stats.additions
            totalDeletions += stats.deletions
          }
        }
      }
      if (totalAdditions === 0 && totalDeletions === 0) return null
      return { additions: totalAdditions, deletions: totalDeletions }
    }

    // Claude Code format: { file_path, old_string, new_string }
    const oldString = (toolInput.old_string as string) ?? ''
    const newString = (toolInput.new_string as string) ?? ''
    if (!oldString && !newString) return null

    const oldFile: FileContents = { name: 'file', contents: oldString, lang: 'text' }
    const newFile: FileContents = { name: 'file', contents: newString, lang: 'text' }
    const fileDiff = parseDiffFromFile(oldFile, newFile)
    return getDiffStats(fileDiff)
  }

  if (toolName === 'Write') {
    const content = (toolInput.content as string) ?? ''
    if (!content) return null

    // For Write, everything is an addition (new file content)
    const oldFile: FileContents = { name: 'file', contents: '', lang: 'text' }
    const newFile: FileContents = { name: 'file', contents: content, lang: 'text' }
    const fileDiff = parseDiffFromFile(oldFile, newFile)
    return getDiffStats(fileDiff)
  }

  return null
}

// ============================================================================
// Size Configuration
// ============================================================================

/**
 * Global size configuration for TurnCard components.
 * Adjust these values to scale the entire component uniformly.
 */
/** Shared size configuration for activity UI - exported for reuse in inline execution */
export const SIZE_CONFIG = {
  /** Base font size class for all text */
  fontSize: 'text-[14px]',
  /** Icon size class (width and height) */
  iconSize: 'w-3 h-3',
  /** Spinner text size class */
  spinnerSize: 'text-[14px]',
  /** Small spinner for header */
  spinnerSizeSmall: 'text-[14px]',
  /** Activity row height in pixels (approx for calculation) */
  activityRowHeight: 24,
  /** Max visible activities before scrolling (show ~15 items) */
  maxVisibleActivities: 15,
  /** Number of items before which we apply staggered animation */
  staggeredAnimationLimit: 10,
} as const

// ============================================================================
// Types
// ============================================================================

export type ActivityStatus = 'pending' | 'running' | 'completed' | 'error' | 'backgrounded'
export type ActivityType = 'tool' | 'thinking' | 'intermediate' | 'status' | 'plan'
export type AnnotationInteractionMode = 'interactive' | 'tooltip-only'

// ============================================================================
// Todo Types (for TodoWrite tool visualization)
// ============================================================================

// POO-481 U7: the todo tool's fourth state — a step parked on the user's
// decision (plan §1/§8). Rendered as the accent question mark + the
// turnCard.todoAwaitingConfirmation small label until the user replies.
export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'awaiting_confirmation' | 'interrupted'

export interface TodoItem {
  /** Task content/description */
  content: string
  /** Current status */
  status: TodoStatus
  /** Present continuous form shown when in_progress (e.g., "Running tests") */
  activeForm?: string
}

export interface ActivityItem {
  id: string
  type: ActivityType
  status: ActivityStatus
  toolName?: string
  toolUseId?: string  // For matching parent-child relationships
  toolInput?: Record<string, unknown>
  content?: string
  intent?: string
  /** Optional backing message id (used by plan activities for branching/annotations) */
  messageId?: string
  /** Optional persisted annotations (used by plan activities) */
  annotations?: AnnotationV1[]
  /** POO-565 U4 / POO-567: plan activities only — the review resolution
   *  stamped on the backing plan message. Absent = awaiting review. */
  planReviewState?: 'superseded' | 'accepted' | 'discarded'
  /** POO-567 review P2-1: plan activities only — the base mode recorded at
   *  accept time (the approved header reads it before the caller's fallback). */
  planApprovedBaseMode?: 'ask' | 'allow-all'
  /** Plan activities only — the plan file path (resolvePlanReview target). */
  planPath?: string
  displayName?: string  // LLM-generated human-friendly tool name (for MCP tools)
  toolDisplayMeta?: ToolDisplayMeta  // Embedded metadata with base64 icon (for viewer compatibility)
  timestamp: number
  error?: string
  // Parent-child nesting for Task subagents
  parentId?: string  // Parent activity's toolUseId
  depth?: number     // Nesting level (0 = root, 1 = child, etc.)
  // Status activities (e.g., compacting)
  statusType?: string  // e.g., 'compacting'
  // Background task fields
  taskId?: string         // For background Task tools
  shellId?: string        // For background Bash shells
  elapsedSeconds?: number // Live progress updates
  isBackground?: boolean  // Flag for UI differentiation
}

export interface ResponseContent {
  text: string
  isStreaming: boolean
  streamStartTime?: number
  /** Whether this response is a plan (renders with plan variant) */
  isPlan?: boolean
  /** POO-567: the plan review resolution (absent = awaiting review). */
  planReviewState?: 'superseded' | 'accepted' | 'discarded'
  /** POO-567 (Q6-A): the base mode execution returns to after approval. */
  planApprovedBaseMode?: 'ask' | 'allow-all'
  /** ID of the underlying message (for branching + annotations) */
  messageId?: string
  /** Persisted annotations attached to the response message */
  annotations?: AnnotationV1[]
}

// ============================================================================
// TurnCard Props
// ============================================================================

export type OpenAnnotationRequest = {
  messageId: string
  annotationId: string
  mode: 'view' | 'edit'
  anchorX?: number
  anchorY?: number
  nonce: number
}

export interface TurnCardProps {
  /** Session ID for state persistence (optional in shared context) */
  sessionId?: string
  /** Turn ID for state persistence */
  turnId: string
  /** All activities in this turn (tools, thinking, intermediate text) */
  activities: ActivityItem[]
  /** Final response content (may be streaming) */
  response?: ResponseContent
  /** Primary intent/goal for this turn (shown in collapsed preview) */
  intent?: string
  /** Whether content is still being received */
  isStreaming: boolean
  /** Whether this turn is fully complete */
  isComplete: boolean
  /** Start in expanded state */
  defaultExpanded?: boolean
  /** Controlled expansion state (overrides internal state) */
  isExpanded?: boolean
  /** Callback when expansion state changes */
  onExpandedChange?: (expanded: boolean) => void
  /** Controlled expansion state for activity groups */
  expandedActivityGroups?: Set<string>
  /** Callback when activity group expansion changes */
  onExpandedActivityGroupsChange?: (groups: Set<string>) => void
  /** Callback when file path is clicked */
  onOpenFile?: (path: string) => void
  /** Callback when URL is clicked */
  onOpenUrl?: (url: string) => void
  /** POO-172: dedicated channel for assistant-markdown citation sources
   *  (opens in the built-in browser). Falls back to `onOpenUrl`. */
  onOpenSourceUrl?: (url: string) => void
  /** POO-304 (D1): reference-link routing (project files). */
  onProjectFileClick?: OnProjectFileClick
  /** POO-304 (D1): reference-link routing (fact entries). */
  onFactEntryClick?: OnFactEntryClick
  /** Callback to open response in Monaco editor */
  onPopOut?: (text: string) => void
  /** Callback to open turn details in a new window */
  onOpenDetails?: () => void
  /** Callback to open individual activity details in Monaco */
  onOpenActivityDetails?: (activity: ActivityItem) => void
  /** Callback to open all edits/writes in multi-file diff view */
  onOpenMultiFileDiff?: () => void
  /** Whether this turn has any Edit or Write activities */
  hasEditOrWriteActivities?: boolean
  /** TodoWrite tool state - shown at bottom of turn */
  todos?: TodoItem[]
  /** Optional render prop for actions menu (Electron provides dropdown) */
  renderActionsMenu?: () => React.ReactNode
  /** Callback when user accepts the plan (plan responses only) */
  onAcceptPlan?: () => void
  /** Callback when user accepts the plan with compaction (compact conversation first, then execute) */
  onAcceptPlanWithCompact?: () => void
  /** POO-567 (Q5-B): click 「要改」 — the HOST focuses the main composer and
   *  prefills the revise lead-in. The plan card stays awaiting until the
   *  user actually sends. */
  onRevisePlan?: (planPath: string | undefined, messageId?: string) => void
  /** POO-567 (Q4-A): click 「不做了」 — resolvePlanReview discard. */
  onDiscardPlan?: (planPath: string | undefined, messageId?: string) => void
  /** POO-567 (Q6-A): the base mode execution returns to after approval —
   *  read at render time; the accept exit never touches the base mode, so
   *  the session's CURRENT base mode IS the original one. */
  planApprovedBaseMode?: 'ask' | 'allow-all'
  /** Whether this is the last response in the session (shows Accept Plan button only for last response) */
  isLastResponse?: boolean
  /** Session folder path for stripping from file paths in tool display */
  sessionFolderPath?: string
  /** Display mode: 'detailed' shows all info, 'informative' hides MCP/API names and params */
  displayMode?: 'informative' | 'detailed'
  /** Animate response appearance (for playground demos) */
  animateResponse?: boolean
  /** Compact-footer layout. Used by EditPopover (popover embedding) and ChatPage in
   *  auto-compact / WebUI mobile. Hides Copy / Markdown / Branch actions; keeps the
   *  Accept Plan dropdown when a plan is the last response. */
  compactMode?: boolean
  /** Callback to branch the session from a specific message */
  onBranch?: (messageId: string, options?: { newPanel?: boolean }) => void
  /** POO-215 U1, POO-261 C5: deposit round-trip behind the distillation
   * checklist card (one pcCreateEntry per confirmed suggestion, owned by the
   * host renderer). Absent (non-project surface) → the card renders without
   * the confirm action instead of promising an unkeepable one. */
  onDistillConfirm?: (entries: Array<{ id: string; title: string; body: string }>) => Promise<DistillEntryResult[]>
  /** POO-358: the viewer cannot write project facts — the historical distill
   * card renders with its write affordances disabled (rule 16). */
  distillWriteDisabled?: boolean
  /** POO-261 C5: the card's open-time precheck — near existing facts per
   * suggestion. Absent → the card renders without the badges. */
  onLoadRelated?: (entry: DistillSuggestion) => Promise<DistillRelatedSummary>
  /** POO-261 C5: full text of one near fact behind the comparison rows. */
  onLoadRelatedEntry?: (entryId: string) => Promise<{ title: string; body: string }>
  /** POO-261 C7/D12 「参考了」: host open for a referenced FILE — POO-304 U3
   * (D12): the PREVIEW (right sidebar file tab); the item carries the
   * referenced version + title for the openFile ref. Absent (non-project
   * surface) → the items render inert text instead of promising an open. */
  onOpenProjectAsset?: (assetId: string, item?: ProjectRefItem) => void
  /** POO-261 C7/D12: host open for a referenced fact ENTRY — POO-304 U3
   * (D12): the read-only sidebar tab (same item ride). */
  onOpenProjectEntry?: (entryId: string, item?: ProjectRefItem) => void
  /**
   * POO-260 U-C6/U-C12 先位: this turn's used-memory items（口径＝预召回注入
   * ∪ memory_search 工具命中）for the 「参考了 N 条记忆」 row. Empty → the
   * row renders nothing (batch 3 wires the data chain + click-through).
   */
  memoryReferences?: MemoryReferenceItem[]
  /** Host open: jump to the memory entry in the manage page (U-C12 batch 3). */
  onOpenMemoryEntry?: (entryId: string, item: MemoryReferenceItem) => void
  /** POO-260 U-C12: open ONE history digest's source session (the host
   * navigates + top-aligns the user message, 原则 22). Returning false (or
   * absent) → the row shows the notOnDevice hint instead. May be async
   * （批 3 终轮 P1：host 先内存后存储两级解析）. */
  onOpenHistorySession?: (item: MemoryReferenceItem) => boolean | Promise<boolean>
  /** Callback to add an annotation to a response message */
  onAddAnnotation?: (messageId: string, annotation: AnnotationV1) => void
  /** Callback to remove a persisted annotation from a response message */
  onRemoveAnnotation?: (messageId: string, annotationId: string) => void
  /** Callback to update a persisted annotation */
  onUpdateAnnotation?: (messageId: string, annotationId: string, patch: Partial<AnnotationV1>) => void
  /** Input send key behavior used by follow-up editor */
  sendMessageKey?: 'enter' | 'cmd-enter'
  /** Callback when follow-up is saved via "Save & Send" action */
  onSaveAndSendFollowUp?: (target: { messageId: string; annotationId: string; note: string; selectedText: string }) => void
  /** Whether there are active pending follow-up annotations in the session */
  hasActiveFollowUpAnnotations?: boolean
  /** External request to open a specific annotation in the follow-up island */
  openAnnotationRequest?: OpenAnnotationRequest | null
  /** Annotation interaction mode (viewer uses tooltip-only to suppress the island) */
  annotationInteractionMode?: AnnotationInteractionMode
  /** POO-293: skills this turn used, shown as the「已使用技能」line under the steps. */
  usedSkills?: UsedSkill[]
  /** POO-293: host jump for a used skill's detail. Absent → names are plain text. */
  onOpenSkill?: (skill: UsedSkill) => void
  /** POO-332 T5 (D7 #5): live chat-transfer progress snapshots by the invoking
   *  tool call's id — overlays the upload rows' per-item progress. Transient
   *  (never persisted); absent → rows render from their markers only. */
  chatTransferProgressByToolUseId?: ReadonlyMap<string, ChatTransferProgressSnapshot>
  /** POO-332 T5: host actions for the transfer rows (retry/cancel IPC +
   *  file-page jump). Absent → the rows render inert (no buttons). */
  chatTransferActions?: ChatTransferRowActions
}

// ============================================================================
// Buffering Constants & Utilities
// ============================================================================

/**
 * Aggressive buffering configuration.
 * Waits until content is suspected to be meaningful "commentary" before showing.
 */
const BUFFER_CONFIG = {
  MIN_WORDS_STANDARD: 40,      // Base threshold for showing content
  MIN_WORDS_CODE: 15,          // Code blocks show faster
  MIN_WORDS_LIST: 20,          // Lists show faster
  MIN_WORDS_QUESTION: 8,       // Questions from AI show faster
  MIN_WORDS_HEADER: 12,        // Headers indicate structure
  MIN_BUFFER_MS: 500,          // Always wait at least 500ms
  MAX_BUFFER_MS: 2500,         // Never buffer longer than 2.5s
  TIMEOUT_MIN_WORDS: 5,        // Show on timeout if at least this many words
  HIGH_WORD_COUNT: 60,         // Show regardless of structure at this count
  CONTENT_THROTTLE_MS: 300,    // Throttle content updates during streaming (perf optimization)
} as const

type BufferReason =
  | 'complete'
  | 'min_time'
  | 'timeout'
  | 'code_block'
  | 'list'
  | 'header'
  | 'question'
  | 'threshold_met'
  | 'high_word_count'
  | 'buffering'

/** Count words in text */
function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(w => w.length > 0).length
}

/** Detect code blocks (fenced) */
function hasCodeBlock(text: string): boolean {
  return /```/.test(text)
}

/** Detect markdown lists (bullet or numbered) */
function hasList(text: string): boolean {
  return /^\s*[-*•]\s/m.test(text) || /^\s*\d+\.\s/m.test(text)
}

/** Detect markdown headers */
function hasHeader(text: string): boolean {
  return /^#{1,4}\s/m.test(text)
}

/** Detect structural content (sentences, paragraphs, etc) */
function hasStructure(text: string): boolean {
  // Sentence ending (period, exclamation, question mark, colon)
  if (/[.!?:]\s*$/.test(text.trimEnd())) return true
  // Paragraph breaks
  if (/\n\s*\n/.test(text)) return true
  // Headers anywhere
  if (/\n\s*#{1,4}\s/.test(text)) return true
  // Code blocks
  if (hasCodeBlock(text)) return true
  return false
}

/** Detect if text ends with a question (AI asking for clarification) */
function isQuestion(text: string): boolean {
  return /\?\s*$/.test(text.trim())
}

/**
 * Determine if buffered content should be shown.
 * This is the core buffering decision function.
 *
 * @param text - The accumulated response text
 * @param isStreaming - Whether the response is still streaming
 * @param streamStartTime - When streaming started (for timeout calculation)
 * @returns Decision with reason for debugging
 */
function shouldShowContent(
  text: string,
  isStreaming: boolean,
  streamStartTime?: number
): { shouldShow: boolean; reason: BufferReason; wordCount: number } {
  const wordCount = countWords(text)

  // Always show complete content immediately
  if (!isStreaming) {
    return { shouldShow: true, reason: 'complete', wordCount }
  }

  const elapsed = streamStartTime ? Date.now() - streamStartTime : 0

  // Minimum buffer time - always wait at least 500ms
  if (elapsed < BUFFER_CONFIG.MIN_BUFFER_MS) {
    return { shouldShow: false, reason: 'min_time', wordCount }
  }

  // Maximum buffer time - force show after 2.5s if we have some content
  if (elapsed > BUFFER_CONFIG.MAX_BUFFER_MS && wordCount >= BUFFER_CONFIG.TIMEOUT_MIN_WORDS) {
    return { shouldShow: true, reason: 'timeout', wordCount }
  }

  // High-confidence patterns get expedited treatment

  // Code blocks - developers want to see code early
  if (hasCodeBlock(text) && wordCount >= BUFFER_CONFIG.MIN_WORDS_CODE) {
    return { shouldShow: true, reason: 'code_block', wordCount }
  }

  // Headers indicate structured content
  if (hasHeader(text) && wordCount >= BUFFER_CONFIG.MIN_WORDS_HEADER) {
    return { shouldShow: true, reason: 'header', wordCount }
  }

  // Lists indicate structured content
  if (hasList(text) && wordCount >= BUFFER_CONFIG.MIN_WORDS_LIST) {
    return { shouldShow: true, reason: 'list', wordCount }
  }

  // Questions from AI (clarification) - show quickly
  if (isQuestion(text) && wordCount >= BUFFER_CONFIG.MIN_WORDS_QUESTION) {
    return { shouldShow: true, reason: 'question', wordCount }
  }

  // Standard threshold - 40 words with some structure
  if (wordCount >= BUFFER_CONFIG.MIN_WORDS_STANDARD && hasStructure(text)) {
    return { shouldShow: true, reason: 'threshold_met', wordCount }
  }

  // High word count - show regardless of structure
  if (wordCount >= BUFFER_CONFIG.HIGH_WORD_COUNT) {
    return { shouldShow: true, reason: 'high_word_count', wordCount }
  }

  return { shouldShow: false, reason: 'buffering', wordCount }
}

/**
 * Check if a response is currently in buffering state
 * Used by TurnCard to show subtle indicator instead of big card
 */
function isResponseBuffering(response: ResponseContent | undefined): boolean {
  if (!response) return false
  if (!response.isStreaming) return false
  const decision = shouldShowContent(response.text, response.isStreaming, response.streamStartTime)
  return !decision.shouldShow
}

/** POO-423 review r1: shallow structural equality for the annotation overlay
 * geometry. Rects and chips are flat primitive records (annotation-core.ts /
 * annotation-overlay-geometry.ts) with stable order, so per-field comparison
 * is exact; a NaN coordinate would compare unequal (→ the safe direction:
 * re-apply, never wrongly skip). Used to skip an unchanged overlay setState. */
function isSameAnnotationOverlayRect(a: AnnotationOverlayRect, b: AnnotationOverlayRect): boolean {
  return a.id === b.id
    && a.left === b.left
    && a.top === b.top
    && a.width === b.width
    && a.height === b.height
    && a.color === b.color
    && a.pendingFollowUp === b.pendingFollowUp
    && a.sentFollowUp === b.sentFollowUp
}

function isSameAnnotationOverlayChip(a: AnnotationOverlayChip, b: AnnotationOverlayChip): boolean {
  return a.id === b.id
    && a.index === b.index
    && a.left === b.left
    && a.top === b.top
    && a.pendingFollowUp === b.pendingFollowUp
    && a.sentFollowUp === b.sentFollowUp
}

function isSameAnnotationOverlay(
  a: { rects: AnnotationOverlayRect[]; chips: AnnotationOverlayChip[] },
  b: { rects: AnnotationOverlayRect[]; chips: AnnotationOverlayChip[] },
): boolean {
  if (a.rects.length !== b.rects.length || a.chips.length !== b.chips.length) return false
  return a.rects.every((rect, index) => {
    const other = b.rects[index]
    return other !== undefined && isSameAnnotationOverlayRect(rect, other)
  }) && a.chips.every((chip, index) => {
    const other = b.chips[index]
    return other !== undefined && isSameAnnotationOverlayChip(chip, other)
  })
}

// ============================================================================
// Helper Functions
// ============================================================================

/** Get display name for a tool (strip MCP prefixes, apply friendly names) */
function getToolDisplayName(name: string): string {
  const stripped = name.replace(/^mcp__[^_]+__/, '')

  // Friendly display names for specific tools. POO-179: these are display
  // copy resolved at call time; the raw tool name stays as the fallback.
  const displayNames: Record<string, string> = {
    'TodoWrite': i18n.t('turnCard.todoListUpdated'),
    'set_session_labels': i18n.t('turnCard.setSessionLabels'),
    'set_session_status': i18n.t('turnCard.setSessionStatus'),
    'get_session_info': i18n.t('turnCard.getSessionInfo'),
    'list_sessions': i18n.t('turnCard.listSessions'),
    // POO-215 U1: the distillation suggestion opens the confirm card below;
    // the row reads as the action, not the raw snake_case name.
    'project_context_suggest': i18n.t('turnCard.projectContextSuggest'),
  }

  return displayNames[stripped] || stripped
}

/** POO-504 C4-d: the project-automation session tools speak USER copy in the
 * expanded 「步骤」 rows — `automations_create` is a developer-facing internal
 * name. The localized mechanism is TurnCard's own call-time i18n map above
 * (same discipline as set_session_labels); `automations_set_enabled` reads the
 * tool input so the row says 暂停了/恢复了 instead of an ambiguous pair.
 * Undefined for every other tool (the caller falls through). */
function getAutomationsToolDisplayName(
  toolName: string | undefined,
  toolInput: Record<string, unknown> | undefined,
): string | undefined {
  if (!toolName) return undefined
  const stripped = toolName.replace(/^mcp__session__/, '')
  if (stripped === 'automations_create') return i18n.t('turnCard.automationsCreate')
  if (stripped === 'automations_update') return i18n.t('turnCard.automationsUpdate')
  if (stripped === 'automations_set_enabled') {
    return toolInput?.enabled === false
      ? i18n.t('turnCard.automationsPaused')
      : i18n.t('turnCard.automationsResumed')
  }
  return undefined
}

/**
 * Strip session/workspace folder paths from file paths for cleaner display.
 * Only strips paths that match the current session folder path.
 * Example: /path/to/sessions/260121-foo/plans/file.md → plans/file.md
 */
function stripSessionFolderPath(filePath: string, sessionFolderPath?: string): string {
  if (!sessionFolderPath) return filePath

  // Get workspace path (parent of sessions folder)
  // sessionFolderPath: /path/workspaces/{uuid}/sessions/{sessionId}
  const workspacePath = normalizePath(sessionFolderPath).replace(/\/sessions\/[^/]+$/, '')

  // Try session folder first (more specific)
  if (pathStartsWith(filePath, sessionFolderPath)) {
    return stripPathPrefix(filePath, sessionFolderPath)
  }

  // Then try workspace folder
  if (pathStartsWith(filePath, workspacePath)) {
    return stripPathPrefix(filePath, workspacePath)
  }

  return filePath
}

/** Format tool input as a concise summary - CSS truncate handles overflow */
function formatToolInput(
  input?: Record<string, unknown>,
  toolName?: string,
  sessionFolderPath?: string
): string {
  if (!input || Object.keys(input).length === 0) return ''

  // POO-533 (M11/RC-05): the delegate row's inline label is toolInput.title
  // (read by the group-row header) — dumping the raw input here would leak
  // the tier value, the task text and a named model into the step line. Both
  // channel spellings.
  if (toolName === 'delegate' || toolName === 'mcp__session__delegate') return ''

  // For call_llm: model shown as badge, prompt duplicates intent
  if (toolName === 'mcp__session__call_llm') return ''

  // For render_ui: the card itself renders below; dumping JSON here is noise
  if (toolName === 'mcp__session__render_ui') return ''

  // For generate_app: same as render_ui — the canvas card renders below, and
  // the HTML input plus the marker line would be pure noise
  if (toolName === 'mcp__session__generate_app') return ''

  // POO-215 U1: the distillation checklist card renders the entries; dumping
  // the (potentially 100KB) markdown input here is pure noise. Both name
  // forms — bare registry name and session MCP prefix.
  if (toolName === 'project_context_suggest' || toolName === 'mcp__session__project_context_suggest') return ''

  const parts: string[] = []

  // For Edit/Write tools, only show file_path (skip old_string, new_string, replace_all, content)
  const isEditOrWrite = toolName === 'Edit' || toolName === 'Write'

  // Handle Codex format: { changes: Array<{ path, kind, diff }> }
  // Extract path from first change if present
  if (isEditOrWrite && input.changes && Array.isArray(input.changes)) {
    const firstChange = input.changes[0] as { path?: string } | undefined
    if (firstChange?.path) {
      const pathStr = stripSessionFolderPath(firstChange.path, sessionFolderPath)
      parts.push(pathStr)
    }
    return parts.join(' ')
  }

  for (const [key, value] of Object.entries(input)) {
    // Skip meta fields and description (shown separately)
    if (key === '_intent' || key === 'description' || value === undefined || value === null) continue

    // For Edit/Write tools, only include file_path
    if (isEditOrWrite && key !== 'file_path') continue

    let valStr = typeof value === 'string'
      ? value.replace(/\s+/g, ' ').trim()
      : JSON.stringify(value)

    // Strip session/workspace paths from file_path for Edit/Write tools
    if (isEditOrWrite && key === 'file_path' && typeof value === 'string') {
      valStr = stripSessionFolderPath(valStr, sessionFolderPath)
    }

    parts.push(valStr)
    if (parts.length >= 2) break // Max 2 values
  }
  return parts.join(' ')
}

/**
 * Extract the action portion from an LLM-provided displayName by stripping
 * a matching icon/tool prefix.
 *
 * Examples:
 *   extractActionFromDisplayName("Git", "Git Status")  → "Status"
 *   extractActionFromDisplayName("npm", "Install Deps") → "Install Deps"
 *   extractActionFromDisplayName("Git", "Check Branch")  → "Check Branch"
 */
function extractActionFromDisplayName(iconName: string, llmName: string): string {
  // If LLM name starts with the icon name, strip the prefix to get the action
  // "Git Status" with icon "Git" → "Status"
  if (llmName.toLowerCase().startsWith(iconName.toLowerCase() + ' ')) {
    return llmName.slice(iconName.length + 1).trim()
  }
  // Otherwise use the full LLM name as the action
  // "Install Dependencies" with icon "npm" → "Install Dependencies"
  return llmName
}

/**
 * Format tool display using embedded toolDisplayMeta.
 * toolDisplayMeta is set at storage time in the main process and includes:
 * - displayName: Human-readable name
 * - iconDataUrl: Base64-encoded icon (for skills/sources)
 * - description: Brief description
 * - category: 'skill' | 'source' | 'native' | 'mcp'
 */
function formatToolDisplay(
  activity: ActivityItem
): { name: string; icon?: string; description?: string } {
  const { toolName, displayName, toolInput, toolDisplayMeta } = activity

  // POO-504 C4-d: the project-automation session tools lead with their user
  // copy — the expanded 「步骤」 row reads 设了个自动任务 / 改了自动任务 /
  // 暂停了自动任务 / 恢复了自动任务, never the internal automations_* name.
  const automationsName = getAutomationsToolDisplayName(toolName, toolInput)
  if (automationsName !== undefined) {
    return { name: automationsName }
  }

  // Primary: Use embedded toolDisplayMeta (works in both Electron and viewer)
  if (toolDisplayMeta) {
    // For MCP tools, append the tool slug to the source name
    if (toolName?.startsWith('mcp__') && toolDisplayMeta.category === 'source') {
      const parts = toolName.match(/^mcp__([^_]+)__(.+)$/)
      if (parts) {
        const toolSlug = parts[2]
        return {
          name: `${toolDisplayMeta.displayName}: ${toolSlug}`,
          icon: toolDisplayMeta.iconDataUrl,
          description: toolDisplayMeta.description,
        }
      }
    }

    // For Bash commands with LLM-provided displayName: merge icon name + action
    // e.g., icon "Git" + LLM "Git Status" → "Git: Status"
    // e.g., icon "npm" + LLM "Install Dependencies" → "npm: Install Dependencies"
    // Special case: for generic "Terminal", show only the action
    // e.g., icon "Terminal" + LLM "Install Dependencies" → "Install Dependencies"
    if (toolName === 'Bash' && displayName) {
      const iconName = toolDisplayMeta.displayName
      const action = extractActionFromDisplayName(iconName, displayName)
      return {
        name: iconName.toLowerCase() === 'terminal' ? action : `${iconName}: ${action}`,
        icon: toolDisplayMeta.iconDataUrl,
        description: toolDisplayMeta.description,
      }
    }

    // For native tools with LLM-provided displayName: use the LLM's name
    // This gives semantic names like "Read Config" instead of generic "Read"
    if (displayName && toolDisplayMeta.category === 'native') {
      return {
        name: displayName,
        icon: toolDisplayMeta.iconDataUrl,
        description: toolDisplayMeta.description,
      }
    }

    return {
      name: toolDisplayMeta.displayName,
      icon: toolDisplayMeta.iconDataUrl,
      description: toolDisplayMeta.description,
    }
  }

  // Fallback for Skill tool without toolDisplayMeta (legacy sessions)
  if (toolName === 'Skill' && toolInput?.skill) {
    const skillId = String(toolInput.skill)
    // Extract slug from qualified name (workspaceId:slug) for display
    const colonIdx = skillId.indexOf(':')
    const slug = colonIdx > 0 ? skillId.slice(colonIdx + 1) : skillId
    return { name: slug }
  }

  // Final fallback: Use LLM-generated displayName or tool name
  const name = displayName || (toolName ? getToolDisplayName(toolName) : i18n.t('turnCard.processing'))
  return { name }
}

/** Get the primary preview text for collapsed state */
function getPreviewText(
  activities: ActivityItem[],
  intent?: string,
  isStreaming?: boolean,
  hasResponse?: boolean,
  isComplete?: boolean
): string {
  // POO-533 (M11): every count/name/description below reads the TOP-LEVEL
  // subset — a delegate brain's sub-activities are part of their parent row,
  // so their names, descriptions and errors never leak into the fold line
  // (one delegation counts as exactly one step).
  const topLevel = topLevelActivities(activities)

  // If we have an explicit intent, use it
  if (intent) return intent

  // Find the most relevant activity intent
  const activityWithIntent = topLevel.find(a => a.intent)
  if (activityWithIntent?.intent) return activityWithIntent.intent

  // Check if we're in responding state
  if (isStreaming && hasResponse) return i18n.t('turnCard.responding')

  // Find running Task tools and show their description. POO-533: a delegate
  // row reads toolInput.title (not description) and NEVER feeds the preview —
  // its task text must not surface in the fold line.
  const runningTask = topLevel.find(a => isParentTaskTool(a.toolName ?? '') && a.status === 'running')
  if (runningTask?.toolInput?.description) {
    return runningTask.toolInput.description as string
  }

  // While still streaming, show the latest intermediate message content
  // This gives visibility into what the LLM is "thinking"
  if (isStreaming && !isComplete) {
    const latestIntermediate = [...topLevel]
      .reverse()
      .find(a => a.type === 'intermediate' && a.content)
    if (latestIntermediate?.content) {
      return latestIntermediate.content
    }
  }

  // Get running and completed tools (not intermediate messages)
  const runningTools = topLevel.filter(a => a.status === 'running' && a.toolName)
  const errorCount = topLevel.filter(a => a.status === 'error').length

  // Show running tool names
  if (runningTools.length > 0) {
    // POO-504 C4-d: the automations_* session tools speak user copy in the
    // collapsed preview too (the input-aware verdict covers set_enabled).
    // POO-533: the delegate parent row shows its item label, not a tool name
    // dump (and never its input fields).
    const toolNames = runningTools
      .map(a => {
        if (a.toolName === 'delegate' || a.toolName === 'mcp__session__delegate') {
          const title = a.toolInput?.title as string | undefined
          return title ?? getToolDisplayName(a.toolName!)
        }
        return getAutomationsToolDisplayName(a.toolName, a.toolInput) ?? getToolDisplayName(a.toolName!)
      })
      .slice(0, 3) // Max 3 names
    return `${toolNames.join(', ')}...`
  }

  // When complete, show first Task's description if available. POO-533: a
  // delegate parent carries `title` (not description) — it falls through to
  // the generic summary below and its task text stays out of the fold line.
  const firstTask = topLevel.find(a => isParentTaskTool(a.toolName ?? ''))
  if (firstTask?.toolInput?.description) {
    const errorSuffix = errorCount > 0
      ? i18n.t('turnCard.errorCount', { count: errorCount })
      : ''
    return `${firstTask.toolInput.description as string}${errorSuffix}`
  }

  // When complete, show summary (badge already shows count)
  if (isComplete || (!isStreaming && activities.length > 0)) {
    const errorSuffix = errorCount > 0
      ? i18n.t('turnCard.errorCount', { count: errorCount })
      : ''
    return `${i18n.t('turnCard.stepsCompleted')}${errorSuffix}`
  }

  return i18n.t('turnCard.starting')
}


// ============================================================================
// Sub-Components
// ============================================================================

/**
 * Status icon for an activity - exported for reuse in inline execution.
 * Supports custom icons from skill/source metadata when completed.
 * Edit/Write tools show tool-specific icons; others show checkmark or custom icon.
 */
export function ActivityStatusIcon({
  status,
  toolName,
  customIcon
}: {
  status: ActivityStatus
  toolName?: string
  /** Custom icon from tool metadata - emoji or data URL (base64) */
  customIcon?: string
}) {
  // Render the appropriate icon based on status
  const renderIcon = () => {
    // For completed status with custom icon, use it instead of checkmark
    if (status === 'completed' && customIcon) {
      // Check if it's an emoji (short string, not a URL or data URL)
      // Emojis can be 1-4+ characters due to ZWJ sequences
      const isLikelyEmoji = customIcon.length <= 8 && !/^(https?:\/\/|data:)/.test(customIcon)
      if (isLikelyEmoji) {
        return (
          <span className={cn(SIZE_CONFIG.iconSize, "shrink-0 flex items-center justify-center text-[14px] leading-none")}>
            {customIcon}
          </span>
        )
      }
      // Otherwise it's a data URL (base64) or HTTP URL
      return (
        <img
          src={customIcon}
          alt=""
          className={cn(SIZE_CONFIG.iconSize, "shrink-0 rounded-sm object-contain")}
        />
      )
    }

    // Default icon logic
    switch (status) {
      case 'pending':
        return <Circle className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-muted-foreground/50")} />
      case 'running':
        return (
          <div className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}>
            <Spinner className={SIZE_CONFIG.spinnerSize} />
          </div>
        )
      case 'backgrounded':
        return (
          <div className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}>
            <Spinner className={cn(SIZE_CONFIG.spinnerSize, "text-accent")} />
          </div>
        )
      case 'completed':
        // Edit and Write tools get their own icons with accent color instead of green checkmark
        if (toolName === 'Edit') {
          return <Pencil className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-accent")} />
        }
        if (toolName === 'Write') {
          return <FilePenLine className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-accent")} />
        }
        return <CheckCircle2 className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-success")} />
      case 'error':
        return <XCircle className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-destructive")} />
    }
  }

  // Wrap in AnimatePresence for crossfade between states
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={status}
        initial={{ opacity: 0, scale: 0.8 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.8 }}
        transition={{ duration: 0.2, ease: "easeOut" }}
        className="shrink-0"
      >
        {renderIcon()}
      </motion.div>
    </AnimatePresence>
  )
}

interface ActivityRowProps {
  activity: ActivityItem
  /** Callback to open activity details in Monaco */
  onOpenDetails?: () => void
  /** Whether this is the last child at its depth level (for └ corner in tree view) */
  isLastChild?: boolean
  /** Session folder path for stripping from file paths in tool display */
  sessionFolderPath?: string
  /** Display mode: 'detailed' shows all info, 'informative' hides MCP/API names and params */
  displayMode?: 'informative' | 'detailed'
}

/**
 * TreeViewConnector is no longer used - the vertical line from the expanded section
 * already provides visual hierarchy. Keeping this as a no-op for now in case
 * we need depth indentation in the future.
 */
function TreeViewConnector({ depth }: { depth: number; isLastChild?: boolean }) {
  if (depth === 0) return null

  // Just add indentation based on depth, no connectors
  return (
    <div className="flex self-stretch">
      {Array.from({ length: depth }).map((_, i) => (
        <div key={i} className="w-4 shrink-0" />
      ))}
    </div>
  )
}

/** Single activity row in expanded view */
function ActivityRow({ activity, onOpenDetails, isLastChild, sessionFolderPath, displayMode = 'detailed' }: ActivityRowProps) {
  const { t } = useTranslation()
  const depth = activity.depth || 0

  // Intermediate messages (LLM commentary) - render with dashed circle icon
  // Show "Thinking" while streaming, stripped markdown content when complete
  if (activity.type === 'intermediate') {
    const isThinking = activity.status === 'running'
    const displayContent = isThinking ? t('chat.processing.thinking') : stripMarkdown(activity.content || '')
    const isComplete = activity.status === 'completed'
    return (
      <div className="flex items-stretch">
        <TreeViewConnector depth={depth} isLastChild={isLastChild} />
        <div
          className={cn(
            "group/row flex items-center gap-2 py-0.5 text-foreground/75 flex-1 min-w-0",
            SIZE_CONFIG.fontSize
          )}
          onClick={onOpenDetails && isComplete ? onOpenDetails : undefined}
        >
          {isThinking ? (
            <div className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}>
              <Spinner className={SIZE_CONFIG.spinnerSize} />
            </div>
          ) : (
            <MessageCircleDashed className={cn(SIZE_CONFIG.iconSize, "shrink-0")} />
          )}
          <span className={cn("truncate flex-1", onOpenDetails && isComplete && "group-hover/row:underline")}>{displayContent}</span>
          {/* Open details button */}
          {onOpenDetails && isComplete && (
            <div
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation()
                onOpenDetails()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation()
                  onOpenDetails()
                }
              }}
              className={cn(
                "p-0.5 rounded-sm opacity-0 group-hover/row:opacity-100 transition-opacity shrink-0",
                "hover:bg-muted/80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              )}
            >
              <ArrowUpRight className={SIZE_CONFIG.iconSize} />
            </div>
          )}
        </div>
      </div>
    )
  }

  // Status activities (e.g., compacting) - system-level with distinct styling
  if (activity.type === 'status') {
    const isRunning = activity.status === 'running'
    return (
      <div className="flex items-stretch">
        <TreeViewConnector depth={depth} isLastChild={isLastChild} />
        <div
          className={cn(
            "flex items-center gap-2 py-0.5 text-muted-foreground flex-1 min-w-0",
            SIZE_CONFIG.fontSize
          )}
        >
          <div className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}>
            {isRunning ? (
              <Spinner className={SIZE_CONFIG.spinnerSizeSmall} />
            ) : (
              <CheckCircle2 className={cn(SIZE_CONFIG.iconSize, "text-success")} />
            )}
          </div>
          <span className="truncate">{activity.content}</span>
        </div>
      </div>
    )
  }

  // POO-496 B1: the automations_* tools no longer render as a pill HERE —
  // the pill lives outside the collapsible activities section (visible
  // without expanding, spec §3); in the expanded list they render as this
  // generic tool row like every other tool.

  // Tool activities - show with status icon
  // Format: "[DisplayName] · [Intent/Description] [Params]"
  // - DisplayName: From toolDisplayMeta (embedded in message) or LLM-generated or fallback
  // - Intent: For MCP tools (activity.intent), for Bash (toolInput.description)
  // - Params: Remaining tool input summary
  const toolDisplay = formatToolDisplay(activity)
  const fullDisplayName = toolDisplay.name
    || (activity.type === 'thinking' ? t('turnCard.thinking') : t('turnCard.processing'))

  // Detect MCP/API tools (toolName starts with "mcp__")
  const isMcpOrApiTool = activity.toolName?.startsWith('mcp__') ?? false

  // For MCP/API tools, extract source name and tool slug
  // e.g., "ClickUp: clickup_search" -> sourceName="ClickUp", toolSlug="clickup_search"
  let sourceName = fullDisplayName
  let toolSlug: string | undefined = undefined
  if (isMcpOrApiTool) {
    const colonIndex = fullDisplayName.indexOf(':')
    if (colonIndex > 0) {
      sourceName = fullDisplayName.substring(0, colonIndex).trim()
      toolSlug = fullDisplayName.substring(colonIndex + 1).trim()
    }
  }

  // For non-MCP tools or informative mode, use the appropriate display name
  const displayedName: string = isMcpOrApiTool ? sourceName : fullDisplayName

  // Intent for MCP tools, description for Bash commands
  const intentOrDescription = activity.intent || (activity.toolInput?.description as string | undefined)
  const inputSummary = formatToolInput(activity.toolInput, activity.toolName, sessionFolderPath)
  const diffStats = computeEditWriteDiffStats(activity.toolName, activity.toolInput)
  const isComplete = activity.status === 'completed' || activity.status === 'error'
  const isBackgrounded = activity.status === 'backgrounded'

  // For backgrounded tasks, show task/shell ID and elapsed time.
  // POO-179: the template is display copy; the task/shell id and duration stay verbatim.
  const elapsedSuffix = activity.elapsedSeconds
    ? t('turnCard.elapsedSuffix', { duration: formatDuration(activity.elapsedSeconds * 1000) })
    : ''
  const backgroundInfo = isBackgrounded
    ? activity.taskId
      ? t('turnCard.taskIdInfo', { id: activity.taskId, elapsed: elapsedSuffix })
      : activity.shellId
        ? t('turnCard.shellIdInfo', { id: activity.shellId, elapsed: elapsedSuffix })
        : null
    : null

  return (
    <div className="flex items-stretch">
      <TreeViewConnector depth={depth} isLastChild={isLastChild} />
      <div
        className={cn(
          "group/row flex items-center gap-2 py-0.5 text-muted-foreground flex-1 min-w-0",
          SIZE_CONFIG.fontSize
        )}
        onClick={onOpenDetails && isComplete ? onOpenDetails : undefined}
      >
        <ActivityStatusIcon status={activity.status} toolName={activity.toolName} customIcon={toolDisplay.icon} />
        {/* MCP/API tools: Source name (shrink-0) then error badge (if any) then compound label (flex-1) */}
        {isMcpOrApiTool && !isBackgrounded && (
          <>
            <span className="shrink-0">{sourceName}</span>
            {/* Error badge for MCP/API tools */}
            {activity.status === 'error' && activity.error && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className="px-1.5 py-0.5 bg-[color-mix(in_oklab,var(--destructive)_4%,var(--background))] shadow-tinted rounded-sm text-[14px] text-destructive font-medium cursor-default shrink-0"
                    style={{ '--shadow-color': 'var(--destructive-rgb)' } as React.CSSProperties}
                  >
                    {i18n.t('common.error')}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-[400px]">
                  {activity.error}
                </TooltipContent>
              </Tooltip>
            )}
            {/* Model badge for LLM Query */}
            {activity.toolName === 'mcp__session__call_llm' && activity.toolInput?.model && (
              <span className="px-1.5 py-0.5 bg-background shadow-minimal rounded-sm text-[14px] text-foreground/60 shrink-0">
                {String(activity.toolInput.model)}
              </span>
            )}
            {(intentOrDescription || (displayMode === 'detailed' && (toolSlug || inputSummary))) && (
              <span className={cn("truncate flex-1 min-w-0", onOpenDetails && isComplete && "group-hover/row:underline")}>
                {intentOrDescription && (
                  <>
                    <span className="opacity-60"> · </span>
                    <span>{intentOrDescription}</span>
                  </>
                )}
                {displayMode === 'detailed' && toolSlug && (
                  <>
                    <span className="opacity-60"> · </span>
                    <span className="opacity-70">{toolSlug}</span>
                  </>
                )}
                {displayMode === 'detailed' && inputSummary && (
                  <>
                    <span className="opacity-60"> · </span>
                    <span className="opacity-50">{inputSummary}</span>
                  </>
                )}
              </span>
            )}
          </>
        )}
        {/* Native tools: Tool name (shrink-0) */}
        {!isMcpOrApiTool && (
          <span className={cn("shrink-0", onOpenDetails && isComplete && "group-hover/row:underline")}>{displayedName}</span>
        )}
        {/* Diff stats and filename badges - after tool name */}
        {!isMcpOrApiTool && !isBackgrounded && diffStats && (
          <span className="flex items-center gap-1.5 text-[14px] shrink-0">
            {diffStats.deletions > 0 && (
              <span
                className="px-1.5 py-0.5 bg-[color-mix(in_oklab,var(--destructive)_5%,var(--background))] shadow-tinted rounded-sm text-destructive"
                style={{ '--shadow-color': 'var(--destructive-rgb)' } as React.CSSProperties}
              >{diffStats.deletions}</span>
            )}
            {diffStats.additions > 0 && (
              <span
                className="px-1.5 py-0.5 bg-[color-mix(in_oklab,var(--success)_5%,var(--background))] shadow-tinted rounded-sm text-success"
                style={{ '--shadow-color': 'var(--success-rgb)' } as React.CSSProperties}
              >{diffStats.additions}</span>
            )}
            {/* Filename badge - supports both Claude Code and Codex formats */}
            {(() => {
              // Claude Code format: file_path
              if (typeof activity.toolInput?.file_path === 'string') {
                return (
                  <span className="px-1.5 py-0.5 bg-background shadow-minimal rounded-sm text-[14px] text-foreground/70">
                    {normalizePath(activity.toolInput.file_path).split('/').pop()}
                  </span>
                )
              }
              // Codex format: changes[0].path
              if (Array.isArray(activity.toolInput?.changes)) {
                const firstChange = activity.toolInput.changes[0] as { path?: string } | undefined
                if (firstChange?.path) {
                  return (
                    <span className="px-1.5 py-0.5 bg-background shadow-minimal rounded-sm text-[14px] text-foreground/70">
                      {normalizePath(firstChange.path).split('/').pop()}
                    </span>
                  )
                }
              }
              return null
            })()}
          </span>
        )}
        {/* Filename badge for Read tool (no diff stats) */}
        {!isMcpOrApiTool && !isBackgrounded && !diffStats && activity.toolName === 'Read' && typeof activity.toolInput?.file_path === 'string' && (
          <span className="flex items-center gap-1.5 text-[14px] shrink-0">
            <span className="px-1.5 py-0.5 bg-background shadow-minimal rounded-sm text-[14px] text-foreground/70">
              {normalizePath(activity.toolInput.file_path).split('/').pop()}
            </span>
          </span>
        )}
        {/* Error badge for native tools */}
        {!isMcpOrApiTool && activity.status === 'error' && activity.error && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="px-1.5 py-0.5 bg-[color-mix(in_oklab,var(--destructive)_4%,var(--background))] shadow-tinted rounded-sm text-[14px] text-destructive font-medium cursor-default shrink-0"
                style={{ '--shadow-color': 'var(--destructive-rgb)' } as React.CSSProperties}
              >
                {t('common.error')}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[400px]">
              {activity.error}
            </TooltipContent>
          </Tooltip>
        )}
        {/* Native tools: Compound label with description + params (flex-1) */}
        {/* In informative mode, hide inputSummary (command details) - only show description */}
        {!isMcpOrApiTool && !isBackgrounded && (intentOrDescription || (displayMode === 'detailed' && inputSummary)) && (
          <span className={cn("truncate flex-1 min-w-0", onOpenDetails && isComplete && "group-hover/row:underline")}>
            {intentOrDescription && (
              <>
                <span className="opacity-60"> · </span>
                <span>{intentOrDescription}</span>
              </>
            )}
            {displayMode === 'detailed' && inputSummary && (
              <>
                <span className="opacity-60"> · </span>
                <span className="opacity-50">{inputSummary}</span>
              </>
            )}
          </span>
        )}
        {/* Background task info (task/shell ID + elapsed time) */}
        {backgroundInfo && (
          <>
            <span className="opacity-60 shrink-0">·</span>
            <span className="truncate min-w-0 max-w-[300px] text-accent">{backgroundInfo}</span>
          </>
        )}
        {/* No spacer needed - both MCP/API and native tools now have flex-1 on their compound spans */}
        {/* Open details button */}
        {onOpenDetails && isComplete && (
          <div
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation()
              onOpenDetails()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.stopPropagation()
                onOpenDetails()
              }
            }}
            className={cn(
              "p-0.5 rounded-sm opacity-0 group-hover/row:opacity-100 transition-opacity shrink-0",
              "hover:bg-muted/80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            )}
          >
            <ArrowUpRight className={SIZE_CONFIG.iconSize} />
          </div>
        )}
      </div>
    </div>
  )
}

// ============================================================================
// Activity Group Component (for Task subagents)
// ============================================================================

interface ActivityGroupRowProps {
  group: ActivityGroup
  /** Controlled expansion state for activity groups */
  expandedGroups?: Set<string>
  /** Callback when expansion changes */
  onExpandedGroupsChange?: (groups: Set<string>) => void
  /** Callback to open activity details in Monaco */
  onOpenActivityDetails?: (activity: ActivityItem) => void
  /** Animation index for staggered animation */
  animationIndex?: number
  /** Session folder path for stripping from file paths in tool display */
  sessionFolderPath?: string
  /** Display mode: 'detailed' shows all info, 'informative' hides MCP/API names and params */
  displayMode?: 'informative' | 'detailed'
}

/**
 * Renders a Task subagent with its child activities grouped together.
 * Provides visual containment and collapsible children.
 */
function ActivityGroupRow({ group, expandedGroups: externalExpandedGroups, onExpandedGroupsChange, onOpenActivityDetails, animationIndex = 0, sessionFolderPath, displayMode = 'detailed' }: ActivityGroupRowProps) {
  const { t } = useTranslation()
  // Use local state if no controlled state provided
  const [localExpandedGroups, setLocalExpandedGroups] = useState<Set<string>>(new Set())
  const expandedGroups = externalExpandedGroups ?? localExpandedGroups
  const setExpandedGroups = onExpandedGroupsChange ?? setLocalExpandedGroups

  const groupId = group.parent.id
  const isExpanded = expandedGroups.has(groupId)

  const toggleExpanded = useCallback(() => {
    const next = new Set(expandedGroups)
    if (next.has(groupId)) {
      next.delete(groupId)
    } else {
      next.add(groupId)
    }
    setExpandedGroups(next)
  }, [groupId, expandedGroups, setExpandedGroups])

  // POO-533: the delegate parent row. RC-04/RC-05: the head line reads
  // toolInput.title (the short item label), duration/token stats never
  // render (a delegate has no taskOutputData by design), and the parent row
  // gets NO "open details" affordance — the raw tier/model/reason input must
  // not be openable from the step list. Children keep their own rows.
  // POO-536 (r2 定案 W6-a/W7-a): the row form is chevron + status icon +
  // badge + item title, one row per delegation, expandable like any Task
  // group. The badge goes through the display projection — 「子智能体」 for
  // each delegation, 「核对」 for the pre-deliver check row (picked by the
  // projected kind, never from raw tier/model fields).
  const isDelegateGroup = group.parent.toolName === 'delegate' || group.parent.toolName === 'mcp__session__delegate'
  const delegateDisplay = isDelegateGroup ? buildDelegateDisplay(group.parent) : undefined

  const description = isDelegateGroup
    ? delegateDisplay?.title
    : (group.parent.toolInput?.description as string | undefined)
  const subagentType = group.parent.toolInput?.subagent_type as string | undefined
  const isComplete = group.parent.status === 'completed' || group.parent.status === 'error'
  const hasError = group.parent.status === 'error'

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: animationIndex < SIZE_CONFIG.staggeredAnimationLimit ? animationIndex * 0.03 : 0.3 }}
      className="space-y-0.5"
    >
      {/* Task header row - no left padding, chevron aligned with activity row icons */}
      <div
        className={cn(
          "group/row flex items-center gap-2 py-0.5 rounded-md cursor-pointer text-muted-foreground",
          "hover:text-foreground transition-colors",
          SIZE_CONFIG.fontSize
        )}
        onClick={toggleExpanded}
      >
        {/* Chevron for expand/collapse - aligned with activity row icons */}
        <motion.div
          initial={false}
          animate={{ rotate: isExpanded ? 90 : 0 }}
          transition={{ duration: 0.15, ease: 'easeOut' }}
          className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}
        >
          <ChevronRight className={SIZE_CONFIG.iconSize} />
        </motion.div>

        {/* Status icon - aligned with tool call icons */}
        <ActivityStatusIcon status={group.parent.status} toolName={group.parent.toolName} />

        {/* Row badge — same pill as every group row. POO-536 (r2 定案 W7-a):
            a delegate parent row renders the decision badge keys through the
            display projection — 「子智能体」 per delegation, 「核对」 for the
            pre-deliver check row. Other groups keep the subagent_type badge. */}
        <span className="shrink-0 px-1.5 py-0.5 rounded-sm bg-background shadow-minimal text-[14px] font-medium">
          {isDelegateGroup
            ? t(delegateDisplay?.kind === 'pre_deliver_check' ? 'turnCard.delegateVerifyBadge' : 'turnCard.delegateBadge')
            : (subagentType || t('turnCard.taskFallback'))}
        </span>

        {/* Task description or fallback */}
        <span className={cn(
          "truncate",
          hasError && "text-destructive"
        )}>
          {description || t('turnCard.taskFallback')}
        </span>

        {/* Duration and token stats from TaskOutput (only when complete).
            POO-536 VA-05 hard口径: a delegate parent row never renders them,
            even if a taskOutputData shape ever appears on the group. */}
        {isComplete && !isDelegateGroup && group.taskOutputData && (
          <span className="shrink-0 text-muted-foreground/60 tabular-nums">
            {group.taskOutputData.durationMs !== undefined && (
              <span>{formatDuration(group.taskOutputData.durationMs)}</span>
            )}
            {group.taskOutputData.durationMs !== undefined &&
              (group.taskOutputData.inputTokens !== undefined || group.taskOutputData.outputTokens !== undefined) && (
              <span className="mx-1">·</span>
            )}
            {(group.taskOutputData.inputTokens !== undefined || group.taskOutputData.outputTokens !== undefined) && (
              <span>
                {formatTokens((group.taskOutputData.inputTokens || 0) + (group.taskOutputData.outputTokens || 0))} tokens
              </span>
            )}
          </span>
        )}

        {/* Spacer to push details button to right */}
        <span className="flex-1" />

        {/* Open details button for the Task itself — POO-533: a delegate
            parent row never gets one (the raw input carries tier/model/
            reason protocol data; RC-04/RC-05). Child rows keep theirs. */}
        {onOpenActivityDetails && isComplete && !isDelegateGroup && (
          <div
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation()
              onOpenActivityDetails(group.parent)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.stopPropagation()
                onOpenActivityDetails(group.parent)
              }
            }}
            className={cn(
              "p-0.5 rounded-sm opacity-0 group-hover/row:opacity-100 transition-opacity shrink-0",
              "hover:bg-muted/80 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            )}
          >
            <ArrowUpRight className={SIZE_CONFIG.iconSize} />
          </div>
        )}
      </div>

      {/* Children with indentation */}
      <AnimatePresence initial={false}>
        {isExpanded && group.children.length > 0 && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{
              height: { duration: 0.2, ease: [0.4, 0, 0.2, 1] },
              opacity: { duration: 0.15 }
            }}
            className="overflow-hidden"
          >
            <div className="pl-0 space-y-0.5 border-l-2 border-muted ml-[5px]">
              {group.children.map((child, idx) => (
                <motion.div
                  key={child.id}
                  initial={{ opacity: 0, x: -4 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: idx * 0.02 }}
                  className="ml-[-4px]"
                >
                  <ActivityRow
                    activity={child}
                    onOpenDetails={onOpenActivityDetails ? () => onOpenActivityDetails(child) : undefined}
                    isLastChild={idx === group.children.length - 1}
                    sessionFolderPath={sessionFolderPath}
                    displayMode={displayMode}
                  />
                </motion.div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

// ============================================================================
// Streaming Response Preview Component
// ============================================================================

export interface ResponseCardProps {
  /** The content to display (markdown) */
  text: string
  /** Whether the content is still streaming */
  isStreaming: boolean
  /** When streaming started - used for buffering timeout calculation */
  streamStartTime?: number
  /** Callback to open file in editor */
  onOpenFile?: (path: string) => void
  /** Callback to open URL */
  onOpenUrl?: (url: string) => void
  /** POO-172: dedicated channel for assistant-markdown citation sources
   *  (opens in the built-in browser). Falls back to `onOpenUrl`. */
  onOpenSourceUrl?: (url: string) => void
  /** POO-304 (D1): reference-link routing (project files). */
  onProjectFileClick?: OnProjectFileClick
  /** POO-304 (D1): reference-link routing (fact entries). */
  onFactEntryClick?: OnFactEntryClick
  /** Callback to open response in Monaco editor */
  onPopOut?: () => void
  /** Card variant - 'response' for AI messages, 'plan' for plan messages */
  variant?: 'response' | 'plan'
  /** Parent session ID (used to reset local annotation/island UI state on session switches) */
  sessionId?: string
  /** Underlying message ID for annotation actions */
  messageId?: string
  /** Persisted annotations for this response */
  annotations?: AnnotationV1[]
  /** Callback when user accepts the plan (plan variant only) */
  onAccept?: () => void
  /** Callback when user accepts the plan with compaction (compact first, then execute) */
  onAcceptWithCompact?: () => void
  /** POO-567 (Q5-B): 「要改」 — the host focuses the main composer with the
   *  revise lead-in; the card stays awaiting until the user sends. */
  onRevise?: () => void
  /** POO-567 (Q4-A): 「不做了」 — resolvePlanReview discard. */
  onDiscard?: () => void
  /** POO-567: the plan review resolution (absent = awaiting review). */
  planReviewState?: 'superseded' | 'accepted' | 'discarded'
  /** POO-567 (Q6-A): the base mode execution returns to after approval. */
  planApprovedBaseMode?: 'ask' | 'allow-all'
  /** Whether this is the last response in the session (shows Accept Plan button only for last response) */
  isLastResponse?: boolean
  /** Whether to show the Accept Plan button (default: true) */
  showAcceptPlan?: boolean
  /** POO-367 Q1-A: the turn's uploadable files for the footer's「保存到项目
   *  文件」entry (turnSaveToProjectFiles). Undefined → no entry. */
  saveToProjectFiles?: string[]
  /** Compact-footer layout. Hides Copy / Markdown / Branch in the response footer;
   *  keeps the Accept Plan dropdown when a plan is the last response. */
  compactMode?: boolean
  /** Callback to branch the session from this response */
  onBranch?: (options?: { newPanel?: boolean }) => void
  /** Callback to add annotation from selected text */
  onAddAnnotation?: (messageId: string, annotation: AnnotationV1) => void
  /** Callback to remove persisted annotation */
  onRemoveAnnotation?: (messageId: string, annotationId: string) => void
  /** Callback to update persisted annotation */
  onUpdateAnnotation?: (messageId: string, annotationId: string, patch: Partial<AnnotationV1>) => void
  /** Input send key behavior used by follow-up editor */
  sendMessageKey?: 'enter' | 'cmd-enter'
  /** Callback when follow-up is saved via "Save & Send" action */
  onSaveAndSendFollowUp?: (target: { messageId: string; annotationId: string; note: string; selectedText: string }) => void
  /** Whether there are active pending follow-up annotations in the session */
  hasActiveFollowUpAnnotations?: boolean
  /** External request to open a specific annotation in this response */
  openAnnotationRequest?: OpenAnnotationRequest | null
  /** Annotation interaction mode (viewer uses tooltip-only to suppress the island) */
  annotationInteractionMode?: AnnotationInteractionMode
}

interface BranchDropdownProps {
  onBranch: (options?: { newPanel?: boolean }) => void
}

function BranchDropdown({ onBranch }: BranchDropdownProps) {
  const { t } = useTranslation()
  const handleBranchClick = () => {
    onBranch({ newPanel: true })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('chat.branchOptions')}
          title={t('chat.branch')}
          className={cn(
            "p-1 rounded-sm transition-colors select-none",
            "text-muted-foreground hover:text-foreground hover:bg-foreground/5",
            "data-[state=open]:text-foreground data-[state=open]:bg-foreground/5",
            "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          )}
        >
          <GitBranch className={SIZE_CONFIG.iconSize} />
        </button>
      </DropdownMenuTrigger>

      <StyledDropdownMenuContent align="end" minWidth="min-w-64" sideOffset={6}>
        <StyledDropdownMenuItem onClick={handleBranchClick} className="items-start py-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-[14px] leading-tight">{t('chat.branchFromThisMessage')}</span>
            <span className="max-w-[220px] whitespace-normal text-xs leading-tight text-muted-foreground">
              {t('chat.branchFromThisMessageDescription')}
            </span>
          </div>
        </StyledDropdownMenuItem>
      </StyledDropdownMenuContent>
    </DropdownMenu>
  )
}

function clearAnnotationMarks(root: HTMLElement): void {
  const annotatedInlineCodeNodes = root.querySelectorAll<HTMLElement>('code[data-ca-annotation-inline-code="true"]')
  annotatedInlineCodeNodes.forEach((codeNode) => {
    codeNode.removeAttribute('data-ca-annotation-inline-code')
    codeNode.style.backgroundColor = ''
    // POO-417 U3: the shadow suppression rides the attribute (see the marker
    // rules in ../annotations/block-markers.css) — removing the attribute
    // clears it.
  })

  const marks = root.querySelectorAll('span[data-ca-annotation-id]')
  marks.forEach(mark => {
    const parent = mark.parentNode
    if (!parent) return

    const badge = mark.querySelector('[data-ca-annotation-index]')
    if (badge) badge.remove()

    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark)
    parent.normalize()
  })
}

function createAnnotationIndexBadge(index: number): HTMLSpanElement {
  const chip = document.createElement('span')
  chip.setAttribute('data-ca-annotation-index', String(index))
  chip.textContent = String(index)
  chip.style.position = 'absolute'
  chip.style.top = '-7px'
  chip.style.right = '-7px'
  chip.style.minWidth = '16px'
  chip.style.height = '15px'
  chip.style.padding = '0 3px'
  chip.style.borderRadius = '9999px'
  chip.style.backgroundColor = 'var(--info)'
  chip.style.color = 'rgba(15, 23, 42, 0.95)'
  chip.style.fontSize = '10px'
  chip.style.fontWeight = '600'
  chip.style.lineHeight = '15px'
  chip.style.textAlign = 'center'
  chip.classList.add('shadow-tinted')
  chip.style.setProperty('--shadow-color', 'var(--info-rgb)')
  chip.style.pointerEvents = 'none'
  chip.style.userSelect = 'none'
  return chip
}

function applyTextHighlightRange(
  root: HTMLElement,
  range: { start: number; end: number },
  annotation: AnnotationV1,
  annotationIndex?: number,
): void {
  if (range.end <= range.start) return

  // Avoid visually highlighting trailing/leading hard newlines.
  // Those can produce extra apparent blank lines at line boundaries.
  const fullText = getCanonicalText(root)
  let displayStart = range.start
  let displayEnd = range.end
  while (displayStart < displayEnd && /[\n\r]/.test(fullText[displayStart] ?? '')) displayStart += 1
  while (displayEnd > displayStart && /[\n\r]/.test(fullText[displayEnd - 1] ?? '')) displayEnd -= 1
  if (displayEnd <= displayStart) return

  const segments = collectTextSegments(root)
  const createdMarks: HTMLSpanElement[] = []

  for (const segment of segments) {
    if (segment.end <= displayStart || segment.start >= displayEnd) continue

    const localStart = Math.max(displayStart, segment.start) - segment.start
    const localEnd = Math.min(displayEnd, segment.end) - segment.start
    if (localEnd <= localStart) continue

    const source = segment.node
    const after = source.splitText(localEnd)
    const selected = source.splitText(localStart)

    const inlineCodeParent = selected.parentElement?.closest<HTMLElement>('code')
    if (inlineCodeParent) {
      inlineCodeParent.setAttribute('data-ca-annotation-inline-code', 'true')
      inlineCodeParent.style.backgroundColor = annotationColorToCss(annotation.style?.color)
      // POO-417 U3: shadow suppression moved to the renderer's CSS attribute
      // rule — no inline box-shadow here anymore.
    }

    const mark = document.createElement('span')
    mark.setAttribute('data-ca-annotation-id', annotation.id)
    mark.style.backgroundColor = annotationColorToCss(annotation.style?.color)
    mark.style.borderRadius = '0'
    mark.style.padding = '0'
    mark.style.margin = '0'
    mark.style.position = 'relative'
    selected.parentNode?.replaceChild(mark, selected)
    mark.appendChild(selected)
    createdMarks.push(mark)

    // Keep reference alive for TS and clarity
    void after
  }

  if (createdMarks.length > 0) {
    type RowBucket = { top: number; marks: HTMLSpanElement[] }
    const rows: RowBucket[] = []

    for (const mark of createdMarks) {
      const rect = mark.getBoundingClientRect()
      const row = rows.find(candidate => Math.abs(candidate.top - rect.top) <= 2)
      if (row) {
        row.marks.push(mark)
      } else {
        rows.push({ top: rect.top, marks: [mark] })
      }
    }

    for (const row of rows) {
      const rowMarks = row.marks
      const first = rowMarks[0]
      const last = rowMarks[rowMarks.length - 1]
      if (!first || !last) continue

      first.style.borderTopLeftRadius = '6px'
      first.style.borderBottomLeftRadius = '6px'
      last.style.borderTopRightRadius = '6px'
      last.style.borderBottomRightRadius = '6px'
    }
  }

  if (annotationIndex != null && createdMarks.length > 0) {
    // Prefer placing the index badge on non-code marks, then choose the top-right-most
    // mark on the first visible row for stable placement.
    const nonCodeMarks = createdMarks.filter(mark => !mark.closest('code'))
    const badgePool = nonCodeMarks.length > 0 ? nonCodeMarks : createdMarks

    const preferredInitial = badgePool[0]
    if (!preferredInitial) return

    let preferredMark = preferredInitial
    let preferredRect = preferredMark.getBoundingClientRect()

    for (const mark of badgePool.slice(1)) {
      const rect = mark.getBoundingClientRect()
      const isHigherRow = rect.top < preferredRect.top - 1
      const sameRow = Math.abs(rect.top - preferredRect.top) <= 2
      const isMoreRight = rect.right > preferredRect.right

      if (isHigherRow || (sameRow && isMoreRight)) {
        preferredMark = mark
        preferredRect = rect
      }
    }

    preferredMark.appendChild(createAnnotationIndexBadge(annotationIndex))
  }
}

/**
 * ResponseCard - Unified card component for AI responses and plans
 *
 * Variants:
 * - 'response': Buffered streaming response with smart content gating
 * - 'plan': Plan message with header and Accept Plan button
 *
 * Response variant implements smart buffering:
 * - Waits for 40+ words with structure OR
 * - High-confidence patterns (code blocks, headers, lists) with lower threshold OR
 * - Timeout after 2.5 seconds
 *
 * Performance optimization: Uses throttled static snapshots instead of re-rendering
 * on every character. Content updates every 300ms during streaming, avoiding
 * expensive markdown parsing on every delta.
 */
export function ResponseCard({
  text,
  isStreaming,
  streamStartTime,
  onOpenFile,
  onOpenUrl,
  onOpenSourceUrl,
  onProjectFileClick,
  onFactEntryClick,
  onPopOut,
  variant = 'response',
  sessionId,
  messageId,
  annotations,
  onAccept,
  onAcceptWithCompact,
  onRevise,
  onDiscard,
  planReviewState,
  planApprovedBaseMode,
  isLastResponse = true,
  showAcceptPlan = true,
  saveToProjectFiles,
  compactMode = false,
  onBranch,
  onAddAnnotation,
  onRemoveAnnotation,
  onUpdateAnnotation,
  sendMessageKey = 'enter',
  onSaveAndSendFollowUp,
  hasActiveFollowUpAnnotations = false,
  openAnnotationRequest,
  annotationInteractionMode = 'interactive',
}: ResponseCardProps) {
  const { t } = useTranslation()
  // Throttled content for display - updates every CONTENT_THROTTLE_MS during streaming
  const [displayedText, setDisplayedText] = useState(text)
  // performance.now (review L4, same as useThrottledValue): a monotonic clock
  // — Date.now() jumping backward/forward would stretch/shorten the throttle
  // window. Every read below MUST stay on the same clock. The anchor is STATE,
  // not a ref (POO-423 review r1, same fix as useThrottledValue): the
  // render-phase derivation is compared against committed state, and
  // StrictMode's second render pass re-clones state but keeps a ref mutated
  // by the first pass — with a ref anchor the second pass skipped the
  // setState and the leading edge was lost.
  const [lastAppliedAt, setLastAppliedAt] = useState(() => performance.now())
  // POO-423 review r2 (H2): the pending trailing timer must land the LATEST
  // landing, not the one it was armed for — a time-sliced commit can defer the
  // effect cleanup past the timer's expiry, so the PREVIOUS landing's timer
  // can fire after the next landing has already rendered; its closure value
  // would flash the text back one landing for ~CONTENT_THROTTLE_MS. Mirror the
  // prop and the anchor into refs the callback reads at fire time — same
  // pattern as useThrottledValue's latestValueRef (mirroring a prop into a ref
  // is idempotent, so StrictMode's double render cannot desync it). The anchor
  // STATE itself stays the render derivation's comparison source (r1).
  const latestTextRef = useRef(text)
  latestTextRef.current = text
  const lastAppliedAtRef = useRef(lastAppliedAt)
  lastAppliedAtRef.current = lastAppliedAt
  // Copy to clipboard state
  const [copied, setCopied] = useState(false)
  // Fullscreen state
  const [isFullscreen, setIsFullscreen] = useState(false)
  // Pending text selection waiting for explicit follow-up action
  const interaction = useAnnotationInteractionController()
  const {
    state: interactionState,
    setDraft: setFollowUpDraft,
    openFromSelection,
    openFollowUpFromSelection,
    openFromAnnotation,
    requestEdit,
    cancelFollowUp,
    closeAll,
    markSubmitSuccess,
    markDeleteSuccess,
    consumeExternalOpenRequest,
  } = interaction

  const pendingSelection = interactionState.pendingSelection
  const selectionMenuView = interactionState.selectionMenuView
  const followUpDraft = interactionState.followUpDraft
  const followUpMode = interactionState.followUpMode
  const activeAnnotationDetail = interactionState.activeAnnotationDetail

  const [selectionMenuShowNonce, setSelectionMenuShowNonce] = useState(0)
  const [selectionMenuTransitionConfig, setSelectionMenuTransitionConfig] = useState<IslandTransitionConfig>(
    buildAnnotationChipEntryTransition()
  )
  const [annotationOverlay, setAnnotationOverlay] = useState<{ rects: AnnotationOverlayRect[]; chips: AnnotationOverlayChip[] }>({ rects: [], chips: [] })
  const contentLayerRef = useRef<HTMLDivElement>(null)
  const lastPointerRef = useRef<PointerSnapshot | null>(null)
  const dragStartPointerRef = useRef<PointerSnapshot | null>(null)
  const selectionStartedInContentRef = useRef(false)

  const canAnnotate = canAnnotateMessage({
    hasAddAnnotationHandler: !!onAddAnnotation,
    hasMessageId: !!messageId,
    isStreaming,
  })
  const allowAnnotationIsland = annotationInteractionMode === 'interactive'

  const closeSelectionMenu = useCallback(() => {
    closeAll()
  }, [closeAll])

  const isTargetInsideAnnotationIsland = useCallback((target: Node | null): boolean => {
    if (!target) return false
    const element = target instanceof Element ? target : target.parentElement
    if (!element) return false
    return !!element.closest('[data-ca-annotation-island="true"]')
  }, [])

  const triggerSelectionMenuEntryReplay = useCallback(() => {
    setSelectionMenuShowNonce((prev) => prev + 1)
  }, [])

  const activeMenuAnchor = useMemo(() => {
    return getAnnotationInteractionAnchor(interactionState)
  }, [interactionState])

  const selectionMenuSourceKey = useMemo(() => {
    const messageScope = messageId ?? 'no-message'
    return getAnnotationInteractionSourceKey(interactionState, messageScope)
  }, [interactionState, messageId])

  const {
    renderAnchor: selectionMenuRenderAnchor,
    renderSourceKey: selectionMenuRenderSourceKey,
    isVisible: isSelectionMenuVisible,
    openedAtRef: selectionMenuOpenedAtRef,
    handleExitComplete: handleSelectionMenuExitComplete,
    resetPresentation,
  } = useAnnotationIslandPresentation({
    anchor: activeMenuAnchor,
    sourceKey: selectionMenuSourceKey,
  })

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy:', err)
    }
  }, [text])

  const renderedAnnotations = useMemo(() => {
    const persisted = annotations ?? []

    if (!pendingSelection || selectionMenuView !== 'confirm-follow-up' || !messageId) {
      return persisted
    }

    if (hasExistingTextRangeAnnotation(persisted, pendingSelection.start, pendingSelection.end)) {
      return persisted
    }

    return [
      ...persisted,
      createSelectionPreviewAnnotation(messageId, pendingSelection, sessionId ?? ''),
    ]
  }, [annotations, pendingSelection, selectionMenuView, messageId])

  const activeAnnotation = useMemo(() => {
    if (!activeAnnotationDetail) return null
    return (annotations ?? []).find(annotation => annotation.id === activeAnnotationDetail.annotationId) ?? null
  }, [annotations, activeAnnotationDetail])

  useEffect(() => {
    if (!activeAnnotationDetail) return
    if (!activeAnnotation) {
      closeSelectionMenu()
    }
  }, [activeAnnotationDetail, activeAnnotation, closeSelectionMenu])

  // POO-423 review r1: skip the setState when the recomputed geometry is
  // structurally unchanged. The effect's deps include text/displayedText, so
  // it recomputes on EVERY text landing; an unconditional setState of a fresh
  // object forced one extra root commit per landing (measured in the POO-423
  // isolated harness: with the value-compare the landing window holds 1 root
  // commit instead of 2). This removes ONE extra per-landing commit; the
  // real-machine per-landing commit PAIR has its source at the ChatPage layer
  // and is still being hunted separately — this does not fix that pair.
  const lastOverlayRef = useRef<{ rects: AnnotationOverlayRect[]; chips: AnnotationOverlayChip[] }>({ rects: [], chips: [] })
  const applyAnnotationOverlay = (next: { rects: AnnotationOverlayRect[]; chips: AnnotationOverlayChip[] }) => {
    if (isSameAnnotationOverlay(lastOverlayRef.current, next)) return
    lastOverlayRef.current = next
    setAnnotationOverlay(next)
  }

  useEffect(() => {
    const root = contentLayerRef.current
    if (!root) {
      applyAnnotationOverlay({ rects: [], chips: [] })
      return
    }

    const recomputeOverlay = () => {
      clearAnnotationMarks(root)
      clearBlockAnnotationMarkers(root)

      if (!renderedAnnotations.length) {
        applyAnnotationOverlay({ rects: [], chips: [] })
        return
      }

      const geometry = computeAnnotationOverlayGeometry({
        root,
        renderedAnnotations,
        persistedAnnotations: annotations,
      })

      for (const annotation of renderedAnnotations) {
        applyBlockAnnotationMarker(root, annotation)
      }

      applyAnnotationOverlay({ rects: geometry.rects, chips: geometry.chips })

      if (process.env.NODE_ENV !== 'production' && geometry.unresolved.length > 0) {
        console.debug('[annotations] unresolved annotations', {
          count: geometry.unresolved.length,
          ids: geometry.unresolved.map(item => item.annotation.id),
          reasons: geometry.unresolved.map(item => item.reason),
        })
      }
    }

    recomputeOverlay()
    window.addEventListener('resize', recomputeOverlay)
    return () => {
      window.removeEventListener('resize', recomputeOverlay)
    }
  }, [annotations, renderedAnnotations, text, displayedText, isStreaming])

  useEffect(() => {
    if (!canAnnotate) {
      closeSelectionMenu()
    }
  }, [canAnnotate, closeSelectionMenu])

  useEffect(() => {
    // Session switches should fully reset local island UI state to avoid stale
    // "hot" instances suppressing entry animations in the newly focused session.
    closeSelectionMenu()
    resetPresentation()
    dragStartPointerRef.current = null
    lastPointerRef.current = null
  }, [sessionId, closeSelectionMenu, resetPresentation])

  useEffect(() => {
    if (!hasAnnotationInteraction(interactionState) || !isSelectionMenuVisible) return

    const handleSelectionChange = () => {
      if (Date.now() - selectionMenuOpenedAtRef.current < 180) {
        return
      }

      const root = contentLayerRef.current
      if (!root) {
        closeSelectionMenu()
        return
      }

      const selection = window.getSelection()
      // Keep the island open if selection was programmatically cleared by a render update.
      // This happens during streaming/DOM reconciliation and should not dismiss follow-up UI.
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        return
      }

      const range = selection.getRangeAt(0)
      const common = range.commonAncestorContainer
      const commonElement = common.nodeType === Node.ELEMENT_NODE
        ? common as Element
        : common.parentElement

      // Selecting text inside the island (e.g. follow-up textarea) should not close it.
      if (commonElement && isTargetInsideAnnotationIsland(commonElement)) {
        return
      }

      if (!root.contains(common)) {
        closeSelectionMenu()
      }
    }

    document.addEventListener('selectionchange', handleSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange)
    }
  }, [interactionState, isSelectionMenuVisible, closeSelectionMenu, isTargetInsideAnnotationIsland, selectionMenuOpenedAtRef])

  const handleOpenFollowUpView = useCallback(() => {
    if (!pendingSelection) return

    // Native browser selection steals typing focus from the follow-up textarea.
    // Keep semantic selection in pendingSelection and clear only the DOM selection.
    clearDomSelection()
    openFollowUpFromSelection()
  }, [pendingSelection, openFollowUpFromSelection])

  const handleRequestFollowUpEdit = useCallback(() => {
    requestEdit()
  }, [requestEdit])

  const saveFollowUp = useCallback(async (note: string): Promise<{
    messageId: string
    annotationId: string
    note: string
    selectedText: string
  } | null> => {
    const normalizedNote = note.trim()

    if (!messageId) return null

    if (activeAnnotationDetail) {
      if (!onUpdateAnnotation || !activeAnnotation) {
        closeSelectionMenu()
        return null
      }

      const existingOtherBodies = activeAnnotation.body.filter(body => body.type !== 'highlight' && body.type !== 'note')
      const nextBody: AnnotationV1['body'] = [
        { type: 'highlight' },
        ...(normalizedNote.length > 0 ? [{ type: 'note', text: normalizedNote, format: 'plain' } as const] : []),
        ...existingOtherBodies,
      ]

      const nextMeta = { ...(activeAnnotation.meta ?? {}) }
      delete nextMeta.followUp

      try {
        await Promise.resolve(onUpdateAnnotation(messageId, activeAnnotationDetail.annotationId, {
          body: nextBody,
          intent: normalizedNote.length > 0 ? 'comment' : 'highlight',
          updatedAt: Date.now(),
          meta: normalizedNote.length > 0
            ? {
                ...nextMeta,
                followUp: {
                  text: normalizedNote,
                  updatedAt: Date.now(),
                },
              }
            : (Object.keys(nextMeta).length > 0 ? nextMeta : undefined),
        }))
      } catch {
        return null
      }

      markSubmitSuccess()

      if (normalizedNote.length === 0) return null

      return {
        messageId,
        annotationId: activeAnnotationDetail.annotationId,
        note: normalizedNote,
        selectedText: extractAnnotationSelectedText(activeAnnotation, text),
      }
    }

    if (!onAddAnnotation || !pendingSelection) return null

    if (hasExistingTextRangeAnnotation(annotations, pendingSelection.start, pendingSelection.end)) {
      closeSelectionMenu()
      return null
    }

    const annotation = createTextSelectionAnnotation(messageId, pendingSelection, normalizedNote, sessionId ?? '')

    try {
      await Promise.resolve(onAddAnnotation(messageId, annotation))
    } catch {
      return null
    }

    markSubmitSuccess()
    clearDomSelection()

    if (normalizedNote.length === 0) return null

    return {
      messageId,
      annotationId: annotation.id,
      note: normalizedNote,
      selectedText: pendingSelection.selectedText,
    }
  }, [
    messageId,
    activeAnnotationDetail,
    activeAnnotation,
    onUpdateAnnotation,
    onAddAnnotation,
    pendingSelection,
    annotations,
    closeSelectionMenu,
    sessionId,
    markSubmitSuccess,
    text,
  ])

  const handleSubmitFollowUp = useCallback((note: string) => {
    void saveFollowUp(note)
  }, [saveFollowUp])

  const handleSubmitAndSendFollowUp = useCallback((note: string) => {
    void saveFollowUp(note).then((savedFollowUp) => {
      if (!savedFollowUp) return
      onSaveAndSendFollowUp?.(savedFollowUp)
    })
  }, [saveFollowUp, onSaveAndSendFollowUp])

  const handleCancelFollowUp = useAnnotationCancelRestore({
    contentRootRef: contentLayerRef,
    cancelFollowUp,
  })

  const handleOpenAnnotationDetail = useCallback((
    annotationId: string,
    index: number,
    anchorX: number,
    anchorY: number,
    mode: AnnotationIslandMode = 'view'
  ) => {
    if (!allowAnnotationIsland) return

    const annotation = (annotations ?? []).find(item => item.id === annotationId)
    const noteText = annotation ? getAnnotationNoteText(annotation) : ''

    const transition = buildAnnotationChipEntryTransition()

    setSelectionMenuTransitionConfig(transition)
    triggerSelectionMenuEntryReplay()
    openFromAnnotation({ annotationId, index, anchorX, anchorY }, noteText, mode)
  }, [allowAnnotationIsland, annotations, triggerSelectionMenuEntryReplay, openFromAnnotation])

  useEffect(() => {
    if (!allowAnnotationIsland) return

    const contentRect = contentLayerRef.current?.getBoundingClientRect()
    const fallbackAnchor = {
      x: contentRect ? contentRect.left + contentRect.width / 2 : window.innerWidth / 2,
      y: contentRect ? contentRect.top + 20 : Math.max(24, window.innerHeight * 0.2),
    }

    const consumed = consumeExternalOpenRequest(openAnnotationRequest, {
      messageId,
      annotations,
      getNoteText: getAnnotationNoteText,
      fallbackAnchor,
    })

    if (!consumed) return

    setSelectionMenuTransitionConfig(buildAnnotationChipEntryTransition())
    triggerSelectionMenuEntryReplay()
  }, [
    allowAnnotationIsland,
    openAnnotationRequest,
    messageId,
    annotations,
    consumeExternalOpenRequest,
    triggerSelectionMenuEntryReplay,
  ])

  const handleDeleteActiveAnnotation = useCallback(() => {
    if (!onRemoveAnnotation || !messageId || !activeAnnotationDetail) return

    onRemoveAnnotation(messageId, activeAnnotationDetail.annotationId)
    markDeleteSuccess()
  }, [onRemoveAnnotation, messageId, activeAnnotationDetail, markDeleteSuccess])

  const handleSelectionPointerDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    selectionStartedInContentRef.current = true
    const snapshot = {
      x: event.clientX,
      y: event.clientY,
      ts: Date.now(),
    }

    dragStartPointerRef.current = snapshot
    lastPointerRef.current = snapshot
  }, [])

  const showSelectionMenuFromCurrentSelection = useCallback(() => {
    const root = contentLayerRef.current
    if (!root) return

    requestAnimationFrame(() => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        closeSelectionMenu()
        return
      }

      const range = selection.getRangeAt(0)
      if (!root.contains(range.commonAncestorContainer)) {
        closeSelectionMenu()
        return
      }

      const start = resolveNodeOffset(root, range.startContainer, range.startOffset)
      const end = resolveNodeOffset(root, range.endContainer, range.endOffset)
      if (start == null || end == null || end <= start) {
        closeSelectionMenu()
        return
      }

      const selectedText = range.toString()
      if (!selectedText || !/\S/.test(selectedText)) {
        closeSelectionMenu()
        return
      }

      if (hasExistingTextRangeAnnotation(annotations, start, end)) {
        closeSelectionMenu()
        return
      }

      const fullText = getCanonicalText(root)
      const prefix = fullText.slice(Math.max(0, start - ANNOTATION_PREFIX_SUFFIX_WINDOW), start)
      const suffix = fullText.slice(end, end + ANNOTATION_PREFIX_SUFFIX_WINDOW)

      // Prefer fragmented client rects over union bounds for wrapped selections.
      // The union rect often produces an x-axis anchor that feels detached.
      const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
      const pointer = lastPointerRef.current
      const hasRecentPointer = Boolean(pointer && (Date.now() - pointer.ts) <= SELECTION_POINTER_MAX_AGE_MS)
      const pointerX = hasRecentPointer && pointer ? pointer.x : null
      const pointerY = hasRecentPointer && pointer ? pointer.y : null

      let anchorRect: DOMRect
      if (rects.length > 0) {
        if (pointerY != null) {
          const rowCandidates = rects.filter(rect => pointerY >= rect.top && pointerY <= rect.bottom)

          if (rowCandidates.length > 0) {
            if (pointerX != null) {
              const xContaining = rowCandidates.filter(rect => pointerX >= rect.left && pointerX <= rect.right)
              if (xContaining.length > 0) {
                anchorRect = xContaining.reduce((best, rect) => (rect.width > best.width ? rect : best))
              } else {
                anchorRect = rowCandidates.reduce((best, rect) => {
                  const bestDistance = Math.min(Math.abs(pointerX - best.left), Math.abs(pointerX - best.right))
                  const rectDistance = Math.min(Math.abs(pointerX - rect.left), Math.abs(pointerX - rect.right))
                  return rectDistance < bestDistance ? rect : best
                })
              }
            } else {
              anchorRect = rowCandidates.reduce((best, rect) => (rect.width > best.width ? rect : best))
            }
          } else {
            anchorRect = rects.reduce((best, rect) => {
              const bestDistance = Math.abs((best.top + best.bottom) / 2 - pointerY)
              const rectDistance = Math.abs((rect.top + rect.bottom) / 2 - pointerY)
              return rectDistance < bestDistance ? rect : best
            })
          }
        } else {
          anchorRect = rects.reduce((best, rect) => (rect.top < best.top ? rect : best))
        }
      } else {
        anchorRect = range.getBoundingClientRect()
      }

      const anchorRowRects = rects.length > 0
        ? rects.filter(rect => Math.abs(rect.top - anchorRect.top) <= 2)
        : []
      const clampRects = anchorRowRects.length > 0 ? anchorRowRects : (rects.length > 0 ? rects : [anchorRect])

      const selectionMinX = Math.min(...clampRects.map(rect => rect.left))
      const selectionMaxX = Math.max(...clampRects.map(rect => rect.right))

      // Prefer mouse-release position, but clamp to the chosen anchor row so
      // multiline selections stay attached to actual text on that line.
      const anchorX = pointerX != null
        ? clamp(pointerX, selectionMinX, selectionMaxX)
        : (anchorRect.left + (anchorRect.width / 2))
      const anchorY = anchorRect.top - 8

      const transition = buildSelectionEntryTransition(dragStartPointerRef.current, pointer)

      setSelectionMenuTransitionConfig(transition)
      triggerSelectionMenuEntryReplay()
      openFromSelection({
        start,
        end,
        selectedText,
        prefix,
        suffix,
        anchorX,
        anchorY,
      })
      dragStartPointerRef.current = null
    })
  }, [annotations, closeSelectionMenu, triggerSelectionMenuEntryReplay, openFromSelection])

  const handleTextSelection = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!canAnnotate || !onAddAnnotation || !messageId) return
    const root = contentLayerRef.current
    if (!root) return

    if (shouldIgnoreSelectionMouseUpTarget(event.target)) {
      selectionStartedInContentRef.current = false
      return
    }

    // Mouseup location reflects the user's final intent for popup anchoring.
    lastPointerRef.current = {
      x: event.clientX,
      y: event.clientY,
      ts: Date.now(),
    }

    // Block annotation gesture: Shift+click on a block wrapper
    if (event.shiftKey) {
      const targetElement = event.target instanceof Element ? event.target : null
      const blockElement = targetElement?.closest<HTMLElement>('[data-ca-block-path]')
      if (blockElement) {
        const blockPath = blockElement.getAttribute('data-ca-block-path') || ''
        const blockType = blockElement.getAttribute('data-ca-block-type') || 'paragraph'
        const blockId = blockElement.getAttribute('data-ca-block-id') || undefined

        if (blockPath) {
          const alreadyExists = (annotations ?? []).some(annotation => {
            const blockSelector = annotation.target.selectors.find(s => s.type === 'block') as Extract<
              AnnotationV1['target']['selectors'][number],
              { type: 'block' }
            > | undefined
            if (!blockSelector) return false
            if (blockId && blockSelector.blockId) return blockSelector.blockId === blockId
            return blockSelector.path === blockPath
          })

          if (!alreadyExists) {
            const annotation: AnnotationV1 = {
              id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              schemaVersion: 1,
              createdAt: Date.now(),
              intent: 'highlight',
              body: [{ type: 'highlight' }],
              target: {
                source: {
                  sessionId: '',
                  messageId,
                },
                selectors: [
                  {
                    type: 'block',
                    blockType: blockType as Extract<AnnotationV1['target']['selectors'][number], { type: 'block' }>['blockType'],
                    path: blockPath,
                    ...(blockId ? { blockId } : {}),
                  },
                ],
              },
              style: { color: 'yellow' },
            }
            onAddAnnotation(messageId, annotation)
          }
        }
      }
      selectionStartedInContentRef.current = false
      closeSelectionMenu()
      return
    }

    selectionStartedInContentRef.current = false
    showSelectionMenuFromCurrentSelection()
  }, [canAnnotate, onAddAnnotation, messageId, annotations, showSelectionMenuFromCurrentSelection, closeSelectionMenu])

  useEffect(() => {
    if (!canAnnotate || !onAddAnnotation || !messageId) return

    const handleDocumentMouseUp = (event: MouseEvent) => {
      if (!selectionStartedInContentRef.current) return
      selectionStartedInContentRef.current = false

      // Mouseup location reflects the user's final intent for popup anchoring.
      lastPointerRef.current = {
        x: event.clientX,
        y: event.clientY,
        ts: Date.now(),
      }

      const root = contentLayerRef.current
      if (!root) return

      const target = event.target as Node | null
      if (target && root.contains(target)) {
        // In-bounds mouseup is already handled by onMouseUp on the content container.
        return
      }

      showSelectionMenuFromCurrentSelection()
    }

    document.addEventListener('mouseup', handleDocumentMouseUp)
    return () => {
      document.removeEventListener('mouseup', handleDocumentMouseUp)
    }
  }, [canAnnotate, onAddAnnotation, messageId, showSelectionMenuFromCurrentSelection])

  const handleSelectionMenuRequestBack = useCallback((): boolean => {
    if (selectionMenuView !== 'compact') {
      handleCancelFollowUp()
      return true
    }

    return false
  }, [selectionMenuView, handleCancelFollowUp])

  useAnnotationIslandEvents({
    enabled: allowAnnotationIsland && hasAnnotationInteraction(interactionState) && isSelectionMenuVisible,
    openedAtRef: selectionMenuOpenedAtRef,
    isCompactView: selectionMenuView === 'compact',
    isTargetInsideAnnotationIsland,
    onBack: handleSelectionMenuRequestBack,
    onClose: closeSelectionMenu,
  })

  const selectionMenu = allowAnnotationIsland ? (
    <AnnotationIslandMenu
      anchor={selectionMenuRenderAnchor}
      sourceKey={selectionMenuRenderSourceKey}
      replayNonce={selectionMenuShowNonce}
      isVisible={isSelectionMenuVisible}
      activeView={selectionMenuView}
      mode={followUpMode}
      draft={followUpDraft}
      onDraftChange={setFollowUpDraft}
      onOpenFollowUp={handleOpenFollowUpView}
      onCancel={handleCancelFollowUp}
      onRequestBack={handleSelectionMenuRequestBack}
      onRequestEdit={handleRequestFollowUpEdit}
      onSubmit={handleSubmitFollowUp}
      onSubmitAndSend={handleSubmitAndSendFollowUp}
      onDelete={activeAnnotationDetail ? handleDeleteActiveAnnotation : undefined}
      sendMessageKey={sendMessageKey}
      transitionConfig={selectionMenuTransitionConfig}
      onExitComplete={handleSelectionMenuExitComplete}
      usePortal={shouldRenderAnnotationIslandInPortal('turncard')}
    />
  ) : null

  const annotationOverlayLayer = (
    <AnnotationOverlayLayer
      rects={annotationOverlay.rects}
      chips={annotationOverlay.chips}
      annotations={renderedAnnotations}
      getTooltipText={(annotation) => formatAnnotationFollowUpTooltipText(annotation)}
      allowChipOpen={allowAnnotationIsland}
      onChipOpen={({ annotationId, index, anchorX, anchorY, mode }) => {
        handleOpenAnnotationDetail(annotationId, index, anchorX, anchorY, mode)
      }}
    />
  )

  // Throttle content updates during streaming for performance.
  // POO-423: the landing applies its text in the render derivation (the
  // React-sanctioned state-adjustment pattern), not from an effect. Objective
  // facts, measured in the POO-423 isolated harness (happy-dom, react-dom dev
  // build, DevTools-hook commit counter): an effect-applied landing produced
  // a follow-up root commit right after the landing's own, and the
  // layout-effect path produced the nested `priority=1 via flushSyncCallbacks`
  // signature. The stream-end final content and every landing at least
  // CONTENT_THROTTLE_MS apart therefore land in the SAME commit that carried
  // them. (The real-client per-landing commit pair has its source at the
  // ChatPage layer and is tracked separately.)
  if (!isStreaming) {
    // Streaming ended - show final content immediately
    if (displayedText !== text) setDisplayedText(text)
  } else if (displayedText !== text) {
    const now = performance.now()
    const elapsed = now - lastAppliedAt
    if (elapsed >= BUFFER_CONFIG.CONTENT_THROTTLE_MS) {
      // Enough time passed - update immediately (leading edge, same commit)
      setDisplayedText(text)
      setLastAppliedAt(now)
    }
  }
  // The ≤300 ms trailing update is the only self-paced update and is arranged
  // ONLY here, in an effect (a discarded render must not schedule timers).
  // The effect re-runs per landing and re-schedules — the cleanup + reschedule
  // semantics are unchanged. POO-423 review r1: when the derivation above
  // already displayed the incoming landing (`displayedText === text`) there
  // is nothing pending — do NOT arm a timer. A phantom timer no-ops on
  // setDisplayedText but still re-anchors the clock, delaying the next
  // landing by up to CONTENT_THROTTLE_MS (probe: a landing 300–600 ms after a
  // leading edge showed up to 300 ms late).
  // POO-423 review r2 (H1): do NOT bare-return when the flush-time elapsed has
  // already crossed the window either. The render-phase clock read above can
  // straddle anchor+CONTENT_THROTTLE_MS: the landing renders just inside the
  // window while its commit's passive flush lands just after it (time-sliced
  // commit, busy main thread). Base displayed the landing in that flush;
  // bare-returning dropped it until the NEXT landing or stream end. Arm the
  // timer with the delay CLAMPED at 0 — it fires on the next macrotask.
  useEffect(() => {
    if (!isStreaming) return
    if (displayedText === text) return
    const armedAt = lastAppliedAt
    const elapsed = performance.now() - armedAt
    const timeout = setTimeout(() => {
      // r2 (H2): a newer landing may have rendered since this timer was
      // armed (its cleanup deferred by time-slicing). If that landing's
      // leading edge already re-anchored the clock, this stale timer owns
      // nothing — no-op, same semantics as the F2 gate above.
      if (lastAppliedAtRef.current !== armedAt) return
      // Otherwise land the LATEST text via the prop mirror — never the
      // arming-time closure value (that is what reverts new→old for one
      // window when the stale timer survives into the next landing).
      setDisplayedText((current) => {
        // F2 gate, fire-time form: skip when the latest text is on screen.
        if (current === latestTextRef.current) return current
        return latestTextRef.current
      })
      setLastAppliedAt(performance.now())
    }, Math.max(0, BUFFER_CONFIG.CONTENT_THROTTLE_MS - elapsed))
    return () => clearTimeout(timeout)
  }, [text, isStreaming, displayedText, lastAppliedAt])

  // Calculate buffering decision based on current text (not displayed text)
  const bufferDecision = useMemo(() => {
    return shouldShowContent(text, isStreaming, streamStartTime)
  }, [text, isStreaming, streamStartTime])

  const isCompleted = !isStreaming
  const isBuffering = isStreaming && !bufferDecision.shouldShow

  // While buffering, return null - TurnCard will show a subtle indicator instead
  if (isBuffering) {
    return null
  }

  // Completed response or plan - show with max height and footer
  if (isCompleted || variant === 'plan') {
    const isPlan = variant === 'plan'

    return (
      <>
        {/* POO-434 安静纸面：回复白卡 = --surface 白面 + 1px 细边，无阴影。
            复审 L1: rounded-lg（0.5rem）在 renderer 15px 根字号下解析为
            7.5px，与旧 rounded-[8px] 相差 0.5px——本卡刻意沿用 Tailwind
            刻度（不引主题 --radius-*），收敛到刻度就是决定。 */}
        <div className="bg-surface border border-border rounded-lg overflow-hidden relative group">
          {/* Fullscreen button - desktop only; compact mode keeps message chrome minimal */}
          {!compactMode && (
          <button
            onClick={() => setIsFullscreen(true)}
            className={cn(
              "absolute top-2 right-2 p-1 rounded-md transition-all z-10 select-none",
              "opacity-0 group-hover:opacity-100",
              "bg-background shadow-minimal",
              "text-muted-foreground/50 hover:text-foreground",
              "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:opacity-100"
            )}
            title={t('common.viewFullscreen')}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          )}

          {/* Plan header - only shown for plan variant. POO-567 (Q6-A):
              after approval the head flips to the 「已批准 · 按<原档>执行」
              status line (check icon); the exits disappear and the body
              stays readable. */}
          {isPlan && (
            <div
              className={cn(
                "px-4 py-2 border-b border-border/30 flex items-center gap-2 select-none",
                planReviewState === 'accepted'
                  ? "bg-success/[0.04] text-success"
                  : "bg-success/5",
                SIZE_CONFIG.fontSize
              )}
            >
              {planReviewState === 'accepted' ? (
                <>
                  <Check className={cn(SIZE_CONFIG.iconSize, "text-success")} />
                  <span className="font-medium text-success">
                    {t('plan.approvedHeader', { mode: t(`mode.${planApprovedBaseMode ?? 'allow-all'}`) })}
                  </span>
                </>
              ) : (
                <>
                  <ListTodo className={cn(SIZE_CONFIG.iconSize, "text-success")} />
                  <span className="font-medium text-success">{t('overlay.plan')}</span>
                </>
              )}
            </div>
          )}

          {/* Content area - grows naturally; the conversation scroll container is the only scroller */}
          <div
            data-search-root="response"
            onMouseDown={handleSelectionPointerDown}
            onMouseUp={handleTextSelection}
            className="pl-[22px] pr-[16px] py-3 text-sm"
          >
            <div ref={contentLayerRef} className="relative">
              <Markdown
                mode="minimal"
                onUrlClick={onOpenSourceUrl ?? onOpenUrl}
                onFileClick={onOpenFile}
                onProjectFileClick={onProjectFileClick}
                onFactEntryClick={onFactEntryClick}
              >
                {text}
              </Markdown>
              {annotationOverlayLayer}
            </div>
          </div>

          {/* Desktop footer with actions (Copy / Markdown / Accept Plan / Branch).
              Compact mode falls through to the slim Accept-Plan-only footer below. */}
          {!compactMode && (
            <div className={cn(
              "pl-4 pr-2.5 py-2 border-t border-border/30 flex items-center justify-between bg-muted/20",
              SIZE_CONFIG.fontSize
            )}>
              {/* Left side - Copy, View as Markdown, Annotation hint */}
              <div className="flex items-center gap-3">
                <button
                  onClick={handleCopy}
                  className={cn(
                    "turn-action-btn flex items-center gap-1.5 transition-colors select-none",
                    copied ? "text-success" : "text-muted-foreground hover:text-foreground",
                    "focus:outline-none focus-visible:underline"
                  )}
                >
                  {copied ? (
                    <>
                      <Check className={SIZE_CONFIG.iconSize} />
                      <span>{t("common.copied")}</span>
                    </>
                  ) : (
                    <>
                      <Copy className={SIZE_CONFIG.iconSize} />
                      <span>{t("common.copy")}</span>
                    </>
                  )}
                </button>
                {onPopOut && (
                  <button
                    onClick={onPopOut}
                    className={cn(
                      "turn-action-btn flex items-center gap-1.5 transition-colors select-none",
                      "text-muted-foreground hover:text-foreground",
                      "focus:outline-none focus-visible:underline"
                    )}
                  >
                    <FileText className={SIZE_CONFIG.iconSize} />
                    <span>Markdown</span>
                  </button>
                )}
                {/* POO-367 Q1-A: 保存到项目文件 — gated by the host-mounted
                    SaveToProjectContext (renders nothing without it). */}
                {saveToProjectFiles && (
                  <SaveToProjectTurnButton
                    files={saveToProjectFiles}
                    text={text}
                    messageId={messageId}
                  />
                )}
              </div>

              {/* Right side */}
              <div className="flex items-center gap-3">
                {/* POO-567 (Q4-A 主次三出口): footer right = green primary
                    「接受计划」(with the 接受并压缩 dropdown, Q9-A) + outlined
                    「要改」 (Q5-B) + text 「不做了」. Rendered only while the
                    plan is AWAITING review on the last response — a resolved
                    card keeps no exits (Q6-A: the approved card's buttons
                    disappear; superseded/discarded are historical). */}
                {isPlan && showAcceptPlan && onAccept && onAcceptWithCompact && !planReviewState && (
                  <div
                    className={cn(
                      "flex items-center gap-2 transition-all duration-200",
                      isLastResponse
                        ? "opacity-100 translate-x-0"
                        : "opacity-0 translate-x-2 pointer-events-none"
                    )}
                  >
                    <AcceptPlanDropdown
                      onAccept={onAccept}
                      onAcceptWithCompact={onAcceptWithCompact}
                      acceptLabel={hasActiveFollowUpAnnotations ? t('plan.acceptAndSendFollowups') : t('plan.acceptPlan')}
                      acceptOptionLabel={hasActiveFollowUpAnnotations ? t('plan.acceptAndSendFollowups') : t('plan.accept')}
                    />
                    {onRevise && (
                      <button
                        type="button"
                        data-testid="plan-card-revise"
                        onClick={onRevise}
                        className={cn(
                          'h-[28px] px-2.5 text-xs font-medium rounded-md flex items-center transition-all select-none',
                          'border border-foreground/15 text-foreground/80 hover:bg-foreground/5 hover:text-foreground',
                          'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        )}
                      >
                        {t('plan.revise')}
                      </button>
                    )}
                    {onDiscard && (
                      <button
                        type="button"
                        data-testid="plan-card-discard"
                        onClick={onDiscard}
                        className={cn(
                          'h-[28px] px-1.5 text-xs font-medium rounded-md flex items-center transition-all select-none',
                          'text-muted-foreground hover:text-foreground',
                          'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        )}
                      >
                        {t('plan.discard')}
                      </button>
                    )}
                  </div>
                )}
                {onBranch && <BranchDropdown onBranch={onBranch} />}
              </div>
            </div>
          )}

          {/* Compact footer — Accept Plan + the 要改 / 不做了 exits (mobile /
              auto-compact / popover). Uses a bottom-sheet drawer to match the
              CompactPermissionModeSelector / compact drawer selector pattern.
              Guarded by isLastResponse so older plans don't render an empty
              strip with a hidden-but-focusable button. POO-567 review P2-6:
              the two extra exits ride the same callbacks + testids as the
              desktop card — three compact controls still fit the row. */}
          {compactMode && isPlan && showAcceptPlan && isLastResponse && !planReviewState && onAccept && onAcceptWithCompact && (
            <div
              className={cn(
                "pl-3 pr-2 py-1.5 border-t border-border/30 flex items-center justify-end gap-1.5 bg-muted/20",
                SIZE_CONFIG.fontSize
              )}
            >
              {onRevise && (
                <button
                  type="button"
                  data-testid="plan-card-revise"
                  onClick={onRevise}
                  className={cn(
                    'h-[26px] px-2 text-xs font-medium rounded-md flex items-center transition-all select-none',
                    'border border-foreground/15 text-foreground/80 hover:bg-foreground/5 hover:text-foreground',
                    'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  )}
                >
                  {t('plan.revise')}
                </button>
              )}
              {onDiscard && (
                <button
                  type="button"
                  data-testid="plan-card-discard"
                  onClick={onDiscard}
                  className={cn(
                    'h-[26px] px-1.5 text-xs font-medium rounded-md flex items-center transition-all select-none',
                    'text-muted-foreground hover:text-foreground',
                    'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  )}
                >
                  {t('plan.discard')}
                </button>
              )}
              <CompactAcceptPlanDrawer
                onAccept={onAccept}
                onAcceptWithCompact={onAcceptWithCompact}
                acceptLabel={hasActiveFollowUpAnnotations ? t('plan.acceptAndSendFollowups') : t('plan.acceptPlan')}
                acceptOptionLabel={hasActiveFollowUpAnnotations ? t('plan.acceptAndSendFollowups') : t('plan.accept')}
              />
            </div>
          )}
        </div>

        {/* Fullscreen overlay for reading/annotating response and plan content. */}
        <DocumentFormattedMarkdownOverlay
          content={text}
          isOpen={isFullscreen}
          onClose={() => setIsFullscreen(false)}
          variant={isPlan ? 'plan' : undefined}
          onOpenUrl={onOpenSourceUrl ?? onOpenUrl}
          onOpenFile={onOpenFile}
          // POO-304 修复批 P2-5: reference links stay live in the fullscreen
          // document view (same openers as the inline bubble).
          onProjectFileClick={onProjectFileClick}
          onFactEntryClick={onFactEntryClick}
          sessionId={sessionId}
          messageId={messageId}
          annotations={annotations}
          onAddAnnotation={onAddAnnotation}
          onRemoveAnnotation={onRemoveAnnotation}
          onUpdateAnnotation={onUpdateAnnotation}
          sendMessageKey={sendMessageKey}
          openAnnotationRequest={openAnnotationRequest}
          isStreaming={isStreaming}
        />
        {selectionMenu}
      </>
    )
  }

  // Streaming response - show throttled content with spinner
  return (
    <>
      {/* POO-434 安静纸面：流式容器与完成态同面（白面 + 细边，无阴影）。 */}
      <div className="bg-surface border border-border rounded-lg overflow-hidden group">
        {/* Content area - uses displayedText (throttled) for performance */}
        {/* Grows naturally; the conversation scroll container is the only scroller */}
        <div
          data-search-root="response"
          onMouseDown={handleSelectionPointerDown}
          onMouseUp={handleTextSelection}
          className="pl-[22px] pr-4 py-3 text-sm"
        >
          <div ref={contentLayerRef} className="relative">
            {/* POO-421 B3: the streaming body re-parses only when the throttled
                displayedText actually changed — `displayedText` updates at most
                every CONTENT_THROTTLE_MS, so the shallow memo skips the whole
                markdown re-parse for the renders in between. The memo uses the
                DEFAULT shallow comparison (never stale): unstable callbacks
                here would just fall back to the previous per-render parse. */}
            <ShallowMemoMarkdown
              mode="minimal"
              onUrlClick={onOpenSourceUrl ?? onOpenUrl}
              onFileClick={onOpenFile}
              onProjectFileClick={onProjectFileClick}
              onFactEntryClick={onFactEntryClick}
            >
              {displayedText}
            </ShallowMemoMarkdown>
            {annotationOverlayLayer}
          </div>
        </div>

        {/* Desktop streaming footer; compact mode renders nothing here
            (the Accept-Plan footer only applies to completed plans). */}
        {!compactMode && (
          <div className={cn("px-4 py-2 border-t border-border/30 flex items-center bg-muted/20", SIZE_CONFIG.fontSize)}>
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner className={SIZE_CONFIG.spinnerSize} />
              <span>{t('turnCard.streaming')}</span>
            </div>
          </div>
        )}
      </div>
      {selectionMenu}
    </>
  )
}

// ============================================================================
// TodoList Component (for TodoWrite tool visualization)
// ============================================================================

/** Status icon for a todo item - uses purple filled icon for completed */
function TodoStatusIcon({ status }: { status: TodoStatus }) {
  switch (status) {
    case 'pending':
      return <Circle className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-muted-foreground/50")} />
    case 'in_progress':
      return (
        <div className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}>
          <Spinner className={SIZE_CONFIG.spinnerSize} />
        </div>
      )
    case 'completed':
      return <CircleCheck className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-accent")} />
    // POO-481 U7: the「等你确认」state — the accent question mark mirrors the
    // strip's awaiting badge (accent stays a point decoration).
    case 'awaiting_confirmation':
      return <HelpCircle className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-accent")} />
    case 'interrupted':
      return <Ban className={cn(SIZE_CONFIG.iconSize, "shrink-0 text-muted-foreground/50")} />
  }
}

/** Single todo row - styled like ActivityRow */
function TodoRow({ todo }: { todo: TodoItem }) {
  const { t } = useTranslation()
  const displayText = todo.status === 'in_progress' && todo.activeForm
    ? todo.activeForm
    : todo.content

  return (
    <div className={cn(
      "flex items-center gap-2 py-0.5 text-muted-foreground",
      SIZE_CONFIG.fontSize,
      todo.status === 'completed' && "opacity-50"
    )}>
      <TodoStatusIcon status={todo.status} />
      <span className={cn(
        "truncate flex-1",
        todo.status === 'completed' && "line-through"
      )}>
        {displayText}
      </span>
      {/* POO-481 U7: the awaiting step carries the small「等你确认」label
          (same accent family as the strip's awaiting-user badge). */}
      {todo.status === 'awaiting_confirmation' && (
        <span className="shrink-0 rounded-full bg-accent/10 px-1.5 py-0.5 text-[11px] leading-none text-accent">
          {t('turnCard.todoAwaitingConfirmation')}
        </span>
      )}
    </div>
  )
}

interface TodoListProps {
  todos: TodoItem[]
}

/**
 * TodoList - Displays the current state of TodoWrite tool
 * Styled to blend with TurnCard activities
 * Exported so the awaiting-row test can render it in isolation.
 */
export function TodoList({ todos }: TodoListProps) {
  const { t } = useTranslation()
  if (todos.length === 0) return null

  return (
    <div className="pl-4 pr-2 pt-2.5 pb-1.5 space-y-0.5 border-l-2 border-muted ml-[13px]">
      {/* Header */}
      <div className={cn("text-muted-foreground pb-1", SIZE_CONFIG.fontSize)}>
        {t('turnCard.todoList')}
      </div>
      {/* Todo items */}
      {todos.map((todo, index) => (
        <motion.div
          key={`${todo.content}-${index}`}
          initial={{ opacity: 0, x: -8 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ delay: index * 0.03 }}
        >
          <TodoRow todo={todo} />
        </motion.div>
      ))}
    </div>
  )
}

// ============================================================================
// Main Component
// ============================================================================

/**
 * TurnCard - Email-like display for one assistant turn
 *
 * Batches all activities (tools, thinking) into a collapsible section
 * with the final response displayed separately below.
 *
 * Memoized to prevent re-renders of completed turns during session switches.
 * Only complete, non-streaming turns are memoized - active turns always re-render.
 */
export const TurnCard = React.memo(function TurnCard({
  sessionId,
  turnId,
  activities,
  response,
  intent,
  isStreaming,
  isComplete,
  defaultExpanded = false,
  isExpanded: externalIsExpanded,
  onExpandedChange,
  expandedActivityGroups: externalExpandedActivityGroups,
  onExpandedActivityGroupsChange,
  onOpenFile,
  onOpenUrl,
  onOpenSourceUrl,
  onProjectFileClick,
  onFactEntryClick,
  onPopOut,
  onOpenDetails,
  onOpenActivityDetails,
  onOpenMultiFileDiff,
  hasEditOrWriteActivities,
  todos,
  renderActionsMenu,
  onDistillConfirm,
  distillWriteDisabled,
  onLoadRelated,
  onLoadRelatedEntry,
  onOpenProjectAsset,
  onOpenProjectEntry,
  memoryReferences,
  onOpenHistorySession,
  onOpenMemoryEntry,
  onAcceptPlan,
  onAcceptPlanWithCompact,
  onRevisePlan,
  onDiscardPlan,
  planApprovedBaseMode,
  isLastResponse,
  sessionFolderPath,
  displayMode = 'detailed',
  animateResponse = false,
  compactMode = false,
  onBranch,
  onAddAnnotation,
  onRemoveAnnotation,
  onUpdateAnnotation,
  sendMessageKey = 'enter',
  onSaveAndSendFollowUp,
  hasActiveFollowUpAnnotations = false,
  openAnnotationRequest,
  annotationInteractionMode = 'interactive',
  usedSkills,
  onOpenSkill,
  chatTransferProgressByToolUseId,
  chatTransferActions,
}: TurnCardProps) {
  const { t } = useTranslation()
  // Derive the turn phase from props using the state machine.
  // This provides a single source of truth for lifecycle state,
  // replacing the old ad-hoc boolean combinations.
  const turnPhase = useMemo(() => {
    // Construct a minimal turn-like object for deriveTurnPhase
    const turnData: Pick<AssistantTurn, 'isComplete' | 'response' | 'activities'> = {
      isComplete,
      response,
      activities,
    }
    return deriveTurnPhase(turnData as AssistantTurn)
  }, [isComplete, response, activities])

  // Use local state if no controlled state provided
  const [localExpandedTurns, setLocalExpandedTurns] = useState<Set<string>>(() => defaultExpanded ? new Set([turnId]) : new Set())
  const isExpanded = externalIsExpanded ?? localExpandedTurns.has(turnId)

  // Track if user has toggled expansion (skip animation on initial mount)
  const hasUserToggled = useRef(false)

  // Ref for scrollable activities container (to scroll to bottom on expand)
  const activitiesContainerRef = useRef<HTMLDivElement>(null)

  // Track if component has mounted (enable fade-in for new activities after mount)
  const hasMounted = useRef(false)
  useEffect(() => {
    hasMounted.current = true
  }, [])

  const toggleExpanded = useCallback(() => {
    hasUserToggled.current = true
    const newExpanded = !isExpanded
    if (onExpandedChange) {
      onExpandedChange(newExpanded)
    } else {
      setLocalExpandedTurns(prev => {
        const next = new Set(prev)
        if (next.has(turnId)) {
          next.delete(turnId)
        } else {
          next.add(turnId)
        }
        return next
      })
    }
  }, [turnId, isExpanded, onExpandedChange])

  // Scroll to bottom of activities list when user manually expands
  // This shows the most recent step instead of the oldest
  useEffect(() => {
    if (isExpanded && hasUserToggled.current && activitiesContainerRef.current) {
      // Wait for expansion animation to complete (250ms) before scrolling
      const timer = setTimeout(() => {
        activitiesContainerRef.current?.scrollTo({
          top: activitiesContainerRef.current.scrollHeight,
          behavior: 'smooth'
        })
      }, 260)
      return () => clearTimeout(timer)
    }
  }, [isExpanded])

  // Use local state for activity groups if no controlled state provided
  const [localExpandedActivityGroups, setLocalExpandedActivityGroups] = useState<Set<string>>(new Set())
  const expandedActivityGroups = externalExpandedActivityGroups ?? localExpandedActivityGroups
  const handleExpandedActivityGroupsChange = onExpandedActivityGroupsChange ?? setLocalExpandedActivityGroups

  // Check if response is in buffering state
  // No polling needed - parent updates trigger re-evaluation naturally
  const isBuffering = useMemo(
    () => isResponseBuffering(response),
    [response]
  )


  // Compute preview text with cross-fade animation
  const rawPreviewText = useMemo(
    () => getPreviewText(activities, intent, isStreaming, !!response, isComplete),
    [activities, intent, isStreaming, response, isComplete]
  )
  // POO-421 B4 (rule 09): while the turn streams the preview follows the
  // streamed thinking content and used to change on EVERY chunk — each change
  // remounted the crossfade `motion.span` (key={previewText}) and animated it
  // frame by frame. Throttle to at most one change per 500 ms (leading edge,
  // single trailing update with the latest value); the moment streaming ends
  // the final text shows immediately. The crossfade animation itself is
  // untouched.
  const previewText = useThrottledValue(rawPreviewText, isStreaming, PREVIEW_TEXT_THROTTLE_INTERVAL_MS)

  // Sort activities by timestamp for correct chronological order
  // This handles the live streaming case (turn-utils sorts on flush for completed turns)
  const allSortedActivities = useMemo(
    () => [...activities].sort((a, b) => a.timestamp - b.timestamp),
    [activities]
  )

  // Separate plan activities from regular activities
  // Plans are rendered as full ResponseCards, not in the collapsible activities section
  const planActivities = useMemo(
    () => allSortedActivities.filter(a => a.type === 'plan'),
    [allSortedActivities]
  )
  const sortedActivities = useMemo(
    () => allSortedActivities.filter(a => a.type !== 'plan'),
    [allSortedActivities]
  )

  // POO-367 Q1-A: the turn's uploadable files — completed Write/Edit tool
  // results plus the reply's markdown-preview block sources (pure derivation;
  // the footer entry itself renders only when the host mounted the
  // SaveToProjectContext).
  const saveToProjectFiles = useMemo(
    () => turnSaveToProjectFiles(allSortedActivities, response?.text),
    [allSortedActivities, response?.text]
  )

  // Check if we have any Task subagents - if so, use grouped view
  const hasTaskSubagents = useMemo(
    () => sortedActivities.some(a => isParentTaskTool(a.toolName ?? '')),
    [sortedActivities]
  )

  // Group activities by parent Task for better visualization
  // Only group if there are Task subagents, otherwise keep flat for simpler view
  const groupedActivities = useMemo(
    () => hasTaskSubagents ? groupActivitiesByParent(sortedActivities) : null,
    [sortedActivities, hasTaskSubagents]
  )

  // Pre-compute which activities are last children - O(n) instead of O(n²) per-render check
  // Only used for flat view (non-grouped)
  const lastChildSet = useMemo(
    () => !hasTaskSubagents ? computeLastChildSet(sortedActivities) : new Set<string>(),
    [sortedActivities, hasTaskSubagents]
  )

  // POO-372: declarative inline cards (render_ui) split around the final
  // reply — display components go above it, action components (`action-buttons`,
  // `form`) below it; a call's explicit `placement` moves the whole call to
  // that side (see splitGenUiByReply).
  // Same participation rule as before: failed calls are skipped — the model
  // retries and only the successful payload should render.
  const genUiSplits = useMemo(
    () => splitGenUiByReply(sortedActivities),
    [sortedActivities]
  )
  const genUiAbove = genUiSplits.above
  const genUiBelow = genUiSplits.below

  // P0-2 skeleton streaming: while a render_ui call is IN FLIGHT, preview its
  // components as skeleton cards (type + title only — never business data)
  // derived from the throttled tool_input_delta stream. The skeleton
  // disappears when the activity completes (real cards take over above) or
  // fails. Ephemeral by design: the delta buffer lives in the renderer-internal
  // accumulator only, never in message state or persistence.
  const inProgressRenderUiActivities = useMemo(
    () => sortedActivities.filter(
      a => a.type === 'tool' && isRenderUiActivityToolName(a.toolName)
        && (a.status === 'running' || a.status === 'pending')
    ),
    [sortedActivities]
  )
  const inProgressRenderUiToolIds = useMemo(
    () => inProgressRenderUiActivities.map(a => a.toolUseId).filter((id): id is string => !!id),
    [inProgressRenderUiActivities]
  )
  const genuiToolInputPartials = useGenUiToolInputPartials(sessionId)
  const genUiSkeletons = useMemo<Array<GenUiSkeleton & { key: string }>>(() => {
    if (inProgressRenderUiToolIds.length === 0 || !sessionId) return []
    const skeletons: Array<GenUiSkeleton & { key: string }> = []
    for (const toolUseId of inProgressRenderUiToolIds) {
      const partial = genuiToolInputPartials.get(toolUseId)
      if (!partial) continue
      for (const skeleton of extractGenUiSkeletons(partial)) {
        skeletons.push({ ...skeleton, key: `${toolUseId}:${skeleton.type}:${skeleton.title ?? ''}` })
      }
    }
    return skeletons
  }, [inProgressRenderUiToolIds, genuiToolInputPartials, sessionId])

  // Buffer hygiene: when a tracked render_ui call leaves the in-progress set
  // (completed / failed / turn rebuilt), drop its accumulated partial so the
  // ephemeral store never grows unbounded.
  useEffect(() => {
    if (!sessionId) return
    const inProgress = new Set(inProgressRenderUiToolIds)
    for (const toolUseId of getGenUiToolInputPartials(sessionId).keys()) {
      if (!inProgress.has(toolUseId)) clearGenUiToolInputDelta(sessionId, toolUseId)
    }
  }, [sessionId, inProgressRenderUiToolIds])

  // Canvas apps (generate_app): one card per app id across all completed calls
  // in the turn. The card body comes from the tool input; the bundle path and
  // version come from the marker line in the tool result. Calls that failed or
  // produced no parseable marker (older app version) are skipped — except that
  // a missing marker still renders when the result is not an error, so the
  // inline HTML preview survives result-shape drift.
  const genUiAppCalls = useMemo(
    () => mergeGenUiAppCalls(
      sortedActivities
        .filter(a => a.type === 'tool' && a.toolName === 'mcp__session__generate_app' && a.status === 'completed')
        .map((a): GenUiAppCardProps | null => {
          const input = parseGenUiAppInput(a.toolInput)
          if (!input) return null
          const result = parseGenUiAppResult(a.content)
          return {
            appId: result?.appId ?? `unwritten-${a.id}`,
            title: input.title,
            html: input.html,
            indexPath: result?.indexPath,
            version: result?.version,
            // POO-539 (Q13-A): the picked icon rides both save requests so
            // the device-local entry and the space row carry the same tile.
            icon: input.icon,
            sessionId: sessionId ?? null,
          }
        })
        .filter((call): call is GenUiAppCardProps => call !== null)
    ),
    [sortedActivities, sessionId]
  )

  // POO-215 U1: the distillation checklist card — one card per completed
  // project_context_suggest call in the turn. Failed calls and unparseable
  // envelopes render nothing rather than a broken checklist.
  const distillSuggestionGroups = useMemo(
    () => sortedActivities
      .filter(a => a.type === 'tool' && a.status === 'completed' && isDistillCapableActivity(a.toolName, a.content))
      .map(a => ({ key: a.id, suggestions: parseDistillSuggestions(a.content) }))
      .filter((group): group is { key: string; suggestions: DistillSuggestion[] } => group.suggestions !== null),
    [sortedActivities]
  )

  // POO-496 B1: this turn's automations_* tool activities (create / update /
  // set_enabled), in call order. They render as task pills OUTSIDE the
  // collapsible activities section (spec §3 第 3、4 步: the pill hangs in the
  // conversation flow while the first run is going and after it lands — the
  // collapsed 「步骤」 group must not hide it). The expanded activity list
  // renders the same calls as generic tool rows (the ActivityRow pill
  // special-case was removed), so each pill exists exactly once.
  const automationPillActivities = useMemo(
    () => sortedActivities.filter(a => a.type === 'tool' && isProjectAutomationsActivityToolName(a.toolName)),
    [sortedActivities]
  )

  // POO-261 C7/D12 「参考了」: merge the PC_REFS_V1 trailing lines of this
  // turn's completed search/read tool messages. Empty (no references) → the
  // row renders nothing.
  const projectRefs = useMemo(
    () => parseProjectRefs(sortedActivities),
    [sortedActivities]
  )

  // POO-260 U-C12 「参考了 N 条记忆」: the injected set (stamped on the
  // turn's final assistant message by the server — takeMemoryReferencesForTurn)
  // unions the memory_search tool hits parsed from this turn's completed tool
  // messages (parseMemoryRefs — PC_REFS_V1 discipline). Empty → no row.
  const memoryRefs = useMemo(
    () => parseMemoryRefs(sortedActivities, memoryReferences),
    [sortedActivities, memoryReferences]
  )

  // Don't render if nothing to show and turn is complete
  if (activities.length === 0 && !response && isComplete) {
    return null
  }

  // Don't render turns that were interrupted before any meaningful work happened.
  // Hide the turn if:
  // - All tool activities are errors (nothing completed successfully)
  // - Any intermediate activities have no meaningful content (empty or just whitespace)
  // - No response text to show
  // - No plan activities
  // The "Response interrupted" info banner alone is sufficient feedback.
  // POO-533 (M11): the judgment reads TOP-LEVEL activities only — a
  // delegate brain's sub-activity failures must not hide the whole card when
  // the parent row itself succeeded.
  const hasNoMeaningfulWork = activities.length > 0
    && topLevelActivities(activities).every(a => {
      // Tool activities must be errors (interrupted/failed)
      if (a.type === 'tool') return a.status === 'error'
      // Intermediate activities must have no meaningful content
      if (a.type === 'intermediate') return !a.content?.trim()
      // Plan activities are meaningful work
      if (a.type === 'plan') return false
      // Other activity types - consider as no meaningful work
      return true
    })
    && !response
  if (hasNoMeaningfulWork) {
    return null
  }

  // Only count non-plan activities for the collapsible section
  const hasActivities = sortedActivities.length > 0

  // Determine if thinking indicator should show using the phase-based state machine.
  // This properly handles the "gap" state (awaiting) between tool completion and next action,
  // which was previously causing the turn card to "disappear".
  const isThinking = shouldShowThinkingIndicator(turnPhase, isBuffering)

  return (
    <div className="space-y-1">
      {/* Activity Section - excluded from search highlighting (matches ripgrep behavior) */}
      {hasActivities && (
        <div className="group select-none" data-search-exclude="true">
          {/* Collapsed Header / Toggle */}
          <button
            onClick={toggleExpanded}
            className={cn(
              "flex items-center gap-2 w-full pl-2.5 pr-1.5 py-1.5 rounded-lg text-left",
              SIZE_CONFIG.fontSize,
              "text-muted-foreground",
              "hover:bg-muted/50 transition-colors",
              "focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            )}
          >
            {/* Chevron with rotation animation - aligned with activity row icons */}
            <motion.div
              initial={false}
              animate={{ rotate: isExpanded ? 90 : 0 }}
              transition={{ duration: 0.15, ease: 'easeOut' }}
              className={cn(SIZE_CONFIG.iconSize, "flex items-center justify-center shrink-0")}
            >
              <ChevronRight className={SIZE_CONFIG.iconSize} />
            </motion.div>

            {/* Step count badge — POO-533 (M11): TOP-LEVEL steps only; a
                delegation counts as exactly one step (W6 定案). */}
            <span className="-ml-0.5 shrink-0 px-1.5 py-0.5 rounded-sm bg-background shadow-minimal text-[14px] font-medium tabular-nums">
              {countTopLevelActivities(activities)}
            </span>

            {/* Preview text with crossfade + inline failure count */}
            <span className="relative flex-1 min-w-0 h-5 flex items-center">
              <AnimatePresence initial={false}>
                <motion.span
                  key={previewText}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="absolute inset-0 truncate"
                >
                  {previewText}
                </motion.span>
              </AnimatePresence>
            </span>

            {/* Turn actions menu - use platform override or default */}
            {renderActionsMenu ? renderActionsMenu() : (
              <TurnCardActionsMenu
                onOpenDetails={onOpenDetails}
                onOpenMultiFileDiff={onOpenMultiFileDiff}
                hasEditOrWriteActivities={hasEditOrWriteActivities}
              />
            )}
          </button>

          {/* Expanded Activity List */}
          <AnimatePresence initial={false}>
            {isExpanded && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{
                  height: { duration: 0.25, ease: [0.4, 0, 0.2, 1] },
                  opacity: { duration: 0.15 }
                }}
                className="overflow-hidden"
              >
                {/* Scrollable container when many activities - subtle background for scroll context */}
                {/* ml-[15px] positions the border-l under the chevron */}
                <div
                  ref={activitiesContainerRef}
                  className={cn(
                    "pl-4 pr-2 py-0 space-y-0.5 border-l-2 border-muted ml-[13px]",
                    sortedActivities.length > SIZE_CONFIG.maxVisibleActivities && "rounded-r-md overflow-y-auto scrollbar-hover py-1.5"
                  )}
                  style={{
                    maxHeight: sortedActivities.length > SIZE_CONFIG.maxVisibleActivities
                      ? SIZE_CONFIG.maxVisibleActivities * SIZE_CONFIG.activityRowHeight
                      : undefined
                  }}
                >
                  <AnimatePresence mode="sync">
                  {/* Grouped view for Task subagents */}
                  {groupedActivities ? (
                    groupedActivities.map((item, index) => (
                      isActivityGroup(item) ? (
                        <ActivityGroupRow
                          key={item.parent.id}
                          group={item}
                          expandedGroups={expandedActivityGroups}
                          onExpandedGroupsChange={handleExpandedActivityGroupsChange}
                          onOpenActivityDetails={onOpenActivityDetails}
                          animationIndex={index}
                          sessionFolderPath={sessionFolderPath}
                          displayMode={displayMode}
                        />
                      ) : (
                        <motion.div
                          key={item.id}
                          initial={
                            hasUserToggled.current || hasMounted.current
                              ? { opacity: 0, x: -8 }
                              : false
                          }
                          animate={{ opacity: 1, x: 0 }}
                          transition={{ delay: hasUserToggled.current ? (index < SIZE_CONFIG.staggeredAnimationLimit ? index * 0.03 : SIZE_CONFIG.staggeredAnimationLimit * 0.03) : 0 }}
                        >
                          <ActivityRow
                            activity={item}
                            onOpenDetails={onOpenActivityDetails ? () => onOpenActivityDetails(item) : undefined}
                            sessionFolderPath={sessionFolderPath}
                            displayMode={displayMode}
                          />
                        </motion.div>
                      )
                    ))
                  ) : (
                    /* Flat view for simple tool calls */
                    sortedActivities.map((activity, index) => (
                      <motion.div
                        key={activity.id}
                        initial={
                          hasUserToggled.current || hasMounted.current
                            ? { opacity: 0, x: -8 }
                            : false
                        }
                        animate={{ opacity: 1, x: 0 }}
                        // Only animate on user toggle, not initial mount
                        transition={{ delay: hasUserToggled.current ? (index < SIZE_CONFIG.staggeredAnimationLimit ? index * 0.03 : SIZE_CONFIG.staggeredAnimationLimit * 0.03) : 0 }}
                      >
                        <ActivityRow
                          activity={activity}
                          onOpenDetails={onOpenActivityDetails ? () => onOpenActivityDetails(activity) : undefined}
                          isLastChild={lastChildSet.has(activity.id)}
                          sessionFolderPath={sessionFolderPath}
                          displayMode={displayMode}
                        />
                      </motion.div>
                    ))
                  )}
                  {/* Thinking/Buffering indicator - shown while waiting for response */}
                  {isThinking && !animateResponse && (
                    <motion.div
                      key="thinking"
                      initial={{ opacity: 0, x: -8 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{
                        delay: Math.min(sortedActivities.length, SIZE_CONFIG.staggeredAnimationLimit) * 0.03,
                        duration: 0.3,
                        ease: "easeOut"
                      }}
                      className={cn("flex items-center gap-2 py-0.5 text-muted-foreground/70", SIZE_CONFIG.fontSize)}
                    >
                      <Spinner className={SIZE_CONFIG.spinnerSize} />
                      <span>{isBuffering ? t('turnCard.preparingResponse') : t('chat.processing.thinking')}</span>
                    </motion.div>
                  )}
                  </AnimatePresence>
                </div>
                {/* TodoList - inside expanded section */}
                {todos && todos.length > 0 && (
                  <TodoList todos={todos} />
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* POO-293: the「已使用技能 · 名称」line — under the steps block, above
          the response / inline cards. Not rendered when the turn used no
          skills (the grouping omits `usedSkills` then). */}
      <UsedSkillsRow skills={usedSkills} onOpenSkill={onOpenSkill} />

      {/* POO-496 B1: the automations_* task pills — visible without expanding
          activities (spec §3): one row per automations_* call in the turn,
          in call order, under the steps block above the response. Padding and
          font size mirror the step toggle row (SIZE_CONFIG literals, same
          convention as UsedSkillsRow). */}
      {automationPillActivities.map(activity => (
        <div
          key={activity.id}
          data-testid="automation-pill-row"
          data-search-exclude="true"
          className="flex items-center gap-2 w-full pl-2.5 pr-1.5 py-1 text-[14px] text-muted-foreground select-none"
        >
          <ProjectAutomationPill
            toolName={activity.toolName}
            toolInput={activity.toolInput}
            content={activity.content}
            error={activity.error}
            status={activity.status}
          />
        </div>
      ))}

      {/* POO-372: declarative inline cards (render_ui) that belong ABOVE the
          reply — the display side of the split (data cards, or a call placed
          'before-reply'). The action side and the other card kinds render
          after the reply, in the card area below it. */}
      {genUiAbove.length > 0 && (
        <GenUICard components={genUiAbove} sessionId={sessionId} className="mt-2" />
      )}

      {/* Standalone thinking indicator - when no activities but still working */}
      {!hasActivities && isThinking && !animateResponse && (
        <div className={cn("flex items-center gap-2 px-3 py-1.5 text-muted-foreground", SIZE_CONFIG.fontSize)}>
          <Spinner className={SIZE_CONFIG.spinnerSize} />
          <span>{isBuffering ? t('turnCard.preparingResponse') : t('chat.processing.thinking')}</span>
        </div>
      )}

      {/* Plan Activities - rendered as full ResponseCards, time-sorted with other activities */}
      {planActivities.map((planActivity, index) => (
        <div key={planActivity.id} className={cn("select-text", (hasActivities || index > 0) && "mt-2")}>
          <ResponseCard
            text={planActivity.content || ''}
            isStreaming={false}
            sessionId={sessionId}
            onOpenFile={onOpenFile}
            onOpenUrl={onOpenUrl}
            onOpenSourceUrl={onOpenSourceUrl}
            onProjectFileClick={onProjectFileClick}
            onFactEntryClick={onFactEntryClick}
            onPopOut={onPopOut ? () => onPopOut(planActivity.content || '') : undefined}
            variant="plan"
            messageId={planActivity.messageId}
            annotations={planActivity.annotations}
            onAddAnnotation={onAddAnnotation}
            onRemoveAnnotation={onRemoveAnnotation}
            onUpdateAnnotation={onUpdateAnnotation}
            onSaveAndSendFollowUp={onSaveAndSendFollowUp}
            onAccept={onAcceptPlan}
            onAcceptWithCompact={onAcceptPlanWithCompact}
            onRevise={onRevisePlan ? () => onRevisePlan(planActivity.planPath, planActivity.messageId) : undefined}
            onDiscard={onDiscardPlan ? () => onDiscardPlan(planActivity.planPath, planActivity.messageId) : undefined}
            planReviewState={planActivity.planReviewState}
            // POO-567 review P2-1: the recorded accept-time base mode wins —
            // the caller's current-mode prop is only the pre-stamp fallback.
            planApprovedBaseMode={planActivity.planApprovedBaseMode ?? planApprovedBaseMode}
            isLastResponse={isLastResponse && index === planActivities.length - 1}
            compactMode={compactMode}
            onBranch={onBranch ? (options?: { newPanel?: boolean }) => onBranch(planActivity.messageId ?? planActivity.id, options) : undefined}
            sendMessageKey={sendMessageKey}
            hasActiveFollowUpAnnotations={hasActiveFollowUpAnnotations}
            openAnnotationRequest={openAnnotationRequest}
            annotationInteractionMode={annotationInteractionMode}
          />
        </div>
      ))}

      {/* Response Section - only shown when not buffering */}
      {/* Animated version for playground demos */}
      {animateResponse && (
        <AnimatePresence>
          {response && !isBuffering && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: "easeOut" }}
              className={cn("select-text", hasActivities && "mt-2")}
            >
              <ResponseCard
                text={response.text}
                isStreaming={response.isStreaming}
                streamStartTime={response.streamStartTime}
                sessionId={sessionId}
                onOpenFile={onOpenFile}
                onOpenUrl={onOpenUrl}
                onOpenSourceUrl={onOpenSourceUrl}
                onProjectFileClick={onProjectFileClick}
                onFactEntryClick={onFactEntryClick}
                onPopOut={onPopOut ? () => onPopOut(response.text) : undefined}
                variant={response.isPlan ? 'plan' : 'response'}
                messageId={response.messageId}
                annotations={response.annotations}
                onAddAnnotation={onAddAnnotation}
                onRemoveAnnotation={onRemoveAnnotation}
                onUpdateAnnotation={onUpdateAnnotation}
                onSaveAndSendFollowUp={onSaveAndSendFollowUp}
                onAccept={onAcceptPlan}
                onAcceptWithCompact={onAcceptPlanWithCompact}
                onRevise={onRevisePlan && response.isPlan ? () => onRevisePlan(undefined, response.messageId) : undefined}
                onDiscard={onDiscardPlan && response.isPlan ? () => onDiscardPlan(undefined, response.messageId) : undefined}
                planReviewState={response.isPlan ? response.planReviewState : undefined}
                planApprovedBaseMode={response.planApprovedBaseMode ?? planApprovedBaseMode}
                isLastResponse={isLastResponse}
                compactMode={compactMode}
                onBranch={onBranch && response.messageId ? (options?: { newPanel?: boolean }) => onBranch(response.messageId!, options) : undefined}
                sendMessageKey={sendMessageKey}
                hasActiveFollowUpAnnotations={hasActiveFollowUpAnnotations}
                openAnnotationRequest={openAnnotationRequest}
                annotationInteractionMode={annotationInteractionMode}
              />
            </motion.div>
          )}
        </AnimatePresence>
      )}
      {/* Non-animated version for regular app use */}
      {!animateResponse && response && !isBuffering && (
        <div className={cn("select-text", hasActivities && "mt-2")}>
          <ResponseCard
            text={response.text}
            isStreaming={response.isStreaming}
            streamStartTime={response.streamStartTime}
            sessionId={sessionId}
            onOpenFile={onOpenFile}
            onOpenUrl={onOpenUrl}
            onOpenSourceUrl={onOpenSourceUrl}
            onProjectFileClick={onProjectFileClick}
            onFactEntryClick={onFactEntryClick}
            onPopOut={onPopOut ? () => onPopOut(response.text) : undefined}
            variant={response.isPlan ? 'plan' : 'response'}
            messageId={response.messageId}
            annotations={response.annotations}
            onAddAnnotation={onAddAnnotation}
            onRemoveAnnotation={onRemoveAnnotation}
            onUpdateAnnotation={onUpdateAnnotation}
            onSaveAndSendFollowUp={onSaveAndSendFollowUp}
            onAccept={onAcceptPlan}
            onAcceptWithCompact={onAcceptPlanWithCompact}
            onRevise={onRevisePlan && response.isPlan ? () => onRevisePlan(undefined, response.messageId) : undefined}
            onDiscard={onDiscardPlan && response.isPlan ? () => onDiscardPlan(undefined, response.messageId) : undefined}
            planReviewState={response.isPlan ? response.planReviewState : undefined}
            planApprovedBaseMode={planApprovedBaseMode}
            isLastResponse={isLastResponse}
            saveToProjectFiles={saveToProjectFiles}
            compactMode={compactMode}
            onBranch={onBranch && response.messageId ? (options?: { newPanel?: boolean }) => onBranch(response.messageId!, options) : undefined}
            sendMessageKey={sendMessageKey}
            hasActiveFollowUpAnnotations={hasActiveFollowUpAnnotations}
            openAnnotationRequest={openAnnotationRequest}
            annotationInteractionMode={annotationInteractionMode}
          />
        </div>
      )}

      {/* POO-372: the after-reply card area — everything that reads as
          "act on this once you've read the answer" sits below the response,
          in the same order the cards used to sit above it: render_ui cards
          (the action side of the split) → generation skeletons → canvas app
          cards → distillation suggestion cards. */}
      {genUiBelow.length > 0 && (
        <GenUICard components={genUiBelow} sessionId={sessionId} className="mt-2" />
      )}

      {/* P0-2 render_ui skeleton previews - in-flight calls only (type+title, no data) */}
      {genUiSkeletons.length > 0 && (
        <div className="mt-2 flex flex-col gap-2" data-testid="genui-skeletons" data-search-exclude="true">
          {genUiSkeletons.map(skeleton => (
            <div
              key={skeleton.key}
              className="rounded-lg border bg-muted/10 px-3 py-2.5 flex items-center gap-2"
            >
              <Spinner className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
              <span className="text-[14px] text-muted-foreground truncate">
                {skeleton.title
                  ? i18n.t('genui.skeleton.buildingNamed', {
                      name: skeletonTypeDisplayName(skeleton.type),
                      title: skeleton.title,
                    })
                  : i18n.t('genui.skeleton.building', { name: skeletonTypeDisplayName(skeleton.type) })}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Canvas app cards (generate_app) - sandboxed webview per generated app */}
      {genUiAppCalls.length > 0 && genUiAppCalls.map(call => (
        <GenUiAppCard
          key={call.appId}
          appId={call.appId}
          title={call.title}
          html={call.html}
          indexPath={call.indexPath}
          version={call.version}
          icon={call.icon}
          sessionId={call.sessionId}
          className="mt-2"
        />
      ))}

      {/* POO-215 U1: distillation checklist cards - visible without expanding
          activities; the deposit round-trip rides onDistillConfirm, the
          open-time related precheck rides onLoadRelated/onLoadRelatedEntry. */}
      {distillSuggestionGroups.map(group => (
        <DistillSuggestionCard
          key={group.key}
          suggestions={group.suggestions}
          onConfirm={onDistillConfirm}
          writeDisabled={distillWriteDisabled}
          onLoadRelated={onLoadRelated}
          onLoadRelatedEntry={onLoadRelatedEntry}
        />
      ))}

      {/* POO-261 C7/D12: 「参考了 N 项」 — collapsed by default, rides the
          answer; POO-304 U3 (D12): the host callbacks PREVIEW in the sidebar
          (the item rides so refVersion + title reach the openFile ref). Empty
          refs render nothing. */}
      {projectRefs.count > 0 && (
        <ProjectReferencesRow
          items={projectRefs.items}
          onOpenAsset={(assetId, item) => onOpenProjectAsset?.(assetId, item)}
          onOpenEntry={(entryId, item) => onOpenProjectEntry?.(entryId, item)}
        />
      )}

      {/* POO-260 U-C6/U-C12 先位: 「参考了 N 条记忆」— the memory reference
          row rides the SAME slot family right after the project refs row.
          Empty (no injected ∪ tool-hit items this turn) renders nothing. */}
      <MemoryReferencesLine
        items={memoryRefs}
        onOpenMemoryEntry={onOpenMemoryEntry}
        onOpenHistorySession={onOpenHistorySession}
      />

      {/* POO-331 S5 (D7) + POO-332 T5: the chat-side transfer result rows —
          the app-decision lifecycle rides the install/upload tool messages'
          CHAT_TRANSFER_RESULT_V1 marker lines, re-derived from the message
          result on every「落定」rewrite. Same slot as the 「参考了 N 项」
          row; a turn with no response body keeps the row under the activity
          bar. Skill installs' done renders nothing (定案题1-B); uploads render
          their「已传 N 项」line. Live progress overlays executing rows. */}
      <ChatTransferRows
        activities={sortedActivities}
        progressByToolUseId={chatTransferProgressByToolUseId}
        actions={chatTransferActions}
      />
    </div>
  )
}, (prev, next) => {
  // Conservative memoization: only skip re-render for completed, non-streaming turns
  // Active turns (streaming or incomplete) always re-render to show updates

  // Always re-render streaming turns
  if (prev.isStreaming || next.isStreaming) return false

  // Always re-render incomplete turns
  if (!prev.isComplete || !next.isComplete) return false

  // Re-render if expansion state changed
  if (prev.isExpanded !== next.isExpanded) return false
  if (prev.expandedActivityGroups !== next.expandedActivityGroups) return false

  // Re-render if isLastResponse changed (for Accept Plan button visibility)
  if (prev.isLastResponse !== next.isLastResponse) return false

  // Re-render if displayMode changed
  if (prev.displayMode !== next.displayMode) return false

  // Re-render if compactMode changed (affects ResponseCard footer rendering)
  if (prev.compactMode !== next.compactMode) return false

  // Re-render if annotation interaction mode changed (interactive vs tooltip-only)
  if (prev.annotationInteractionMode !== next.annotationInteractionMode) return false

  // Re-render if activities changed (important for playground/testing scenarios)
  if (prev.activities !== next.activities) return false

  // Re-render when response object changes (e.g., annotation updates)
  if (prev.response !== next.response) return false

  // Re-render when external annotation-open requests change
  if (prev.openAnnotationRequest !== next.openAnnotationRequest) return false

  // Re-render when active follow-up annotation state changes (plan CTA label)
  if (prev.hasActiveFollowUpAnnotations !== next.hasActiveFollowUpAnnotations) return false

  // Re-render when a callback changed — e.g. POO-172 swaps in the dedicated
  // citation-source channel after mount; a cached card would keep the old one.
  if (prev.onOpenSourceUrl !== next.onOpenSourceUrl) return false

  // POO-261 C7: the 「参考了」 jump callbacks swap in when a project session
  // binds late — same stale-callback hazard as onOpenSourceUrl.
  if (prev.onOpenProjectAsset !== next.onOpenProjectAsset) return false
  if (prev.onOpenProjectEntry !== next.onOpenProjectEntry) return false
  if (prev.memoryReferences !== next.memoryReferences) return false
  if (prev.onOpenHistorySession !== next.onOpenHistorySession) return false
  if (prev.onOpenMemoryEntry !== next.onOpenMemoryEntry) return false

  // POO-416 review fix 2: once a completed card truly skips a render, every
  // prop outside this comparator stays frozen at its LAST rendered value.
  // The checks below cover the props that arrive late or flip while the
  // card is complete — all cheap identity/primitive comparisons:
  // - distillWriteDisabled: the POO-358 capability verdict lands after
  //   mount; a frozen card would keep a historical distill card writable
  //   (rule 16 violation) when the verdict says otherwise.
  // - onDistillConfirm / onLoadRelated / onLoadRelatedEntry: a late project
  //   binding swaps `undefined` for the host callbacks (ref-stable
  //   identities inside useDistillEntries, so these only flip on the
  //   binding itself).
  // - sendMessageKey: the follow-up editor preference loads after mount;
  //   a card mounted before the load kept the 'enter' default forever.
  // - onBranch: the ChatDisplay handler reads state through a ref and keeps
  //   a stable identity, so this only fires when the call-site
  //   supportsBranching gate flips (branch affordance appears/disappears).
  if (prev.distillWriteDisabled !== next.distillWriteDisabled) return false
  if (prev.onDistillConfirm !== next.onDistillConfirm) return false
  if (prev.onLoadRelated !== next.onLoadRelated) return false
  if (prev.onLoadRelatedEntry !== next.onLoadRelatedEntry) return false
  if (prev.sendMessageKey !== next.sendMessageKey) return false
  if (prev.onBranch !== next.onBranch) return false

  // POO-331 S5 (D7 #3/#5): the transfer result row re-derives from the
  // transfer tool messages' RESULT — the「落定」rewrite re-delivers
  // `tool_result` for the SAME message id, and awaiting_user→executing is
  // the pending→executing flip of that message. Compare the transfer tools'
  // result content and status explicitly so a rewritten marker re-renders
  // the row even when the activities array identity is preserved.
  if (chatTransferMemoSignature(prev.activities) !== chatTransferMemoSignature(next.activities)) return false

  // POO-332 T5 (D7 #5): the live progress snapshots overlay the executing
  // upload rows. Compare ONLY this turn's transfer toolUseIds' entries — a
  // progress tick elsewhere in the transcript never re-renders this card,
  // while the ticking row still re-renders (same-session jobs are unique,
  // so the join is unambiguous).
  if (prev.chatTransferProgressByToolUseId !== next.chatTransferProgressByToolUseId) {
    const prevProgress = prev.chatTransferProgressByToolUseId
    const nextProgress = next.chatTransferProgressByToolUseId
    const toolUseIds = chatTransferToolUseIdsOf(next.activities)
    for (const toolUseId of toolUseIds) {
      if (prevProgress?.get(toolUseId) !== nextProgress?.get(toolUseId)) return false
    }
  }
  if (prev.chatTransferActions !== next.chatTransferActions) return false

  // For complete, non-streaming turns: skip re-render only when both
  // session and turn identities match. Prevents stale local UI state from
  // leaking across session switches that may reuse turn IDs/components.
  return prev.sessionId === next.sessionId && prev.turnId === next.turnId
})
