/**
 * Session Tools Core
 *
 * Shared utilities for session-scoped tools used by both
 * Claude (in-process) and Pi (host-side proxy execution) implementations.
 *
 * @packageDocumentation
 */

// Types
export type {
  // Credential types
  CredentialInputMode,

  // Service types
  GoogleService,
  SlackService,
  MicrosoftService,

  // Auth request types
  AuthRequestType,
  BaseAuthRequest,
  CredentialAuthRequest,
  McpOAuthAuthRequest,
  GoogleOAuthAuthRequest,
  SlackOAuthAuthRequest,
  MicrosoftOAuthAuthRequest,
  AuthRequest,
  AuthResult,

  // IPC types

  // Tool result types
  TextContent,
  ToolResult,

  // Developer feedback
  DeveloperFeedback,

  // Validation types
  ValidationIssue,
  ValidationResult,

  // Source config types
  SourceType,
  McpTransport,
  McpAuthType,
  ApiAuthType,
  McpSourceConfig,
  ApiSourceConfig,
  LocalSourceConfig,
  SourceConfig,
  ConnectionStatus,
} from './types.ts';

// Response helpers
export {
  successResponse,
  errorResponse,
  textContent,
  multiBlockResponse,
} from './response.ts';

// Source helpers
export {
  getSourcePath,
  getSourceConfigPath,
  getSourceGuidePath,
  sourceExists,
  sourceConfigExists,
  loadSourceConfig,
  listSourceSlugs,
  getSkillPath,
  getSkillMdPath,
  skillExists,
  skillMdExists,
  listSkillSlugs,
  generateRequestId,
  // Multi-header credential helpers
  detectCredentialMode,
  getEffectiveHeaderNames,
} from './source-helpers.ts';

// Validation
export {
  // Result helpers
  validResult,
  invalidResult,
  mergeResults,

  // Formatting
  formatValidationResult,

  // JSON utilities
  readJsonFile,
  validateJsonFileHasFields,
  zodErrorToIssues,

  // Slug validation
  SLUG_REGEX,
  validateSlug,

  // Skill validation
  SkillMetadataSchema,
  validateSkillContent,

  // Source validation
  SOURCE_CONFIG_REQUIRED_FIELDS,
  SOURCE_TYPES,
  validateSourceConfigBasic,
} from './validation.ts';

// Question request protocol (request_user_input)
export {
  REQUEST_USER_INPUT_OTHER_OPTION_ID,
  REQUEST_USER_INPUT_ID_PATTERN,
  REQUEST_USER_INPUT_MAX_QUESTIONS,
  REQUEST_USER_INPUT_MIN_OPTIONS,
  REQUEST_USER_INPUT_MAX_OPTIONS,
  REQUEST_USER_INPUT_MAX_OTHER_TEXT,
  RequestUserInputOptionSchema,
  RequestUserInputQuestionSchema,
  RequestUserInputArgsSchema,
  validateRequestUserInputArgs,
  parseRequestUserInputArgs,
} from './question-types.ts';
export type {
  RequestUserInputOptionArgs,
  RequestUserInputQuestionArgs,
  RequestUserInputArgs,
} from './question-types.ts';

// POO-361: tolerant session-tool argument parsing (metadata-key stripping +
// complete rejection reasons) — the public surface shared by both backends.
export {
  POLO_AI_METADATA_KEYS,
  sessionToolDeclaredKeys,
  stripUndeclaredPoloAiMetadata,
  parseSessionToolArgs,
} from './arg-parse.ts';
export type {
  SessionToolArgsSchema,
  ParsedSessionToolArgs,
} from './arg-parse.ts';

