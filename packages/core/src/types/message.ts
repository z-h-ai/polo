/**
 * Message types for conversations
 */

/**
 * Snapshot of one picked web element attached to a chat message (POO-135).
 * Captured from the live page at pick time and never rewritten by later page
 * changes — the reference is a point-in-time snapshot.
 * Only user-visible summary fields are collected: no password/hidden field
 * values, no script contents, no whole-page text.
 */
export interface WebElementReference {
  id: string;
  /** Browser pane instance the element was picked from. */
  browserInstanceId: string;
  /** Chat session the reference targets (owner session or pick-time session). */
  sessionId: string;
  /** Lowercased tag name, e.g. "a". */
  tag: string;
  /** Visible text summary (trimmed, ≤500 chars). Empty for form controls. */
  text: string;
  /** Accessible name / placeholder / aria-label (≤160 chars), when present. */
  aria?: string;
  /** tag:nth-child chain from the document root to the element. */
  locator: string;
  /** Page <title> (or first <h1>) at capture time. */
  pageTitle: string;
  /** Page URL at capture time. */
  url: string;
}

/**
 * POO-450 (interface C): one file-selection reference snapshot — the
 * renderer-local `FileSelection` reduced to its wire shape (≤500 chars of
 * text). Persisted verbatim on the user message as a point-in-time snapshot;
 * later file changes never rewrite it.
 *
 * Structural mirror: `anchor` mirrors `FileEditAnchor` from
 * `@polo-ai/shared/protocol/file-edit` (the zod authority — core must stay a
 * leaf, so the shapes are duplicated here and pinned by a shared-side
 * assignability test). Edit both together.
 */
export type FileSelectionAnchor =
  | { kind: 'pptx'; slideIndex: number; shapeId: string; shapeName?: string; paragraphIndex?: number; rowIndex?: number; cellIndex?: number }
  | { kind: 'docx'; contextBefore?: string; contextAfter?: string }
  | { kind: 'xlsx'; sheetName: string; range: string }
  | { kind: 'text'; line: number; col: number }
  | { kind: 'pdf'; pageNumber: number }
  | { kind: 'whole-file' };

export interface FileSelectionReference {
  id: string;
  fileName: string;
  filePath: string;
  format: 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text';
  anchor: FileSelectionAnchor;
  text: string;
  locate: {
    page?: number;
    sheet?: string;
    range?: string;
    shapeName?: string;
    line?: number;
    paragraph?: number;
  };
}

/**
 * Message roles for display (runtime)
 */
export type MessageRole =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'error'
  | 'status'
  | 'info'
  | 'warning'
  | 'plan'
  | 'auth-request';

/**
 * Credential input modes for different auth types
 */
export type CredentialInputMode =
  | 'bearer'       // Single token field (Bearer Token, API Key)
  | 'basic'        // Username + Password fields
  | 'header'       // API Key with custom header name
  | 'query'        // API Key for query parameter
  | 'multi-header'; // Multiple header fields

/**
 * Auth request types
 */
export type AuthRequestType =
  | 'credential'
  | 'oauth'
  | 'oauth-google'
  | 'oauth-slack'
  | 'oauth-microsoft';

/**
 * Auth request status
 */
export type AuthStatus = 'pending' | 'completed' | 'cancelled' | 'failed';

/**
 * Tool execution status
 */
export type ToolStatus = 'pending' | 'executing' | 'completed' | 'error' | 'backgrounded';

/**
 * Reference to the project/space skill a tool call touched (POO-293).
 * `skillId` is present only for project skills.
 */
export interface ToolSkillRef {
  slug: string;
  name: string;
  source: 'project' | 'space';
  skillId?: string;
}

/**
 * Tool display metadata - embedded at storage time for viewer compatibility
 * Icons are base64-encoded to work in both Electron and web viewer
 */
export interface ToolDisplayMeta {
  /** Display name for the tool (e.g., "Commit", "Linear") */
  displayName: string;
  /** Base64-encoded icon as data URL (e.g., "data:image/png;base64,...") - 32x32px */
  iconDataUrl?: string;
  /** Description of what this tool does */
  description?: string;
  /** Category for grouping/styling */
  category?: 'skill' | 'source' | 'native' | 'mcp';
  /** Skill read marker set by the server when a tool reads inside a skill directory (POO-293) */
  skill?: ToolSkillRef;
  /** POO-450 (U6): applied-change count for `edit_file_at` (the tool row's 处数). */
  fileEditCount?: number;
}

/**
 * Server-side resolution of one `[skill:slug]` mention in a user message,
 * snapshotted at send time and persisted with the message (POO-293).
 */
export const SKILL_MENTION_STATES = ['resolved', 'disabled', 'not_found'] as const;
export interface SkillMentionResolution {
  slug: string;
  state: (typeof SKILL_MENTION_STATES)[number];
  source?: 'project' | 'space';
  name?: string;
  skillId?: string;
}

/**
 * Attachment type categories
 * POO-330 (D2): `folder` — a folder attachment records the folder's POSITION
 * only; the folder is never copied into the session dir (`storedPath` IS the
 * location) and no bytes ever ride with the message.
 */
export type AttachmentType = 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown' | 'folder';

/**
 * Attachment preview for display in user messages (runtime, before storage)
 */
