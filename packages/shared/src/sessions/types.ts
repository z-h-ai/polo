/**
 * Session Types
 *
 * Types for workspace-scoped sessions.
 * Sessions are stored at {workspaceRootPath}/sessions/{id}/session.jsonl
 *
 * JSONL Format:
 * - Line 1: SessionHeader (metadata + pre-computed fields for fast list loading)
 * - Lines 2+: StoredMessage (one message per line)
 */

import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel } from '../agent/thinking-levels.ts';
import type { StoredAttachment, MessageRole, ToolStatus, AuthRequestType, AuthStatus, CredentialInputMode, StoredMessage } from '@polo-ai/core/types';
import type { QuestionRequest, SessionOrigin } from '../protocol/dto.ts';
import type { GoalRecord } from '../protocol/goal.ts';
import type { PlanRecord } from '../protocol/plan.ts';

/**
 * Recoverable "answer committed, waiting for agent resume" state.
 * `messageId` is the persisted answer message that must become the next turn
 * (resume reuses it via existingMessageId — never a duplicate user message).
 * `completed: true` marks a TERMINAL record: the agent turn already executed
 * but its durable clear could not be persisted — a restart must clear this
 * record WITHOUT re-executing the answer turn.
 */
export interface PendingAgentResume {
  messageId: string;
  attempts: number;
  completed?: boolean;
  /**
   * Trusted entry source captured from the pendingQuestion that produced the
   * answer (the turn that asked the question). The resume, its retries, and
   * restart recovery pass it back so the resumed turn keeps the same tool
   * visibility instead of re-inferring it as an ordinary desktop turn.
   */
  invocationSource?: import('../protocol/dto').InvocationSource;
}

/**
 * Session fields that persist to disk.
 * Add new fields here - they automatically propagate to JSONL read/write
 * via pickSessionFields() utility.
 *
 * IMPORTANT: When adding a new field:
 * 1. Add it to this array
 * 2. Add it to SessionConfig interface below
 * 3. Done - serialization is automatic
 */
export const SESSION_PERSISTENT_FIELDS = [
  // Identity
  'id', 'workspaceRootPath', 'sdkSessionId', 'sdkCwd', 'productSpaceId', 'accountId',
  // POO-205: immutable Project binding for enterprise sessions (Spec Q2).
  'projectId',
  // POO-196 R3 P12-5, POO-205 revised: project identity snapshot
  // (name + optional purpose + optional editable instructions)
  'projectContext',
  // Timestamps
  'createdAt', 'lastUsedAt', 'lastMessageAt',
  // Display
  'name', 'isFlagged', 'sessionStatus', 'labels', 'hidden', 'origin',
  // POO-514 V4: source tags (feishu/wechat/wecom/dingtalk) whose source
  // label the user removed from this session — ensureSourceLabel never
  // re-stamps them (ROUTE-13 手动摘掉后同一会话不再自动补上).
  'sourceLabelSuppressed',
  // POO-514 V5: the throttled topic summary (front desk 「接着聊」 copy).
  // Written by updateTopicSummary (mini); absent on records before POO-514.
  'topicSummary', 'topicSummaryAt',
  // Edit Popover ownership (scoped pending-question recovery)
  'popoverOwner',
  // Read tracking
  'lastReadMessageId', 'hasUnread',
  // POO-467 notification center: latest fresh event + 等你处理 state
  'lastFresh', 'needsAttention', 'needsKind', 'needsSummary',
  // Config
  'enabledSourceSlugs', 'permissionMode', 'previousPermissionMode', 'planMode', 'pendingPlanReview', 'pendingPlanModeRequest', 'workingDirectory',
  // Model/Connection
  'model', 'llmConnection', 'connectionLocked', 'thinkingLevel',
  // POO-435 (review M1): the thinking level's origin, persisted so a hydrated
  // session knows whether its stored level is caller-owned ('caller') or
  // rule/policy-derived ('policy') and may be re-resolved. Legacy records
  // written before this field have neither it nor an override.
  'thinkingLevelOrigin',
  // POO-435: the caller-specified level (app / automation / spawn / explicit
  // set) when the policy allows it. Persisted so spawn inherits the caller's
  // intent across restarts.
  'thinkingLevelOverride',
  // System prompt preset ('mini' edit-popover sessions must survive restarts
  // — the request_user_input eligibility matrix re-derives isMini from it)
  'systemPromptPreset',
  // Sharing
  'sharedUrl', 'sharedId', 'sharedWriteToken',
  // Plan execution
  'pendingPlanExecution',
  // POO-569 B2: the approved-plan marker (compaction reinjection, D6)
  'approvedPlan',
  // Pending agent question (request_user_input)
  'pendingQuestion',
  // Recoverable "answer committed, waiting for agent resume" state
  'pendingAgentResume',
  // Archive
  'isArchived', 'archivedAt',
  // Branching
  'branchFromMessageId',
  'branchFromSdkSessionId',
  'branchFromSessionPath',
  'branchFromSdkCwd',
  'branchFromSdkTurnId',
  // Remote transfer handoff
  'transferredSessionSummary',
  'transferredSessionSummaryApplied',
  // Automation origin
  'triggeredBy',
  // POO-134 Goal: authoritative record for this session's current/last Goal,
  // the bounded history of finished Goals, and the monotonic per-session
  // projection revision. Old JSONL without them stays an ordinary chat.
  'goal',
  'goalHistory',
  'goalProjectionRevision',
  // POO-481: the session's plan (task list) — the main process' persisted
  // copy of the worker's live list (facts / writtenPaths and the pause /
  // resume transitions are main-owned) and the monotonic per-session plan
  // projection revision. Old JSONL without them stays an ordinary chat.
  'plan',
  'planProjectionRevision',
  // POO-240: optional migration stamp on the first line of a migrated
  // personal-history session. Absent on every other session.
  'historyMigration',
] as const;