// Goal update protocol (goal_update) — POO-134
export {
  GOAL_UPDATE_TOOL_NAME,
  GOAL_UPDATE_REPORT_MARKER,
  GOAL_UPDATE_MAX_TODOS,
  GOAL_UPDATE_MAX_CRITERIA,
  GOAL_UPDATE_MAX_EVIDENCE,
  GOAL_UPDATE_MAX_CLARIFICATION_OPTIONS,
  GoalTodoStatusSchema,
  GoalUpdateTodoSchema,
  GoalUpdateEvidenceSchema,
  GoalUpdateClarificationSchema,
  GoalUpdateCandidateSchema,
  GoalUpdateArgsSchema,
  validateGoalUpdateCrossFields,
  parseGoalUpdateArgs,
  serializeGoalUpdateReport,
  parseGoalUpdateReportPayload,
} from './goal-types.ts';

export type {
  GoalUpdateTodo,
  GoalUpdateEvidence,
  GoalUpdateClarification,
  GoalUpdateCandidate,
  GoalUpdateReport,
} from './goal-types.ts';

// Project context protocol (project_context_search/read/suggest) — POO-196/POO-215
// + Project skill draft tool (propose_project_skill) — POO-253
export {
  ProjectContextSearchArgsSchema,
  ProjectContextReadArgsSchema,
  ProjectContextReadArgsRefinedSchema,
  ProjectContextSuggestArgsSchema,
  PC_DISTILL_RESULT_MARKER,
  PC_REFS_V1_MARKER,
  buildProjectRefsLine,
  PROPOSE_PROJECT_SKILL_TOOL_NAME,
  ProposeProjectSkillArgsSchema,
  // Project prompt draft tool (propose_project_prompt) — POO-305
  PROPOSE_PROJECT_PROMPT_TOOL_NAME,
  PROPOSE_PROJECT_PROMPT_MAX_NAME_CHARS,
  PROPOSE_PROJECT_PROMPT_MAX_DESCRIPTION_CHARS,
  PROPOSE_PROJECT_PROMPT_MAX_BODY_CHARS,
  ProposeProjectPromptArgsSchema,
  // POO-331 S2: inspect/install skill tools + the ONE project tool name list
  INSPECT_PROJECT_SKILL_TOOL_NAME,
  INSTALL_PROJECT_SKILL_TOOL_NAME,
  InspectProjectSkillArgsSchema,
  InstallProjectSkillArgsSchema,
  // POO-332 T3: the chat-to-project upload tool
  UPLOAD_PROJECT_FILES_TOOL_NAME,
  UploadProjectFilesArgsSchema,
  // POO-376: line-level grep + line-range read tools
  PROJECT_CONTEXT_GREP_TOOL_NAME,
  PROJECT_CONTEXT_READ_LINES_TOOL_NAME,
  ProjectContextGrepArgsSchema,
  ProjectContextReadLinesArgsSchema,
  PROJECT_CONTEXT_GREP_MAX_QUERY_CHARS,
  PROJECT_CONTEXT_GREP_MAX_CONTEXT_LINES,
  PROJECT_CONTEXT_GREP_MAX_HITS,
  PROJECT_CONTEXT_READ_LINES_MAX_LINES,
  PROJECT_CONTEXT_TOOL_NAMES,
  PROJECT_CONTEXT_TOOL_NAME_SET,
} from './project-context-types.ts';

// POO-486 U2 + U3: the connector tools (leaf module, same discipline as
// project-context-types).
export {
  CONNECTOR_FEISHU_SEARCH_TOOL_NAME,
  CONNECTOR_FEISHU_FETCH_TOOL_NAME,
  CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME,
  CONNECTOR_DINGTALK_SEARCH_TOOL_NAME,
  CONNECTOR_DINGTALK_FETCH_TOOL_NAME,
  CONNECTOR_WECOM_SEARCH_TOOL_NAME,
  CONNECTOR_WECOM_FETCH_TOOL_NAME,
  CONNECTOR_TOOL_NAMES,
  CONNECTOR_TOOL_NAME_SET,
  CONNECTOR_FEISHU_TOOL_NAME_SET,
  CONNECTOR_DINGTALK_TOOL_NAME_SET,
  CONNECTOR_WECOM_TOOL_NAME_SET,
  CONNECTOR_LIBRARY_KINDS,
  ConnectorFeishuSearchArgsSchema,
  ConnectorFeishuFetchArgsSchema,
  ConnectorPutToLibraryArgsSchema,
  ConnectorDingtalkSearchArgsSchema,
  ConnectorDingtalkFetchArgsSchema,
  ConnectorWecomSearchArgsSchema,
  ConnectorWecomFetchArgsSchema,
} from './connector-tools-types.ts';

