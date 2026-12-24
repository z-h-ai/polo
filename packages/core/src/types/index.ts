/**
 * Re-export all types from @polo-ai/core
 */

// Workspace and config types
export type {
  WorkspaceInfo,
  Workspace,
  RemoteServerConfig,
  McpAuthType,
  AuthType,
  OAuthCredentials,
  StoredConfig,
} from './workspace.ts';

// Session types
export type {
  Session,
  StoredSession,
  SessionMetadata,
  SessionStatus,
} from './session.ts';

// Message types
export type {
  MessageRole,
  ToolStatus,
  ToolDisplayMeta,
  ToolSkillRef,
  SkillMentionResolution,
  AttachmentType,
  MessageAttachment,
  StoredAttachment,
  ContentBadge,
  WebElementReference,
  FileSelectionAnchor,
  FileSelectionReference,
  // POO-481: plan (task list) event payload mirror
  PlanRecordSnapshot,
  // POO-481 U4: the plan_completed row's expandable final-list snapshot
  PlanMessageSummary,
  AnnotationAuthor,
  AnnotationBody,
  AnnotationIntent,
  AnnotationStatus,
  AnnotationBlockType,
  AnnotationSelector,
  AnnotationTarget,
  AnnotationV1,
  Message,
  StoredMessage,
  TokenUsage,
  AgentEventUsage,
  RecoveryAction,
  ErrorCode,
  TypedError,
  PermissionRequest,
  PermissionRequestType,
  // POO-425: structured card subject / remember-grant metadata
  PermissionSubject,
  PermissionGrantTarget,
  PermissionGrantOptions,
  BrowserActionMain,
  BrowserActionCard,
  AgentEvent,
  // Auth-related types
  CredentialInputMode,
  AuthRequestType,
  AuthStatus,
  // Question request metadata types
  QuestionResponseMetadata,
  QuestionResolutionMetadata,
} from './message.ts';
export { generateMessageId, SKILL_MENTION_STATES } from './message.ts';

// Message persistence mappers
export { messageToStored, storedToMessage } from './message-mapper.ts';

// Server types (headless operations)
export type {
  ServerStatus,
  ServerHealth,
  SessionProcessingStatus,
  ActiveSessionInfo,
} from './server.ts';