export type SessionPersistentField = typeof SESSION_PERSISTENT_FIELDS[number];

/**
 * POO-435 (review M1): the persisted origin of a session's stored thinking
 * level. 'caller' = the level is owned by an explicit caller override and is
 * kept as stored; 'policy' = the level was produced by the resolution rules
 * (backend policy / built-in default) and is re-resolved under the current
 * rules when the policy changes or a new agent is built.
 */
export type ThinkingLevelOrigin = 'caller' | 'policy';

/**
 * POO-467: what kind of user action a session is blocked on (notification
 * center 「等你处理」). 'credential' covers the unified sign-in/auth request.
 */
export type SessionAttentionKind = 'permission' | 'question' | 'credential';

/**
 * POO-467: the session's latest notification-center 「新动态」 event — what
 * happened in the last finished turn while the user was not looking. Kept on
 * the session header so the bell panel renders it without loading messages.
 */
export interface SessionLastFresh {
  /** 'done' = finished normally; 'failed' = error / typed_error / timeout. */
  kind: 'done' | 'failed';
  /** Short human-readable summary of WHAT happened (truncated). */
  summary: string;
  /** Message id of the event (deep link target). */
  messageId?: string;
  /** When the event happened (ms epoch). */
  at: number;
}

/**
 * POO-240: optional first-line stamp written by the personal-history
 * migration. `class` records the cwd decision (`keep` = the old session dir
 * stays the SDK cwd and keeps a `.poo240-cwd-keep` marker; `rewrite` = the
 * token now resolves to the project store). `resumeNoticePending` is the
 * one-shot marker for the lossy first resume of a `rewrite` session that
 * carried an `sdkSessionId` — the session layer appends one localized notice,
 * clears the flag and persists (P11).
 */
export interface SessionHistoryMigration {
  class: 'keep' | 'rewrite';
  resumeNoticePending?: boolean;
}

/**
 * Session status (user-controlled, never automatic)
 *
 * Dynamic status ID referencing workspace status config.
 * Validated at runtime via validateSessionStatus().
 * Falls back to 'todo' if status doesn't exist.
 */
export type SessionStatus = string;

/**
 * Built-in status IDs (for TypeScript consumers)
 * These are the default statuses but users can add/remove custom ones
 */
export type BuiltInStatusId = 'todo' | 'in-progress' | 'needs-review' | 'done' | 'cancelled';

/**
 * Session token usage tracking
 */
export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens: number;
  costUsd: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Model's context window size in tokens (from SDK modelUsage) */
  contextWindow?: number;
}

/**
 * Stored message format (simplified for persistence)
 * Re-exported from @polo-ai/core for convenience
 */
export type { StoredMessage } from '@polo-ai/core/types';

/**
 * Session configuration (persisted metadata)
 */