export type {
  ConnectorFeishuSearchHit,
  ConnectorFeishuSearchResult,
  ConnectorFeishuFetchResult,
  ConnectorPutToLibraryResult,
  ConnectorLibraryKind,
  ConnectorToolsFacade,
} from './connector-tools-types.ts';

// 能力直通 (POO-667 C0): the capability tool contract leaf — tool names +
// shared zod schemas (CLI / handler / executor share ONE copy), the facade
// and result types. The wire mirror lives in @polo-ai/shared
// protocol/types.ts (equality type-pinned there); this package never
// imports @polo-ai/shared.
export {
  CAPABILITY_TOOL_NAMES,
  CAPABILITY_TOOL_NAME_SET,
  PROJECT_LIST_TOOL_NAME,
  PROJECT_CREATE_TOOL_NAME,
  PROJECT_UPDATE_TOOL_NAME,
  PROJECT_ARCHIVE_TOOL_NAME,
  PROJECT_RESTORE_TOOL_NAME,
  PROJECT_MEMBER_LIST_TOOL_NAME,
  PROJECT_COLLEAGUE_SEARCH_TOOL_NAME,
  PROJECT_MEMBER_ADD_TOOL_NAME,
  PROJECT_MEMBER_UPDATE_ROLE_TOOL_NAME,
  PROJECT_MEMBER_REMOVE_TOOL_NAME,
  CONNECTOR_FEISHU_STATUS_TOOL_NAME,
  CONNECTOR_FEISHU_CONNECT_TOOL_NAME,
  CONNECTOR_FEISHU_DISCONNECT_TOOL_NAME,
  ProjectListArgsSchema,
  ProjectCreateArgsSchema,
  ProjectUpdateArgsSchema,
  ProjectArchiveArgsSchema,
  ProjectRestoreArgsSchema,
  ProjectMemberListArgsSchema,
  ProjectColleagueSearchArgsSchema,
  ProjectMemberAddArgsSchema,
  ProjectMemberUpdateRoleArgsSchema,
  ProjectMemberRemoveArgsSchema,
  ConnectorFeishuStatusArgsSchema,
  ConnectorFeishuConnectArgsSchema,
  ConnectorFeishuDisconnectArgsSchema,
  LibrarySearchArgsSchema,
  LibraryReadArgsSchema,
  LibraryListArgsSchema,
  LibraryUploadArgsSchema,
  LIBRARY_UPLOAD_ON_CONFLICTS,
} from './capability-types.ts';
export type {
  CapabilityInvokeResult,
  CapabilityToolsFacade,
  ProjectListArgs,
  ProjectCreateArgs,
  ProjectUpdateArgs,
  ProjectArchiveArgs,
  ProjectRestoreArgs,
  ProjectMemberListArgs,
  ProjectColleagueSearchArgs,
  ProjectMemberAddArgs,
  ProjectMemberUpdateRoleArgs,
  ProjectMemberRemoveArgs,
  ConnectorFeishuStatusArgs,
  ConnectorFeishuConnectArgs,
  ConnectorFeishuDisconnectArgs,
  LibrarySearchArgs,
  LibraryReadArgs,
  LibraryListArgs,
  LibraryUploadArgs,
} from './capability-types.ts';