export interface MessageAttachment {
  type: AttachmentType;
  name: string;
  mimeType: string;
  size: number;
  base64?: string;  // For images - enables thumbnail rendering
}

/**
 * Content badge for inline display in user messages
 * Badges are self-contained with all display data (label, icon)
 */
export interface ContentBadge {
  /** Badge type - used for fallback icon if iconBase64 not available */
  type: 'source' | 'skill' | 'context' | 'command' | 'file' | 'folder';
  /** Display label (e.g., "Linear", "Commit") */
  label: string;
  /** Original text pattern (e.g., "@linear", "@commit") */
  rawText: string;
  /** Icon as data URL (e.g., "data:image/png;base64,...") - preserves mime type */
  iconDataUrl?: string;
  /** Start position in content string */
  start: number;
  /** End position in content string */
  end: number;
  /**
   * Collapsed label for context badges (e.g., "Edit: Permissions")
   * When set, the badge replaces the entire marked range with this label
   * and hides the original content
   */
  collapsedLabel?: string;
  /**
   * File path for file badges - stores the full path for click handler
   * Used when the badge represents a clickable file reference
   */
  filePath?: string;
}

/**
 * Author metadata for annotations
 */
export interface AnnotationAuthor {
  id: string;
  name?: string;
  type?: 'user' | 'agent' | 'system';
}

/**
 * Annotation body payloads (extensible)
 */
export type AnnotationBody =
  | { type: 'highlight' }
  | { type: 'note'; text: string; format?: 'plain' | 'markdown' }
  | { type: 'tag'; value: string };

/**
 * Annotation intent (tight v1 semantics).
 */
export type AnnotationIntent = 'highlight' | 'comment' | 'question';

/**
 * Optional lifecycle status for annotation workflows.
 */
export type AnnotationStatus = 'pending' | 'acknowledged' | 'resolved' | 'dismissed';

/**
 * Block types for block selectors.
 */
export type AnnotationBlockType =
  | 'paragraph'
  | 'code'
  | 'latex'
  | 'mermaid'
  | 'datatable'
  | 'spreadsheet'
  | 'image-preview'
  | 'pdf-preview'
  | 'html-preview';

/**
 * Selector union used to anchor an annotation target.
 * Multiple selectors can be stored for robust fallback resolution.
 */
export type AnnotationSelector =
  | {
      type: 'text-quote';
      exact: string;
      prefix?: string;
      suffix?: string;
    }
  | {
      type: 'text-position';
      start: number;
      end: number;
      textVersion?: string;
    }
  | {
      type: 'block';
      blockType: AnnotationBlockType;
      path: string;
      blockId?: string;
    }
  | {
      type: 'xywh';
      unit: 'pixel' | 'percent';
      x: number;
      y: number;
      w: number;
      h: number;
      page?: number;
      rotation?: number;
    }
  | {
      type: 'table-cell';
      rowKey: string | number;
      columnKey: string;
    };

/**
 * Annotation target definition.
 */
export interface AnnotationTarget {
  source: {
    sessionId: string;
    messageId: string;
  };
  selectors: AnnotationSelector[];
}

/**
 * Persisted annotation payload (schema-versioned for migration safety).
 */
export interface AnnotationV1 {
  id: string;
  schemaVersion: 1;
  createdAt: number;
  updatedAt?: number;
  createdBy?: AnnotationAuthor;
  deletedAt?: number;
  body: AnnotationBody[];
  target: AnnotationTarget;
  /** Optional workflow intent (tight v1 semantics). */
  intent?: AnnotationIntent;
  /** Optional lifecycle status. */
  status?: AnnotationStatus;
  /** Optional reference to the conversation/thread around this annotation. */
  threadRef?: {
    threadId?: string;
    sessionId?: string;
  };
  style?: {
    color?: 'yellow' | 'green' | 'blue' | 'pink' | string;
    opacity?: number;
  };
  meta?: Record<string, unknown>;
}

/**
 * Stored attachment metadata (persisted to disk, no base64)
 * Created when user sends a message with attachments
 */
export interface StoredAttachment {
  id: string;                    // Unique identifier
  type: AttachmentType;
  name: string;                  // Original filename
  mimeType: string;
  size: number;                  // Final size (after any resize)
  originalSize?: number;         // Original size before resize (if applicable)
  storedPath: string;            // Full path to copied file on disk
  thumbnailPath?: string;        // Path to OS-generated thumbnail (images/PDFs/Office)
  thumbnailBase64?: string;      // Base64-encoded thumbnail PNG (for renderer display)
  markdownPath?: string;         // For Office files: converted markdown for Claude
  wasResized?: boolean;          // True if image was auto-resized for Claude API limits
  resizedBase64?: string;        // Base64 of resized image (only when wasResized=true, for Claude API)
  /**
   * POO-330 (D1): path-flow only — the ORIGINAL (pre-resize) image copy in the
   * session attachment dir. Undefined when no resize happened.
   */
  originalPath?: string;
  /**
   * POO-330 (D1): sha256 of the ORIGINAL source file bytes, computed while the
   * path-flow stream copy ran. Ground truth for later content comparisons.
   */
  contentSha256?: string;
  /**
   * POO-330 (D2): folder attachments ONLY — the folder's original location on
   * disk. Folders are never copied, so `storedPath` equals the location too;
   * `sourcePath` keeps the original-position semantics explicit for consumers
   * (upload tooling) that distinguish a session-dir copy from a position.
   */
  sourcePath?: string;
  /**
   * POO-330 (D2): folder attachments ONLY — number of regular files inside the
   * folder, from the bounded server-side walk (symlinks never followed, cap
   * 10,000; `size` carries the summed bytes of those files).
   */
  fileCount?: number;
}