export interface SessionConfig {
  id: string;
  /** SDK session ID (captured after first message) */
  sdkSessionId?: string;
  /** Workspace root path this session belongs to */
  workspaceRootPath: string;
  /** Immutable ProductSpace binding assigned at creation time */
  productSpaceId?: string;
  /** POO-205: immutable Project binding for enterprise-space sessions.
   *  Every enterprise session lives in exactly one project (Spec Q2); the
   *  project owns membership, shared files, sources and the agent identity.
   *  Absent = personal-space session (chat is a base capability there). */
  projectId?: string;
  /** Immutable trusted Admin account binding assigned at creation time (R32-2).
   *  Space-bound legacy records without it are quarantined (fail-closed). */
  accountId?: string;
  /** POO-205: the project's authoritative identity snapshot (name, purpose,
   *  editable instructions) captured at creation for project sessions.
   *  Spawn/resume re-injects the snapshot into the model request context;
   *  instructions are refreshed live per send when the project is reachable. */
  projectContext?: { name: string; purpose?: string; instructions?: string };
  /** POO-526: the session's stable project id as an INDEPENDENT config field
   *  (never inside projectContext — the live per-send override replaces that
   *  object wholesale and would drop the id). The backends render it as the
   *  `Project id:` line of the <project_context> block. Session-layer config
   *  seam only; the persisted record keeps carrying `projectId`. */
  sessionProjectId?: string;
  /** POO-240: migration stamp on a personal-history session's first line. */
  historyMigration?: SessionHistoryMigration;
  /** Optional user-defined name */
  name?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message (user or final assistant). Used for date grouping in session list.
   *  Separate from lastUsedAt which tracks any session access (auto-save, open to read, etc.). */
  lastMessageAt?: number;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** Permission mode for this session — runtime base mode ('ask' | 'allow-all'); the
   *  legacy 'safe' spelling exists ONLY on disk and is decoded by
   *  sessions/permission-state-codec.ts (POO-565). */
  permissionMode?: PermissionMode;
  /** POO-565: the session-level plan-mode overlay (read-only enforced when true). */
  planMode?: boolean;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** POO-565 U4: a submitted plan awaiting review (accept / revise / discard). */
  pendingPlanReview?: { planPath: string; planMessageId: string; submittedAt: number };
  /** POO-565 U8 (Q22): a plan-mode confirmation request awaiting the user's capsule action. Persisted so the capsule revives after a restart (the timeout branch keeps it). */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number };
  /** User-controlled session status - determines inbox vs completed */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** ID of last message user has read */
  lastReadMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** POO-467: latest notification-center fresh event (bell 「新动态」). */
  lastFresh?: SessionLastFresh;
  /** POO-467: the session blocks on the user (bell 「等你处理」, red). */
  needsAttention?: boolean;
  /** POO-467: what the session is waiting for when needsAttention is set. */
  needsKind?: SessionAttentionKind;
  /** POO-467: short summary of what is being waited on. */
  needsSummary?: string;
  // POO-514 V2 — topic summary + source-label suppression. Declared in V2;
  // SessionManager writes them with V5 (节流重算) / V4 (来源标签). Absent on
  // every record written before POO-514 — old sessions keep falling back to
  // name + preview.
  /** Latest topic summary of the conversation (front desk 「接着聊」 copy). */
  topicSummary?: string;
  /** Epoch millis of the topicSummary above. */
  topicSummaryAt?: number;
  /**
   * POO-514 V4: the SOURCE TAGS (feishu/wechat/wecom/dingtalk) whose source
   * label the user removed from this session — the front desk never
   * auto-restamps a suppressed source (ROUTE-13). Not label ids: the preset
   * id can drift (存量同名升级 keeps a custom id), the tag cannot.
   */
  sourceLabelSuppressed?: string[];
  /** Per-session source selection (source slugs) */
  enabledSourceSlugs?: string[];
  /** Working directory for this session (used by agent for bash commands and context) */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes. Ensures SDK can find session transcripts regardless of workingDirectory changes. */
  sdkCwd?: string;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Local-only capability token for updating or revoking a shared session. */
  sharedWriteToken?: string;
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** POO-435: caller-specified level (app / automation / spawn / explicit set)
   *  when the backend policy allows it; absent otherwise. */
  thinkingLevelOverride?: ThinkingLevel;
  /** POO-435 (review M1): where the stored level came from — 'caller'
   *  (caller-owned, kept as stored) or 'policy' (rule/policy-derived and may
   *  be re-resolved). Absent on records written before POO-435; those follow
   *  the legacy load rules (only the old 'medium' default re-resolves). */
  thinkingLevelOrigin?: ThinkingLevelOrigin;
  /** System prompt preset for this session ('default' | 'mini' or custom) */
  systemPromptPreset?: string;
  /**
   * Pending plan execution state - tracks "Accept & Compact" flow.
   * When set, indicates a plan needs to be executed after compaction completes.
   * Cleared on: successful execution, new user message, or manual clear.
   */
  pendingPlanExecution?: {
    /** Path to the plan file to execute */
    planPath: string;
    /** Optional snapshot of draft input captured at accept time */
    draftInputSnapshot?: string;
    /** Whether we're still waiting for compaction to complete */
    awaitingCompaction: boolean;
    /** Whether execution has already been dispatched from the UI. */
    executionDispatched?: boolean;
  };
  /**
   * POO-569 B2: the approved-plan marker — written when the user accepts a
   * plan (accept / accept-and-compact / messaging accept), INDEPENDENT of
   * pendingPlanExecution (which the execution dispatch clears and which
   * therefore cannot cover a mid-execution AUTO compaction). While set, the
   * worker reinjects the plan file's full text after every compaction (D6);
   * cleared only by an explicit clearApprovedPlan (the 565 manual-off /
   * 「不做了」exits wire in at integration) or overwritten by the next
   * accept.
   */
  approvedPlan?: {
    /** Absolute path of the approved plan file (原始绝对路径). */
    planPath: string;
    /** Epoch ms of the accept. */
    approvedAt: number;
  };
  /**
   * Authoritative pending agent question (request_user_input). While set,
   * the desktop input area is taken over by the question UI and the agent
   * turn is paused via a QuestionRequested handoff.
   *
   * Cleared on: answer accepted, user skips, replaced by a newer request,
   * session stop/archive/delete, or session missing.
   */
  pendingQuestion?: QuestionRequest;
  /**
   * Recoverable resume state: the user's answer was committed and persisted,
   * but starting the next agent turn failed (backend init, credential refresh,
   * source build — failures before the internal chat try/catch). The resume
   * retries WITHOUT writing a second user message; a new user message
   * supersedes it. Cleared on successful resume / supersede.
   */
  pendingAgentResume?: PendingAgentResume;
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Host experience that owns this session. */
  origin?: SessionOrigin;
  /** Stable Edit Popover owner identity (fixed-length renderer hash) for popover-origin sessions. */
  popoverOwner?: string;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /**
   * Message ID this session was branched from.
   * Branching semantics are a hard cutoff: model context must not include parent messages after this message.
   */
  branchFromMessageId?: string;
  /**
   * Parent session's SDK session ID (optional, only for provider strategies that support strict SDK-level forking).
   */
  branchFromSdkSessionId?: string;
  /**
   * Parent session's storage path (optional, only when provider-level forking needs parent session files).
   */
  branchFromSessionPath?: string;
  /**
   * Parent session's sdkCwd (optional). SDK session files are stored per-CWD
   * (`~/.claude/projects/{cwd-hash}/`), so forking requires the child subprocess
   * to use the parent's CWD to locate the parent's session file.
   */
  branchFromSdkCwd?: string;
  /**
   * Provider-native branch anchor at the branch point.
   * - Claude: assistant message UUID (used as `resumeSessionAt`)
   * - Pi: session entry ID (used with SessionManager.branch(anchor))
   */
  branchFromSdkTurnId?: string;
  /** One-shot hidden summary injected on the first turn after a remote transfer. */
  transferredSessionSummary?: string;
  /** Whether the transferred-session summary has already been injected. */
  transferredSessionSummaryApplied?: boolean;
  /** Metadata for sessions created by automations */
  triggeredBy?: { automationName?: string; event?: string; timestamp?: number };
  /**
   * POO-134 authoritative Goal record for this session's CURRENT Goal (kept
   * after it completes/ends so the anchor message can be decorated and old
   * results are never overwritten). Absent on every pre-Goal session JSONL —
   * those remain ordinary chats.
   */
  goal?: GoalRecord;
  /**
   * Finished Goals of this session, oldest first, bounded (the current record
   * above is the newest entry once it reaches a terminal state). Immutable
   * Goal IDs keep same-named Goals distinct across the session's lifetime.
   */
  goalHistory?: GoalRecord[];
  /**
   * Monotonic per-session Goal projection revision. Bumped on every Goal
   * create/change/terminal-clear/recovery; clients reject any projection with
   * a revision <= the highest they have seen, so a stale terminal event for
   * one Goal can never clobber a newer Goal.
   */
  goalProjectionRevision?: number;
  /**
   * POO-481: the session's plan (task list) — the main process' persisted
   * copy of the worker's live list. Absent on every pre-plan session JSONL —
   * those remain ordinary chats. A terminal record (completed / superseded)
   * is kept so the transcript anchor can render; the strip hides it.
   */
  plan?: PlanRecord;
  /**
   * POO-481: monotonic per-session plan projection revision (same contract
   * as goalProjectionRevision above; plan_projection consumers reject any
   * revision <= the highest seen).
   */
  planProjectionRevision?: number;
}