export type {
  ProjectContextSearchHit,
  ProjectContextLineFileRef,
  ProjectContextGrepHit,
  ProjectContextGrepResult,
  ProjectContextReadLinesResult,
  ProjectContextReadResult,
  ProjectContextRefItem,
  ProjectContextFacade,
  ProjectContextSuggestArgs,
  ProjectContextSuggestion,
  ProposeProjectSkillArgs,
  ProposeProjectSkillDraftInput,
  ProposeProjectSkillResult,
  ProposeProjectPromptArgs,
  ProposeProjectPromptDraftInput,
  ProposeProjectPromptResult,
  // POO-331 S2: inspect/install tool types
  InspectProjectSkillArgs,
  InstallProjectSkillArgs,
  ProjectSkillPackageFileInfo,
  ProjectSkillInspectResult,
  ProjectSkillInstallResult,
  // POO-332 T3: upload tool types
  UploadProjectFilesArgs,
  UploadProjectFilesResult,
} from './project-context-types.ts';

// POO-260 U-C6: the personal-memory channel facade + outcome shapes.
export type {
  PersonalMemoryChannelFacade,
  MemoryRememberItem,
  MemoryRememberItemResult,
  MemoryRememberOutcome,
  MemoryForgetOutcome,
  MemorySearchToolHit,
  MemorySearchToolOutcome,
} from './memory-types.ts';

// Chat transfer result markers + app-decision payload (POO-331 S3 / POO-332 T3)
export {
  CHAT_TRANSFER_RESULT_V1,
  CHAT_TRANSFER_MARKER_TAIL_WINDOW_CHARS,
  CHAT_TRANSFER_MARKER_LINE_MAX_CHARS,
  CHAT_TRANSFER_TOOL_RESULT_MAX_CHARS,
  CHAT_TRANSFER_STATUSES,
  CHAT_TRANSFER_TERMINAL_STATUSES,
  CHAT_TRANSFER_FAILURE_REASONS,
  ChatTransferResultRowSchema,
  ChatTransferResultPayloadSchema,
  CHAT_TRANSFER_UPLOAD_ROW_STATUSES,
  ChatTransferProgressRowSchema,
  ChatTransferProgressEventSchema,
  isNonTerminalUploadRowStatus,
  buildChatTransferMarkerLine,
  buildChatTransferToolResult,
  parseChatTransferResultMarker,
  isChatTransferToolName,
  APP_DECISION_SKILL_CONFIRM_OPTIONS,
  APP_DECISION_SKILL_CONFLICT_OPTIONS,
  APP_DECISION_UPLOAD_CONFIRM_OPTIONS,
  APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS,
  APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS,
  AppDecisionFileConflictSchema,
  AppDecisionManifestSummarySchema,
  AppDecisionFollowUpSpecSchema,
  AppDecisionFollowUpSpecsSchema,
  APP_DECISION_RENAME_MAX_CHARS,
  APP_DECISION_NOTE_MAX_CHARS,
  AppDecisionRequestSchema,
  validateAppDecisionFollowUpText,
  deriveChatTransferFailureReason,
} from './chat-transfer-types.ts';

export type {
  ChatTransferStatus,
  ChatTransferKind,
  ChatTransferFailureReason,
  ChatTransferResultRow,
  ChatTransferResultPayload,
  ChatTransferUploadRowStatus,
  ChatTransferProgressRow,
  ChatTransferProgressEvent,
  AppDecisionKind,
  AppDecisionManifestSummary,
  AppDecisionFileConflict,
  AppDecisionFollowUpSpec,
  AppDecisionFollowUpSpecs,
  AppDecisionRequest,
} from './chat-transfer-types.ts';

// POO-552 (U6/D2): the send_chat_file contract — dependency-free leaf
// (argument schema, closed result vocabulary, host-side callback shape).
export {
  SEND_CHAT_FILE_TOOL_NAME,
  SEND_CHAT_FILE_TOOL_NAME_SET,
  SendChatFileArgsSchema,
  CHAT_FILE_SEND_FAILURE_COPY,
} from './chat-file-types.ts';
export type {
  SendChatFileArgs,
  ChatFileSendErrorCode,
  ChatFileSendRequest,
  ChatFileSendResult,
  SendChatFileFn,
} from './chat-file-types.ts';