/**
 * Runtime message type (includes transient fields like isStreaming)
 */
export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  timestamp: number;
  // Tool-specific fields
  toolName?: string;
  toolUseId?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  toolStatus?: ToolStatus;
  toolDuration?: number;
  toolIntent?: string;
  toolDisplayName?: string;
  /** Tool display metadata with base64 icon - embedded at storage time for viewer */
  toolDisplayMeta?: ToolDisplayMeta;
  // Parent tool ID for nested tool calls (e.g., child tools inside Task subagent)
  parentToolUseId?: string;
  // Background task fields
  taskId?: string;          // For Task with run_in_background
  shellId?: string;         // For Bash with run_in_background
  elapsedSeconds?: number;  // Live progress updates
  isBackground?: boolean;   // Flag for UI differentiation
  // Stored attachments for user messages (persistent, no base64)
  attachments?: StoredAttachment[];
  // Content badges for inline display (sources, skills)
  badges?: ContentBadge[];
  /** Picked web element reference snapshots attached at send time (POO-135) */
  elementReferences?: WebElementReference[];
  /** POO-450 (U6): file-selection reference snapshots carried by this send,
   * persisted verbatim on the user message (point-in-time, never rewritten). */
  fileSelectionReferences?: FileSelectionReference[];
  /** Annotation payloads for this message */
  annotations?: AnnotationV1[];
  /** POO-293: server-side resolution snapshot of the `[skill:slug]` mentions in this user message */
  skillMentions?: SkillMentionResolution[];
  isError?: boolean;
  isStreaming?: boolean;
  // Pending: streaming text where we don't yet know if it's intermediate
  // Set to true when text_delta creates message, false when text_complete arrives
  // Also used for optimistic user messages before backend confirmation
  isPending?: boolean;
  // Queued: user message that is waiting to be processed (sent during ongoing response)
  isQueued?: boolean;
  /** POO-293: stamped by the server when this user message was steered into
   *  a live turn (mid-stream accepted) — it is answered by THAT turn, not by
   *  a turn of its own; the chat grouping drains it at that turn's end. */
  steered?: boolean;
  // Intermediate text (commentary between tool calls, not final response)
  isIntermediate?: boolean;
  // Turn ID: Correlation ID from the API's message.id, groups all messages in an assistant turn
  turnId?: string;
  // Status type for special status messages (e.g., compacting).
  // POO-469: response_interrupted pairs with interruptReason below.
  // POO-479 unit 4: the four turn-stop markers carry the localized stop note
  // (chat.turnStop.*) in the renderer; no_response / compaction_failed also
  // render the「重新发送」affordance. 'continuing' rides the transient status
  // message the same way 'compacting' always has.
  // POO-481: gains 'verifying' (the 正在核对是否都做到了 status line; the
  // renderer ignores unknown statusTypes and falls back to stored content).
  // U4 gains the three plan info markers: plan_no_progress (the two-rounds
  // stop note), plan_paused (the Stop-button / app-quit paused marker) and
  // plan_completed (the done-fold summary row).
  // POO-569 B4: 'compaction_loop_breaker' — the compaction-loop breaker's
  // stop note (same 重新发送 affordance family as compaction_failed, but its
  // own copy explaining manual /compact or a new session).
  // POO-567 review P1-3: 'plan_mode_declined' — the machine-readable trail
  // marker for a declined plan-mode request (the realtime info record and the
  // restart-path continuation user message alike); the transcript renders it
  // as the remnant divider, never a chat bubble.
  statusType?: 'compacting' | 'compaction_complete' | 'response_interrupted' | 'continuing' | 'verifying'
    | 'no_response' | 'turn_incomplete' | 'turn_stalled' | 'compaction_failed' | 'compaction_loop_breaker'
    | 'plan_no_progress' | 'plan_paused' | 'plan_completed' | 'plan_mode_declined' | 'memory_notice';
  /** POO-481 U4: remaining (non-completed) step count at note time — the note's second line renders it. */
  planRemaining?: number;
  /** POO-481 U4: the final list snapshot a plan_completed row can expand to. */
  planSummary?: PlanMessageSummary;
  /** POO-567 review P2-1: the base permission mode AT ACCEPT TIME (see the
   *  StoredMessage leaf below). */
  planApprovedBaseMode?: 'ask' | 'allow-all';
  /**
   * POO-260 U-C12: the per-turn memory references the 「参考了 N 条记忆」 row
   * renders (预召回注入集；工具命中由渲染层从 memory_search 工具消息并集).
   * Stamped by the server on the FINAL assistant message of a turn
   * (takeMemoryReferencesForTurn 的生产调用)；absent → the row renders
   * nothing. Persists with the message (reload-safe, same face as
   * PC_REFS_V1).
   */
  memoryReferences?: Array<{ id: string; title?: string }>;
  // POO-469: why this turn was interrupted. 'app-quit' marks a turn killed by
  // quitting the app (marker pushed on the next launch) — the transcript
  // renders a 「让它接着做」 affordance for it instead of the plain resend one.
  interruptReason?: 'app-quit';
  // Info level for info messages (determines icon/color)
  infoLevel?: 'info' | 'warning' | 'error' | 'success';
  // Error-specific fields (for typed errors with diagnostics)
  errorCode?: string;
  errorTitle?: string;
  errorDetails?: string[];
  errorOriginal?: string;
  errorCanRetry?: boolean;
  errorActions?: Array<{
    key: string;
    label: string;
    action?: 'retry' | 'settings' | 'reauth' | 'open_url' | 'reconnect_source';
    url?: string;
    sourceSlug?: string;
  }>;
  // Plan-specific fields (for role='plan')
  planPath?: string;  // Path to the plan markdown file
  /** POO-565 U4: review state of a submitted plan. Absent = awaiting review.
   *  The REVISE feedback is a separate USER message carrying planReview. */
  planReviewState?: 'superseded' | 'accepted' | 'discarded';
  /** POO-565 U4: marker on the REVISE feedback user message linking it to the
   *  superseded plan it revises. */
  planReview?: { action: 'revise'; planPath: string };
  // Auth-request-specific fields (for role='auth-request')
  authRequestId?: string;         // Unique ID for the auth request
  authRequestType?: AuthRequestType;
  authSourceSlug?: string;
  authSourceName?: string;
  authStatus?: AuthStatus;
  authCredentialMode?: CredentialInputMode;  // For credential requests
  authHeaderName?: string;        // For header auth - the header name
  authHeaderNames?: string[];     // For multi-header auth (e.g., ["DD-API-KEY", "DD-APPLICATION-KEY"])
  authLabels?: {                  // Custom field labels
    credential?: string;
    username?: string;
    password?: string;
  };
  authDescription?: string;       // Description/instructions
  authHint?: string;              // Hint about where to find credentials
  authSourceUrl?: string;         // Source URL for password manager domain matching (1Password)
  authPasswordRequired?: boolean; // For basic auth: whether password is required (default true)
  authError?: string;             // Error message if auth failed
  authEmail?: string;             // Authenticated email (for OAuth)
  authWorkspace?: string;         // Authenticated workspace (for Slack)
  // Question-specific fields (for request_user_input answers)
  questionResponse?: QuestionResponseMetadata;   // Structured answer payload
  // Question cancellation record (user chose "skip for now")
  questionResolution?: QuestionResolutionMetadata;
}