/**
 * Stored session with conversation data
 */
export interface StoredSession extends SessionConfig {
  messages: StoredMessage[];
  tokenUsage: SessionTokenUsage;
}

/**
 * Session header - line 1 of session.jsonl
 *
 * Contains all metadata needed for list views (pre-computed at save time).
 * This enables fast session listing without parsing message content.
 */
export interface SessionHeader {
  id: string;
  /** SDK session ID (captured after first message) */
  sdkSessionId?: string;
  /** Workspace root path (stored as portable path, e.g., ~/.polo-ai/...) */
  workspaceRootPath: string;
  /** Optional user-defined name */
  name?: string;
  /** Host experience that owns this session. */
  origin?: SessionOrigin;
  /** Stable Edit Popover owner identity (fixed-length renderer hash) for popover-origin sessions. */
  popoverOwner?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message — persisted separately from lastUsedAt for stable date grouping across restarts. */
  lastMessageAt?: number;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** Permission mode for this session — runtime base mode ('ask' | 'allow-all'); the
   *  legacy 'safe' spelling exists ONLY on disk and is decoded by
   *  sessions/permission-state-codec.ts (POO-565). */
  permissionMode?: PermissionMode;
  /** POO-565: the session-level plan-mode overlay (read-only enforced when true). */
  planMode?: boolean;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** POO-565 U4: a submitted plan awaiting review (accept / revise / discard). */
  pendingPlanReview?: { planPath: string; planMessageId: string; submittedAt: number };
  /** POO-565 U8 (Q22): a plan-mode confirmation request awaiting the user's capsule action. Persisted so the capsule revives after a restart (the timeout branch keeps it). */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number };
  /** User-controlled session status - determines inbox vs completed */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** ID of last message user has read */
  lastReadMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** POO-467: latest notification-center fresh event (bell 「新动态」). */
  lastFresh?: SessionLastFresh;
  /** POO-467: the session blocks on the user (bell 「等你处理」, red). */
  needsAttention?: boolean;
  /** POO-467: what the session is waiting for when needsAttention is set. */
  needsKind?: SessionAttentionKind;
  /** POO-467: short summary of what is being waited on. */
  needsSummary?: string;
  // POO-514 V2 — topic summary + source-label suppression. Declared in V2;
  // SessionManager writes them with V5 (节流重算) / V4 (来源标签). Absent on
  // every record written before POO-514 — old sessions keep falling back to
  // name + preview.
  /** Latest topic summary of the conversation (front desk 「接着聊」 copy). */
  topicSummary?: string;
  /** Epoch millis of the topicSummary above. */
  topicSummaryAt?: number;
  /**
   * POO-514 V4: the SOURCE TAGS (feishu/wechat/wecom/dingtalk) whose source
   * label the user removed from this session — the front desk never
   * auto-restamps a suppressed source (ROUTE-13). Not label ids: the preset
   * id can drift (存量同名升级 keeps a custom id), the tag cannot.
   */
  sourceLabelSuppressed?: string[];
  /** Per-session source selection (source slugs) */
  enabledSourceSlugs?: string[];
  /** Working directory for this session (used by agent for bash commands and context) */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes */
  sdkCwd?: string;
  /**
   * POO-359: branching stamps persisted on line 1 (same fields as
   * StoredSession) — declared here so header readers (e.g. the legacy-branch
   * file fallback) can walk the ancestor chain without a cast.
   */
  branchFromMessageId?: string;
  branchFromSdkSessionId?: string;
  /** Parent session's storage path — the legacy-branch fallback's chain. */
  branchFromSessionPath?: string;
  branchFromSdkCwd?: string;
  branchFromSdkTurnId?: string;
  /** POO-240: migration stamp on a migrated personal-history session's first line. */
  historyMigration?: SessionHistoryMigration;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Local-only capability token for updating or revoking a shared session. */
  sharedWriteToken?: string;
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** POO-435: caller-specified level (app / automation / spawn / explicit set)
   *  when the backend policy allows it; absent otherwise. */
  thinkingLevelOverride?: ThinkingLevel;
  /** POO-435 (review M1): where the stored level came from — 'caller'
   *  (caller-owned, kept as stored) or 'policy' (rule/policy-derived and may
   *  be re-resolved). Absent on records written before POO-435; those follow
   *  the legacy load rules (only the old 'medium' default re-resolves). */
  thinkingLevelOrigin?: ThinkingLevelOrigin;
  /** System prompt preset for this session ('default' | 'mini' or custom) */
  systemPromptPreset?: string;
  /**
   * Pending plan execution state - tracks "Accept & Compact" flow.
   * When set, indicates a plan needs to be executed after compaction completes.
   * Cleared on: successful execution, new user message, or manual clear.
   */
  pendingPlanExecution?: {
    /** Path to the plan file to execute */
    planPath: string;
    /** Optional snapshot of draft input captured at accept time */
    draftInputSnapshot?: string;
    /** Whether we're still waiting for compaction to complete */
    awaitingCompaction: boolean;
    /** Whether execution has already been dispatched from the UI. */
    executionDispatched?: boolean;
  };
  /** POO-569 B2: the approved-plan marker (compaction reinjection, D6). */
  approvedPlan?: {
    /** Absolute path of the approved plan file (原始绝对路径). */
    planPath: string;
    /** Epoch ms of the accept. */
    approvedAt: number;
  };
  /**
   * Authoritative pending agent question (request_user_input) — included in
   * the header so a full read restores it; the list view only consumes the
   * derived `hasPendingQuestion` / `pendingQuestionRequestId` flags below.
   */
  pendingQuestion?: QuestionRequest;
  /** True when an agent question is awaiting an answer (session list badge without loading messages). */
  hasPendingQuestion?: boolean;
  /** requestId of the pending question, when hasPendingQuestion is true. */
  pendingQuestionRequestId?: string;
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /** One-shot hidden summary injected on the first turn after a remote transfer. */
  transferredSessionSummary?: string;
  /** Whether the transferred-session summary has already been injected. */
  transferredSessionSummaryApplied?: boolean;
  /**
   * Metadata for sessions created by automations. POO-498 S1-a: a
   * `automationRunId` marks a PROJECT automation run session — it never
   * enters 「所有会话」/labels/status surfaces (the list RPC and every hidden-
   * aware surface filter it) while by-id reads (运行记录「去看」) keep working.
   */
  triggeredBy?: { automationName?: string; event?: string; timestamp?: number; automationRunId?: string };
  // Pre-computed fields for fast list loading
  /** Number of messages in session */
  messageCount: number;
  /** Role/type of the last message (for badge display without loading messages) */
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error';
  /** Preview of first user message (first 150 chars) */
  preview?: string;
  /** Token usage statistics */
  tokenUsage: SessionTokenUsage;
  /** ID of the last final (non-intermediate) assistant message - for unread detection without loading messages */
  lastFinalMessageId?: string;
}