// Session MCP server spawn spec (dependency-free leaf — see spawn-spec.ts)
export { buildSessionMcpServerArgs } from './spawn-spec.ts';
export type { SessionMcpSpawnOptions } from './spawn-spec.ts';

// POO-450 (U6): the file-editor session tools' contract — dependency-free
// leaf (shared protocol shapes are mirrored; see the module header).
export {
  EDIT_FILE_AT_TOOL_NAME,
  OPEN_FILE_IN_SIDEBAR_TOOL_NAME,
  FILE_EDIT_AT_TOOL_NAME_SET,
  EditFileAtArgsSchema,
  OpenFileInSidebarArgsSchema,
  FileEditAnchorDataSchema,
  FileEditSetDataSchema,
  FileEditOpDataSchema,
  FileEditChangeRecordDataSchema,
  FileEditNotDoneDataSchema,
} from './file-edit-types.ts';
export type {
  FileEditOpData,
  FileEditChangeRecordData,
  FileEditNotDoneData,
  EditFileAtArgs,
  OpenFileInSidebarArgs,
  FileEditNamedTarget,
  FileEditApplyInput,
  FileEditSidebarInput,
  FileEditAtOutcome,
  FileEditAtFacade,
} from './file-edit-types.ts';

// Context interface
export type {
  SessionToolContext,
  SessionToolCallbacks,
  // POO-565 U5: plan submission outcome (unattended vs awaiting review)
  PlanSubmitToolOutcome,
  // POO-565 U8: plan-mode confirmation state machine payload/outcome
  PlanModeRequestPayload,
  PlanModeRequestOutcome,
  // POO-361: one session-tool argument rejection (observability payload for
  // the hosts' diagnostic wiring, carried by SessionToolContext.onArgsRejected).
  SessionToolArgsRejectedInfo,
  FileSystemInterface,
  CredentialManagerInterface,
  ValidatorInterface,
  LoadedSource,
  // POO-349 U2b: on-demand tool loading context
  OnDemandEligibleTool,
  OnDemandSkillDetail,
  OnDemandToolsContext,
  // MCP validation types
  StdioMcpConfig,
  HttpMcpConfig,
  StdioValidationResult,
  McpValidationResult,
  ApiTestResult,
  // Session self-management types
  SessionInfo,
  SessionListItem,
  ListSessionsOptions,
  ListSessionsResult,
  ResolvedLabelsResult,
  ResolvedStatusResult,
} from './context.ts';

export { createNodeFileSystem } from './context.ts';

// Runtime-scoped subprocess environment policy
export {
  BLOCKED_ENV_VARS,
  TOOL_ENV_ALLOWLIST,
  TOOL_ENV_ALLOWLIST_NAMES,
  TOOL_ENV_ALLOWLIST_SHELL_PATTERN,
  createSanitizedEnv,
  createScriptRuntimeEnv,
  isToolEnvironmentVariableAllowed,
} from './runtime/sandbox-env.ts';