/**
 * POO-481 U4: the bounded final-list snapshot carried by a `plan_completed`
 * info row — total, each step's content + status, and the trace rows the
 * renderer renders as user-comprehensible lines. Structural (core stays a
 * leaf); mirrors `PlanTraceRow` from `@polo-ai/shared/protocol/plan.ts`.
 */
export interface PlanMessageSummary {
  total: number;
  items: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' | 'awaiting_confirmation' }>;
  trace: Array<{ kind: 'continue' | 'compact' | 'nudge' | 'verify_failed'; phase?: 'pre' | 'mid'; done: number; failedCount?: number }>;
}

/** Structured metadata persisted on user messages that answer a question request. */
export interface QuestionResponseMetadata {
  requestId: string;
  answers: Array<{
    questionId: string;
    selectedOptionIds: string[];
    otherText?: string;
  }>;
}

/** Structured metadata persisted on user messages that skip a question request. */
export interface QuestionResolutionMetadata {
  action: 'cancel';
  requestId: string;
}

/**
 * Stored message format (persistence)
 * Excludes transient runtime-only fields (isStreaming, isPending)
 */
export interface StoredMessage {
  id: string;
  type: MessageRole;
  content: string;
  timestamp?: number;
  // Tool-specific fields
  toolName?: string;
  toolUseId?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  toolStatus?: ToolStatus;
  toolDuration?: number;
  toolIntent?: string;
  toolDisplayName?: string;
  /** Tool display metadata with base64 icon - embedded at storage time for viewer */
  toolDisplayMeta?: ToolDisplayMeta;
  // Parent tool ID for nested tool calls (persisted for session restore)
  parentToolUseId?: string;
  // Background task fields (persisted)
  taskId?: string;
  shellId?: string;
  elapsedSeconds?: number;
  isBackground?: boolean;
  isError?: boolean;
  /** Stored attachments for user messages (persisted to disk) */
  attachments?: StoredAttachment[];
  /** Content badges for inline display (sources, skills) */
  badges?: ContentBadge[];
  /** Picked web element reference snapshots attached at send time (POO-135) */
  elementReferences?: WebElementReference[];
  /** POO-450 (U6): file-selection reference snapshots persisted with the user message */
  fileSelectionReferences?: FileSelectionReference[];
  /** Annotations persisted at message level */
  annotations?: AnnotationV1[];
  /** POO-293: skill mention resolution snapshot persisted with the user message */
  skillMentions?: SkillMentionResolution[];
  // Turn grouping - critical for TurnCard rendering after reload
  isIntermediate?: boolean;
  turnId?: string;
  // Status type for compaction messages (persisted for reload).
  // POO-481 U4: widened to the POO-479 turn-stop markers + the three plan
  // info markers + POO-481 'verifying' so a reloaded transcript renders the
  // same localized rows it streamed (writeSessionJsonl serializes the whole
  // message; this union documents what reload consumers may switch on).
  // POO-567 review P1-3: 'plan_mode_declined' joins — the declined
  // plan-mode-request trail rides reload the same way (see the streaming
  // union above).
  statusType?: 'compacting' | 'compaction_complete' | 'response_interrupted' | 'continuing' | 'verifying'
    | 'no_response' | 'turn_incomplete' | 'turn_stalled' | 'compaction_failed' | 'compaction_loop_breaker'
    | 'plan_no_progress' | 'plan_paused' | 'plan_completed' | 'plan_mode_declined' | 'memory_notice';
  /** POO-481 U4: remaining (non-completed) step count at note time (persisted for reload). */
  planRemaining?: number;
  /** POO-481 U4: the final list snapshot a plan_completed row can expand to (persisted for reload). */
  planSummary?: PlanMessageSummary;
  /** POO-260 U-C12: same face as the live Message above (persisted for reload). */
  memoryReferences?: Array<{ id: string; title?: string }>;
  // Info level for info messages (persisted for reload)
  infoLevel?: 'info' | 'warning' | 'error' | 'success';
  // Error display fields
  errorCode?: string;
  errorTitle?: string;
  errorDetails?: string[];
  errorOriginal?: string;
  errorCanRetry?: boolean;
  errorActions?: Array<{
    key: string;
    label: string;
    action?: 'retry' | 'settings' | 'reauth' | 'open_url' | 'reconnect_source';
    url?: string;
    sourceSlug?: string;
  }>;
  // Plan-specific fields (for role='plan')
  planPath?: string;
  /** POO-565 U4: review state of a submitted plan. Absent = awaiting review. */
  planReviewState?: 'superseded' | 'accepted' | 'discarded';
  /** POO-567 review P2-1: the base permission mode AT ACCEPT TIME, stamped on
   *  the plan message so the approved card header never drifts when the user
   *  later switches the workspace/session base mode. */
  planApprovedBaseMode?: 'ask' | 'allow-all';
  // Auth-request-specific fields (for role='auth-request')
  authRequestId?: string;
  authRequestType?: AuthRequestType;
  authSourceSlug?: string;
  authSourceName?: string;
  authStatus?: AuthStatus;
  authCredentialMode?: CredentialInputMode;
  authHeaderName?: string;
  authHeaderNames?: string[];
  authLabels?: {
    credential?: string;
    username?: string;
    password?: string;
  };
  authDescription?: string;
  authHint?: string;
  authSourceUrl?: string;
  authPasswordRequired?: boolean;
  authError?: string;
  authEmail?: string;
  authWorkspace?: string;
  // Question-specific fields (persisted for reload / idempotency checks)
  questionResponse?: QuestionResponseMetadata;
  questionResolution?: QuestionResolutionMetadata;
  // Queued: user message that is waiting to be processed (persisted for recovery)
  isQueued?: boolean;
  /** POO-293: stamped by the server when this user message was steered into
   *  a live turn (mid-stream accepted) — it is answered by THAT turn, not by
   *  a turn of its own; the chat grouping drains it at that turn's end. */
  steered?: boolean;
}

