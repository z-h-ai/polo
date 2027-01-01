/**
 * Chat component exports for @polo-ai/ui
 */

// Turn utilities (pure functions, no React)
export * from './turn-utils'
export * from './follow-up-helpers'

// Components
export { TurnCard, ResponseCard, SIZE_CONFIG, ActivityStatusIcon, type TurnCardProps, type ResponseCardProps, type ActivityItem, type ActivityStatus, type ResponseContent, type TodoItem } from './TurnCard'
// POO-260 U-C6/U-C12 先位: the memory notice + references rows.
export { MemoryNoticeLine, type MemoryNoticeLineProps } from './MemoryNoticeLine'
export { MemoryReferencesLine, type MemoryReferenceItem, type MemoryReferencesLineProps } from './MemoryReferencesLine'
export { InlineExecution, mapToolEventToActivity, type InlineExecutionProps, type InlineExecutionStatus, type InlineActivityItem } from './InlineExecution'
export { TurnCardActionsMenu, type TurnCardActionsMenuProps } from './TurnCardActionsMenu'
export { SessionViewer, type SessionViewerProps, type SessionViewerMode } from './SessionViewer'
export { UserMessageBubble, type UserMessageBubbleProps } from './UserMessageBubble'
export { SystemMessage, type SystemMessageProps, type SystemMessageType } from './SystemMessage'

// POO-215 U1: distillation checklist card (renders project_context_suggest results)
export { DistillSuggestionCard, parseDistillSuggestions, isDistillSuggestToolName, type DistillSuggestion, type DistillEntryResult, type DistillRelatedItem, type DistillRelatedSummary } from './DistillSuggestionCard'

// POO-304 U3 (D12): the 「参考了」 row + its item type (the hosts use the item
// for the openFile refVersion + title).
export { ProjectReferencesRow, type ProjectReferencesRowProps } from './ProjectReferencesRow'
export type { ProjectRefItem, ProjectRefsResult, ProjectRefSourceMessage } from './project-refs'

// POO-331 S5 (D7): the chat-side transfer result row + its parser/view-model
// seam (packages/ui twin of session-tools-core's marker — no runtime import).
export { ChatTransferRow, ChatTransferRows, type ChatTransferRowProps } from './ChatTransferRow'
export { useChatTransferRows } from './useChatTransferRows'
export {
  CHAT_TRANSFER_RESULT_MARKER,
  buildChatTransferRowModels,
  chatTransferMemoSignature,
  isChatTransferRowToolName,
  parseChatTransferResultMarker,
  type ChatTransferFailureReason,
  type ChatTransferMarkerPayload,
  type ChatTransferMarkerRowWire,
  type ChatTransferRowModel,
  type ChatTransferRowSourceMessage,
  type ChatTransferStatus,
} from './chat-transfer-result'

// Attachment helpers
export { FileTypeIcon, getFileTypeLabel, FolderAttachmentIcon, folderCountLabel, type FileTypeIconProps } from './attachment-helpers'

// Accept plan dropdown (for plan cards)
export { AcceptPlanDropdown } from './AcceptPlanDropdown'