// Handlers
export {
  // SubmitPlan
  handleSubmitPlan,
  // POO-667 C0: the 13 capability tool handlers (fail-closed via
  // ctx.getCapabilityTools; one schema source in capability-types.ts).
  handleProjectList,
  handleProjectCreate,
  handleProjectUpdate,
  handleProjectArchive,
  handleProjectRestore,
  handleProjectMemberList,
  handleProjectColleagueSearch,
  handleProjectMemberAdd,
  handleProjectMemberUpdateRole,
  handleProjectMemberRemove,
  handleConnectorFeishuStatus,
  handleConnectorFeishuConnect,
  handleConnectorFeishuDisconnect,
  // POO-566 D4: the proactive plan-mode request (name + schema ride the
  // handler module; re-exported here from the handlers barrel)
  handleRequestPlanMode,
  REQUEST_PLAN_MODE_TOOL_NAME,
  RequestPlanModeArgsSchema,
  // Config Validate
  handleConfigValidate,
  // Skill Validate
  handleSkillValidate,
  // Mermaid Validate
  handleMermaidValidate,
  // Source Test
  handleSourceTest,
  // OAuth Triggers
  handleSourceOAuthTrigger,
  handleGoogleOAuthTrigger,
  handleSlackOAuthTrigger,
  handleMicrosoftOAuthTrigger,
  // Credential Prompt
  handleCredentialPrompt,
  // Request User Input
  handleRequestUserInput,
  // Load Tools (POO-349 U2b on-demand session-tool loading entry)
  handleLoadTools,
  canonicalLoadToolsName,
  summarizeDescription,
  rankToolsByQuery,
  LOAD_TOOLS_TOOL_NAME,
  LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT,
  SESSION_TOOL_NAME_PREFIX,
  LoadToolsArgsSchema,
  // POO-356 Plan A Step 3a: resident bare-name predicate + inline-schema
  // delivery formatting (dispatcher mode). The use_tool canonical names are
  // exported from the tool-defs block below (re-exported there).
  isOnDemandResidentBareName,
  formatInlineToolSchemaEntry,
  // Goal Update (POO-134 structured goal reporting)
  handleGoalUpdate,
  // Project Context (POO-196 shared project file area; POO-215 distillation)
  handleProjectContextSearch,
  handleProjectContextRead,
  handleProjectContextSuggest,
  // POO-376: line-level grep + line-range read handlers
  handleProjectContextGrep,
  handleProjectContextReadLines,
  // Update Preferences
  handleUpdatePreferences,
  // Transform Data
  handleTransformData,
  // Script Sandbox
  handleScriptSandbox,
  // Render Template
  handleRenderTemplate,
  // Render UI (Generative UI inline cards)
  handleRenderUi,
  // Send Developer Feedback
  handleSendDeveloperFeedback,
} from './handlers/index.ts';

export type {
  SubmitPlanArgs,
  // POO-566 D4: the proactive plan-mode request args
  RequestPlanModeArgs,
  ConfigValidateArgs,
  SkillValidateArgs,
  MermaidValidateArgs,
  SourceTestArgs,
  SourceOAuthTriggerArgs,
  GoogleOAuthTriggerArgs,
  SlackOAuthTriggerArgs,
  MicrosoftOAuthTriggerArgs,
  CredentialPromptArgs,
  UpdatePreferencesArgs,
  TransformDataArgs,
  ScriptSandboxArgs,
  RenderTemplateArgs,
  RenderUiArgs,
  SendDeveloperFeedbackArgs,
  LoadToolsArgs,
} from './handlers/index.ts';

// use_tool dispatcher entry unwrapping (POO-356 Plan A Step 3a)
export { unwrapUseToolInvocation } from './use-tool.ts';
export type { UseToolUnwrapResult } from './use-tool.ts';