/**
 * Token usage tracking
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens: number;
  costUsd: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/**
 * Recovery action for typed errors
 */
export interface RecoveryAction {
  /** Keyboard shortcut (single letter) */
  key: string;
  /** Description of the action */
  label: string;
  /** Slash command to execute (e.g., '/settings') */
  command?: string;
  /** Custom action type for special handling */
  action?: 'retry' | 'settings' | 'reauth' | 'open_url' | 'reconnect_source';
  /** URL to open (for open_url action) */
  url?: string;
  /** Source slug (for reconnect_source action) */
  sourceSlug?: string;
}

/**
 * Error codes for typed errors - must match AgentError.code in shared/agent/errors.ts
 */
export type ErrorCode =
  | 'invalid_api_key'
  | 'invalid_credentials'
  | 'response_too_large'
  | 'expired_oauth_token'
  | 'token_expired'
  | 'rate_limited'
  | 'service_error'
  | 'service_unavailable'
  | 'network_error'
  | 'proxy_error'           // Proxy/firewall/captive portal intercepted the request
  | 'mcp_auth_required'
  | 'mcp_unreachable'
  | 'billing_error'
  | 'model_no_tool_support'  // Model doesn't support tool/function calling
  | 'invalid_model'          // Model ID not found
  | 'data_policy_error'      // OpenRouter data policy restriction
  | 'invalid_request'        // API rejected the request (e.g., bad image, invalid content)
  | 'image_too_large'        // Image exceeds API dimension/size limits
  | 'provider_error'         // AI provider experiencing issues (overloaded, unavailable)
  | 'queued_message_replay_failed'  // A message queued during an active turn could not be auto-replayed (#616)
  | 'sdk_binary_missing'     // SDK subprocess binary not present on disk (incomplete bundle)
  | 'sdk_cwd_missing'        // SDK subprocess cwd not present on disk (stale cross-machine import)
  | 'session_worker_exited'  // POO-247: the session's LOCAL backend worker (subprocess) died — a local lifecycle failure, never an upstream 5xx
  | 'unknown_error';

/**
 * Typed error from agent
 */