/**
 * Session metadata (lightweight, for lists)
 */
export interface SessionMetadata {
  id: string;
  workspaceRootPath: string;
  name?: string;
  createdAt: number;
  lastUsedAt: number;
  /** Timestamp of last meaningful message — used for date grouping. Falls back to lastUsedAt for pre-fix sessions. */
  lastMessageAt?: number;
  messageCount: number;
  /** Preview of first user message */
  preview?: string;
  sdkSessionId?: string;
  /** Whether this session is flagged */
  isFlagged?: boolean;
  /** User-controlled session status */
  sessionStatus?: SessionStatus;
  /** Labels applied to this session (bare IDs or "id::value" entries) */
  labels?: string[];
  /** Permission mode for this session */
  permissionMode?: PermissionMode;
  /** POO-565: the session-level plan-mode overlay (read-only enforced when true). */
  planMode?: boolean;
  /** Previous permission mode (used to preserve modeTransition context across restarts) */
  previousPermissionMode?: PermissionMode;
  /** POO-565 U4: a submitted plan awaiting review (accept / revise / discard). */
  pendingPlanReview?: { planPath: string; planMessageId: string; submittedAt: number };
  /** POO-565 U8 (Q22): a plan-mode confirmation request awaiting the user's capsule action. Persisted so the capsule revives after a restart (the timeout branch keeps it). */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number };
  /** Number of plan files for this session */
  planCount?: number;
  /** Shared viewer URL (if shared via viewer) */
  sharedUrl?: string;
  /** Shared session ID in viewer (for revoke) */
  sharedId?: string;
  /** Working directory for this session */
  workingDirectory?: string;
  /** SDK cwd for session storage - set once at creation, never changes */
  sdkCwd?: string;
  /** POO-240: migration stamp carried from the JSONL header. */
  historyMigration?: SessionHistoryMigration;
  /** Role/type of the last message (for badge display without loading messages) */
  lastMessageRole?: 'user' | 'assistant' | 'plan' | 'tool' | 'error';
  /** Model to use for this session (overrides global config if set) */
  model?: string;
  /** LLM connection slug for this session (locked after first message) */
  llmConnection?: string;
  /** Whether the connection is locked (cannot be changed after first agent creation) */
  connectionLocked?: boolean;
  /** Thinking level for this session ('off', 'think', 'max') */
  thinkingLevel?: ThinkingLevel;
  /** POO-435: caller-specified level (app / automation / spawn / explicit set)
   *  when the backend policy allows it; absent otherwise. */
  thinkingLevelOverride?: ThinkingLevel;
  /** POO-435 (review M1): where the stored level came from — 'caller'
   *  (caller-owned, kept as stored) or 'policy' (rule/policy-derived and may
   *  be re-resolved). Absent on records written before POO-435; those follow
   *  the legacy load rules (only the old 'medium' default re-resolves). */
  thinkingLevelOrigin?: ThinkingLevelOrigin;
  /** System prompt preset for this session ('default' | 'mini' or custom) */
  systemPromptPreset?: string;
  /** ID of last message user has read - for unread detection */
  lastReadMessageId?: string;
  /** ID of the last final (non-intermediate) assistant message - for unread detection */
  lastFinalMessageId?: string;
  /**
   * Explicit unread flag - single source of truth for NEW badge.
   * Set to true when assistant message completes while user is NOT viewing.
   * Set to false when user views the session (and not processing).
   */
  hasUnread?: boolean;
  /** POO-467: latest notification-center fresh event (bell 「新动态」). */
  lastFresh?: SessionLastFresh;
  /** POO-467: the session blocks on the user (bell 「等你处理」, red). */
  needsAttention?: boolean;
  /** POO-467: what the session is waiting for when needsAttention is set. */
  needsKind?: SessionAttentionKind;
  /** POO-467: short summary of what is being waited on. */
  needsSummary?: string;
  /** Token usage statistics (from JSONL header, available without loading messages) */
  tokenUsage?: SessionTokenUsage;
  /** When true, session is hidden from session list (e.g., mini edit sessions) */
  hidden?: boolean;
  /** Host experience that owns this session (from the JSONL header). */
  origin?: SessionOrigin;
  /** Stable Edit Popover owner identity (fixed-length renderer hash) for popover-origin sessions. */
  popoverOwner?: string;
  /** Immutable ProductSpace binding (from the JSONL header). */
  productSpaceId?: string;
  /** Immutable trusted Admin account binding (from the JSONL header).
   *  Space-bound legacy records without it are quarantined (fail-closed). */
  accountId?: string;
  /** Whether this session is archived */
  isArchived?: boolean;
  /** Timestamp when session was archived (for retention policy) */
  archivedAt?: number;
  /** Message ID that this session was branched from (hard context cutoff marker). */
  branchFromMessageId?: string;
  /** True when an agent question is awaiting an answer (session list badge). */
  hasPendingQuestion?: boolean;
  /** requestId of the pending question, when hasPendingQuestion is true. */
  pendingQuestionRequestId?: string;
  /**
   * Full pending agent question payload — kept in metadata so a cold-start
   * getSessions can restore the renderer card without loading messages.
   */
  pendingQuestion?: QuestionRequest;
}