// Tool definitions — single source of truth
export {
  // Individual Zod schemas
  SubmitPlanSchema,
  ConfigValidateSchema,
  SkillValidateSchema,
  MermaidValidateSchema,
  SourceTestSchema,
  SourceOAuthTriggerSchema,
  CredentialPromptSchema,
  CallLlmSchema,
  UpdatePreferencesSchema,
  TransformDataSchema,
  ScriptSandboxSchema,
  RenderTemplateSchema,
  // Generative UI (render_ui) schemas
  GenUIStatCardSchema,
  GenUIDataTableSchema,
  GenUIAlertSchema,
  GenUIProgressSchema,
  GenUIActionButtonsWithIdSchema,
  GenUIComponentSchema,
  GenUIPlacementSchema,
  RenderUiSchema,
  RENDER_UI_MAX_PAYLOAD_BYTES,
  RENDER_UI_MAX_COMPONENTS,
  // Browser tool schema
  BrowserToolSchema,
  // POO-286 main-assistant host tool schemas
  AssistantImageGenerateSchema,
  AssistantImageBatchSchema,
  AssistantPublishAirdropSchema,
  ASSISTANT_HOST_TOOL_NAMES,
  ASSISTANT_IMAGE_DEFAULT_MODEL,
  // Developer feedback schema
  SendDeveloperFeedbackSchema,
  // Descriptions
  TOOL_DESCRIPTIONS,
  // Registry
  SESSION_TOOL_DEFS,
  SESSION_TOOL_NAMES,
  SESSION_BACKEND_TOOL_NAMES,
  SESSION_REGISTRY_TOOL_NAMES,
  SESSION_SAFE_ALLOWED_TOOL_NAMES,
  SESSION_SAFE_BLOCKED_TOOL_NAMES,
  SESSION_TOOL_REGISTRY,
  // POO-667 C0: the closed complement of the 13 capability tools — CI
  // requires every registry tool to carry a capabilityId or appear here.
  NON_CAPABILITY_SESSION_TOOLS,
  // Filtered helper views
  getSessionToolDefs,
  getSessionToolNames,
  getSessionBackendToolNames,
  getSessionRegistryToolNames,
  getSessionToolRegistry,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
  // JSON Schema converter
  getToolDefsAsJsonSchema,
  // POO-349 U2b on-demand tool catalog
  buildToolCatalog,
  ON_DEMAND_RESIDENT_TOOL_NAMES,
  // POO-356 Plan A Step 3a: use_tool dispatcher entry
  USE_TOOL_TOOL_NAME,
  USE_TOOL_TOOL_NAME_PREFIXED,
  UseToolSchema,
  // POO-533 换脑底座: the delegate tool (one-shot sub-brain)
  DELEGATE_TOOL_NAME,
  DelegateSchema,
  // POO-498 (PA-CHAT) project automations tools
  AutomationsCreateArgsSchema,
  AutomationsUpdateArgsSchema,
  AutomationsSetEnabledArgsSchema,
} from './tool-defs.ts';

// POO-498 (PA-CHAT) project automations handlers + names + facade types
export {
  handleAutomationsCreate,
  handleAutomationsUpdate,
  handleAutomationsSetEnabled,
  AUTOMATIONS_CREATE_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_SET_ENABLED_TOOL_NAME,
  PROJECT_AUTOMATIONS_TOOL_NAME_SET,
  isProjectAutomationsToolName,
} from './handlers/project-automations.ts';
export type {
  ProjectAutomationsFacade,
  ProjectAutomationsToolOutcome,
  ProjectAutomationToolSummary,
  ProjectAutomationFirstRun,
} from './project-automations-types.ts';

// POO-104 GenUI component catalog seam (§5.7): model-side index, dynamic
// render_ui union assembly, and replay schemaVersion snapshots.
export {
  GENUI_RENDER_UI_SCHEMA_VERSION,
  GENUI_BUILTIN_COMPONENT_DESCRIPTORS,
  sanitizeCatalogText,
  buildRenderUiCatalogSection,
  buildRenderUiToolDescription,
} from './genui-catalog.ts';
export type { GenUiComponentDescriptor } from './genui-catalog.ts';
export {
  GENUI_COMPONENT_SCHEMAS,
  buildRenderUiSchemaForComponentTypes,
  buildRenderUiJsonSchemaForComponentTypes,
  getGenUiComponentJsonSchemas,
  getGenUiComponentSchemasForSnapshot,
  validateGenUiComponentsForSnapshot,
  assertBuiltinCatalogConsistency,
  GenUiSnapshotValidationError,
} from './genui-schema.ts';

export type {
  SessionToolExecutionMode,
  SessionToolSafeMode,
  SessionToolDef,
  RegistrySessionToolDef,
  BackendSessionToolDef,
  SessionToolHandler,
  JsonSchemaToolDef,
  SessionToolFilterOptions,
  SessionToolNameOptions,
  AssistantHostToolName,
  GenUIComponent,
} from './tool-defs.ts';