export interface TypedError {
  /** Error code for programmatic handling */
  code: ErrorCode;
  /** User-friendly title */
  title: string;
  /** Detailed message explaining what went wrong */
  message: string;
  /** Suggested recovery actions */
  actions: RecoveryAction[];
  /** Whether auto-retry is possible */
  canRetry: boolean;
  /** Retry delay in ms (if canRetry is true) */
  retryDelayMs?: number;
  /** Diagnostic check results for debugging */
  details?: string[];
  /** Original error message for debugging */
  originalError?: string;
}

/**
 * Permission request type categories.
 * POO-425: `computer_search` (whole-computer recursive search) and
 * `catastrophic_command` (irreversible destructive command) are ask-once
 * cards — they never carry a remember grant.
 */
export type PermissionRequestType = 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval' | 'browser_action' | 'local_folder_access' | 'computer_search' | 'catastrophic_command';

/**
 * POO-425: structured main sentence of a location card (「哪类位置、哪个软件
 * /哪个项目」) — the renderer shows it via i18n instead of the raw path.
 * Absent from old requests (old renderers keep the legacy folder text).
 */
export type PermissionSubject =
  | {
    kind: 'app_folder';
    app: string;
    appId?: string;
    parentDir?: boolean;
    /** POO-425 fix-r3-ui: true = this call writes/deletes/moves instead of reading; the card then uses the neutral 「访问」 phrasing. */
    access?: boolean;
    /** POO-425 fix-r3-ui: set when the same card also names another project's files; the card then uses the combined sentence. */
    withProject?: string;
  }
  | {
    kind: 'other_project';
    project: string;
    parentDir?: boolean;
    /** POO-425 fix-r3-ui: true = this call writes/deletes/moves instead of reading; the card then uses the neutral 「访问」 phrasing. */
    access?: boolean;
  };

/**
 * POO-425: what 「始终允许」 would remember, phrased for the card's
 * confirmation line and the settings page (spec rule 04).
 */
export type PermissionGrantTarget =
  | { kind: 'app_folder'; app: string }
  | { kind: 'project'; name: string }
  | { kind: 'file'; path: string }
  | { kind: 'command_prefix'; command: string }
  | { kind: 'command_exact'; command: string }
  | { kind: 'mcp_tool'; tool: string };

/**
 * POO-425: which remember actions a card offers. `session` → 「这次对话都
 * 允许」, `project` → 「始终允许」. Strict `true` shows the action;
 * missing/unknown/false never do. `computer_search` and
 * `catastrophic_command` cards always send `{ session: false, project: false }`.
 */
export interface PermissionGrantOptions {
  session: boolean;
  project: boolean;
  /** What the project-level button would remember (shown on the card). */
  projectTarget?: PermissionGrantTarget;
}

/**
 * POO-378: structured main sentence of a browser action confirmation card.
 * The HOST derives it from the command and the page's real target — the model
 * and the page cannot rewrite it. The renderer renders it via i18n.
 */
export type BrowserActionMain =
  | { key: 'click'; target: string }            // rule 6: click / click-at whose target has text
  | { key: 'clickPosition' }                    // no text or canvas
  | { key: 'fill'; target: string; value: string }
  | { key: 'fillUnnamed'; value: string }
  | { key: 'type'; value: string }
  | { key: 'select'; target: string; value: string }
  | { key: 'paste' }
  | { key: 'key'; value: string; modifiers?: string[] }
  | { key: 'evaluate' }
  | { key: 'pay'; amount: string; currency: string }
  | { key: 'send'; recipient: string }
  | { key: 'delete'; object: string }
  | { key: 'save'; object: string }
  // POO-400: main sentences of the EXTERNAL confirmation card (rule 9).
  | { key: 'drag' }
  | { key: 'upload'; count: number }
  | { key: 'navigate'; url: string }
  | { key: 'back' }
  | { key: 'forward' };

/**
 * POO-378: structured browser action confirmation card (one-sentence main +
 * fact rows + collapsed details). Additive to the legacy `fields` rendering,
 * which stays byte-identical for old renderers.
 */
export interface BrowserActionCard {
  variant: 'local' | 'business' | 'external';
  main: BrowserActionMain;
  /** Fact rows; when `label` is omitted the renderer shows only `value`. */
  facts: Array<{ key: string; label?: string; value: string }>;
  /** The raw command, never truncated (rule 9). */
  command: string;
  /** Business card "technical details": the target element's display label. */
  targetLabel?: string;
  /**
   * Which buttons the card offers (rules 10/12/19).
   * POO-472 (spec §4 记住的授权): `rememberable` = the four-key card for a
   * recordable real-website action (允许一次 / 这次对话都允许 / 始终允许 /
   * 不允许). The black-list first six items never produce it (前六项永不产生
   * 任何记录). Old renderers that predate the value treat it like `once`
   * (two buttons, no remember) — safe by construction; the remember buttons
   * ship with POO-473.
   */
  scope: 'turnAndSession' | 'alwaysAsk' | 'once' | 'rememberable';
}

/**
 * Permission request from agent (e.g., bash command approval)
 */
export interface PermissionRequest {
  browserAction?: { phase: 'awaiting_authorization' | 'invalidated_before_dispatch' | 'dispatched_outcome_unknown'; fields: Array<[string,string]>; actionDigest: string; /** POO-378 structured card; absent from old servers. */ card?: BrowserActionCard };
  requestId: string;
  toolName: string;
  command?: string;  // Optional: bash commands have it, MCP tools may not
  description: string;
  type?: PermissionRequestType;  // Type of permission request
  /**
   * POO-365, type 'local_folder_access' only: the personal folders this call
   * touches as memory keys (`~/Downloads`) — "Always Allow" remembers these
   * for the session.
   */
  folderKeys?: string[];
  /** POO-365, 'local_folder_access' only: display paths for the card. */
  folderPaths?: string[];
  /** Friendly app/package label for admin approval prompts */
  appName?: string;
  /** Plain-language reason shown in admin approval prompt */
  reason?: string;
  /** Plain-language impact shown in admin approval prompt */
  impact?: string;
  /** Whether native OS auth prompt is expected */
  requiresSystemPrompt?: boolean;
  /** Optional remember window for this exact command */
  rememberForMinutes?: number;
  /** Hash binding for approval integrity checks */
  commandHash?: string;
  /** Approval validity window */
  approvalTtlSeconds?: number;
  /**
   * POO-179 read-only presentation metadata: whether the "Always Allow" action
   * would remember this request for the session. Strict `true` shows the
   * action; missing/unknown/false never do. Not an authorization credential
   * and never part of PermissionResponseOptions.
   */
  canRememberForSession?: boolean;
  /**
   * POO-425, location cards only: structured subject for the plain-language
   * main sentence (which app / which other project). Absent = legacy request.
   */
  subject?: PermissionSubject;
  /**
   * POO-425: which remember buttons the card offers (「这次对话都允许」 /
   * 「始终允许」). Absent = legacy request; the renderer keeps its
   * existing three-button path driven by `canRememberForSession`.
   */
  grant?: PermissionGrantOptions;
}

/**
 * Usage data emitted by PoloAi in 'complete' events
 * Note: This is a subset of TokenUsage - totalTokens/contextTokens are computed by consumers
 */
export interface AgentEventUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  /** Model's context window size in tokens (from SDK modelUsage) */
  contextWindow?: number;
}

/**
 * POO-481: the plan (task list) record as it travels on `plan_update`
 * events. Structural mirror of `PlanRecord` from `@polo-ai/shared/protocol/
 * plan.ts` (the authority — core must stay a leaf, so the shape is
 * duplicated here and pinned by a shared-side assignability test). Edit both
 * together.
 */
export interface PlanRecordSnapshot {
  id: string;
  status: 'active' | 'paused' | 'stopped' | 'completed' | 'superseded';
  pauseReason?: 'user_stop' | 'app_quit' | 'error';
  stopReason?: 'no_progress' | 'incomplete' | 'thinking_only' | 'empty_response' | 'stalled' | 'no_response' | 'compaction_failed' | 'error';
  objective: string;
  items: Array<{
    id: string;
    content: string;
    activeForm?: string;
    status: 'pending' | 'in_progress' | 'completed' | 'awaiting_confirmation';
    credited: boolean;
  }>;
  noProgressRounds: number;
  verificationFailures: number;
  trace: Array<{ kind: 'continue' | 'compact' | 'nudge' | 'verify_failed'; phase?: 'pre' | 'mid'; done: number; failedCount?: number }>;
  writtenPaths: string[];
  facts: Array<{ seq: number; toolName: string; inputSummary: string; resultSummary?: string; isError?: boolean }>;
  createdAt: number;
  updatedAt: number;
  revision: number;
  turnId?: string;
}

/**
 * Events emitted by PoloAi during chat
 * turnId: Correlation ID from the API's message.id, groups all events in an assistant turn
 */
export type AgentEvent =
  // POO-479 unit 4: statusType carries the machine-readable phase the renderer
  // localizes from (compacting = 整理对话, continuing = 接着写, verifying =
  // 正在核对, POO-481) instead of sniffing the English message text.
  | { type: 'status'; message: string; statusType?: 'compacting' | 'continuing' | 'verifying' }
  | { type: 'info'; message: string }
  | { type: 'text_delta'; text: string; turnId?: string; parentToolUseId?: string }
  | { type: 'text_complete'; text: string; isIntermediate?: boolean; turnId?: string; parentToolUseId?: string; sdkMessageId?: string }
  | { type: 'pi_turn_anchor'; sdkMessageId: string; sdkTurnAnchor: string }
  | { type: 'tool_start'; toolName: string; toolUseId: string; input: Record<string, unknown>; intent?: string; displayName?: string; turnId?: string; parentToolUseId?: string; toolDisplayMeta?: ToolDisplayMeta }
  | { type: 'tool_result'; toolUseId: string; toolName?: string; result: string; isError: boolean; input?: Record<string, unknown>; turnId?: string; parentToolUseId?: string }
  // P0-2 render_ui skeleton streaming: throttled, capped partial input for an
  // in-flight render_ui tool call (Claude path only — the Pi subprocess has no
  // equivalent stream event and simply skips skeletons). Renderer-internal:
  // never enters the tab protocol page whitelist, never persisted.
  | { type: 'tool_input_delta'; toolUseId: string; toolName: string; delta: string; seq: number }
  | {
      type: 'permission_request';
      requestId: string;
      toolName: string;
      command?: string;
      description: string;
      permissionType?: PermissionRequestType;
      appName?: string;
      reason?: string;
      impact?: string;
      requiresSystemPrompt?: boolean;
      rememberForMinutes?: number;
      commandHash?: string;
      approvalTtlSeconds?: number;
      /** POO-365: 'local_folder_access' memory keys + display paths. */
      folderKeys?: string[];
      folderPaths?: string[];
    }
  | { type: 'error'; message: string }
  | { type: 'typed_error'; error: TypedError }
  | { type: 'complete'; usage?: AgentEventUsage }
  | { type: 'working_directory_changed'; workingDirectory: string }
  | { type: 'task_backgrounded'; toolUseId: string; taskId: string; intent?: string; turnId?: string }
  | { type: 'shell_backgrounded'; toolUseId: string; shellId: string; intent?: string; command?: string; turnId?: string }
  | { type: 'task_progress'; toolUseId: string; elapsedSeconds: number; turnId?: string }
  | { type: 'task_completed'; taskId: string; status: 'completed' | 'failed' | 'stopped'; outputFile?: string; summary?: string; turnId?: string }
  | { type: 'shell_killed'; shellId: string; turnId?: string }
  | { type: 'source_activated'; sourceSlug: string; originalMessage: string }
  | { type: 'usage_update'; usage: Pick<AgentEventUsage, 'inputTokens' | 'contextWindow'> }
  | { type: 'steer_undelivered'; message: string }
  // POO-436: content-free thinking-progress signal. Emitted by the Pi event
  // adapter on thinking_start / thinking_end (plus the turn's text_start,
  // message end, abort and error paths so a stretch never dangles). One
  // stretch yields at most start+end; thinking_delta yields NOTHING — this
  // type deliberately has NO text field and must never gain one, so thinking
  // content can never reach the renderer, diagnostics or session.jsonl.
  | { type: 'thinking_activity'; phase: 'start' | 'end'; turnId?: string }
  // POO-479 unit 4 — the pi worker's per-turn contract (plan §3 worker→main),
  // mapped 1:1 by the Pi event adapter. `prompt_dispatched` is enqueued by
  // pi-agent.ts right after the prompt is written to the subprocess: the
  // SessionManager no-motion watchdog arms from it (the worker itself may
  // wedge, so the fallback timer lives in the main process). `turn_outcome`
  // is the worker's ONE per-turn terminal — outcome vocabulary is the worker
  // state machine's (plan §3 回合终态), the auto counters are the worker's
  // continuation/compaction tallies, reasons are machine tokens
  // (`polo_turn_end.reasons`).
  | { type: 'prompt_dispatched' }
  // POO-479 unit 4 review (plan §7 ruling ⑦) — the「已开始」liveness signal.
  // The Pi adapter emits it when the worker reports
  // `polo_turn_status{phase:'started'}` (this turn's first model request was
  // issued) and idempotently on the turn's FIRST producing event (any
  // message_update stream — text, thinking or tool-call args), so a worker
  // whose signal lost the race with its own output is still covered. It is
  // NOT a UI event: the SessionManager consumes it to PERMANENTLY disarm the
  // no-motion watchdog for the turn — afterwards this turn's silence belongs
  // to the worker's first-event watchdog and the main 30s never fires.
  | { type: 'turn_started' }
  | {
      type: 'turn_outcome';
      outcome: 'completed' | 'aborted' | 'error' | 'incomplete' | 'thinking_only' | 'empty_response' | 'stalled' | 'no_response' | 'compaction_failed';
      auto: {
        continuations: number;
        thinkingRetries: number;
        emptyRetries: number;
        toolBlocks: number;
        limitDowngrades: number;
        overflowResends: number;
        compactions: number;
        segments: number;
        /** POO-481 (plan §4): the plan continuation loop's hidden keep-going reminders this turn (nudges + redo reminders). */
        planNudges: number;
      };
      reasons: string[];
    }
  // POO-481 (plan §4) — the pi worker's plan (task list) events, mapped by
  // the Pi event adapter. `plan_update` rides every accepted `todo` call and
  // every worker-side status transition; the SessionManager merges the
  // snapshot onto its persisted copy (facts/writtenPaths survive there).
  // Internal events: never forwarded to the renderer as-is.
  | { type: 'plan_update'; supersededId?: string; snapshot: PlanRecordSnapshot }
  // The worker asks the main process to run the independent plan
  // verification (U5 wires the real query; the pi chat loop answers
  // `plan_verify_response` on the worker protocol). `replyExcerpt` (U5
  // review 必修2) carries the first 2 000 chars of the worker's HELD merged
  // reply — the final text is not released until the verification settles,
  // so the material can only get it ON the request. Optional: an older
  // worker omits it and the material marks the gap (no transcript fallback).
  | { type: 'plan_verify_request'; requestId: string; replyExcerpt?: string }
  // POO-534 (plan §3.6) — the pre-delivery check request (出场② 的新停泊点:
  // 没有清单循环且成果达到门槛的回合). Same answer pattern as the plan
  // verify request: the chat loop answers `pre_deliver_verify_response` on
  // the worker protocol. `writtenPaths` is this turn's written paths,
  // `replyExcerpt` the held reply's first 2 000 chars, `waitMs` the worker's
  // own resolved waiting deadline (the main process caps the check brain at
  // min(preDeliverCheckRunMs, waitMs − 60_000) with it). Optional fields:
  // an older worker omits them.
  | {
      type: 'pre_deliver_verify_request';
      requestId: string;
      writtenPaths?: string[];
      replyExcerpt?: string;
      waitMs?: number;
    };

/**
 * Generate a unique message ID
 */
export function generateMessageId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
