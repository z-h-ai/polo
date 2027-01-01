/**
 * Session Tools Core - Handlers
 *
 * Exports all handler functions for session-scoped tools.
 * These handlers are used by both Claude and Codex implementations.
 */

// SubmitPlan
export { handleSubmitPlan } from './submit-plan.ts';
export type { SubmitPlanArgs } from './submit-plan.ts';

// POO-566 D4: the proactive plan-mode request
export {
  handleRequestPlanMode,
  REQUEST_PLAN_MODE_TOOL_NAME,
  RequestPlanModeArgsSchema,
} from './request-plan-mode.ts';
export type { RequestPlanModeArgs } from './request-plan-mode.ts';

// Config Validate
export { handleConfigValidate } from './config-validate.ts';
export type { ConfigValidateArgs } from './config-validate.ts';

// Skill Validate
export { handleSkillValidate } from './skill-validate.ts';
export type { SkillValidateArgs } from './skill-validate.ts';

// Mermaid Validate
export { handleMermaidValidate } from './mermaid-validate.ts';
export type { MermaidValidateArgs } from './mermaid-validate.ts';

// Source Test
export { handleSourceTest } from './source-test.ts';
export type { SourceTestArgs } from './source-test.ts';

// OAuth Triggers
export {
  handleSourceOAuthTrigger,
  handleGoogleOAuthTrigger,
  handleSlackOAuthTrigger,
  handleMicrosoftOAuthTrigger,
} from './source-oauth.ts';
export type {
  SourceOAuthTriggerArgs,
  GoogleOAuthTriggerArgs,
  SlackOAuthTriggerArgs,
  MicrosoftOAuthTriggerArgs,
} from './source-oauth.ts';

// Credential Prompt
export { handleCredentialPrompt } from './credential-prompt.ts';
export type { CredentialPromptArgs } from './credential-prompt.ts';

// Request User Input
export { handleRequestUserInput } from './request-user-input.ts';

// Load Tools (POO-349 U2b on-demand session-tool loading entry)
export { handleLoadTools, canonicalLoadToolsName, summarizeDescription, rankToolsByQuery, LOAD_TOOLS_TOOL_NAME, LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT, SESSION_TOOL_NAME_PREFIX, LoadToolsArgsSchema } from './load-tools.ts';
export type { LoadToolsArgs } from './load-tools.ts';
// POO-356 Plan A Step 3a: use_tool dispatcher entry names + resident
// bare-name predicate + inline-schema delivery formatting
export { USE_TOOL_TOOL_NAME, USE_TOOL_TOOL_NAME_PREFIXED, isOnDemandResidentBareName, formatInlineToolSchemaEntry } from './load-tools.ts';

// Goal Update (POO-134 structured goal reporting)
export { handleGoalUpdate } from './goal-update.ts';

// Project Context (POO-196 shared project file area; POO-215 distillation)
export { handleProjectContextSearch, handleProjectContextRead, handleProjectContextSuggest } from './project-context.ts';
// POO-376: line-level grep + line-range read handlers
export { handleProjectContextGrep, handleProjectContextReadLines } from './project-context.ts';

// POO-486 U2: the Feishu connector tools
export { handleConnectorFeishuSearch, handleConnectorFeishuFetch, handleConnectorPutToLibrary } from './connector-tools.ts';

// Update Preferences
export { handleUpdatePreferences } from './update-preferences.ts';
export { handleMemorySearch, MEMORY_SEARCH_UNAVAILABLE_TEXT } from './memory-search.ts';
export type { UpdatePreferencesArgs } from './update-preferences.ts';

// Transform Data
export { handleTransformData } from './transform-data.ts';
export type { TransformDataArgs } from './transform-data.ts';

// Script Sandbox
export { handleScriptSandbox } from './script-sandbox.ts';
export type { ScriptSandboxArgs } from './script-sandbox.ts';

// Render Template
export { handleRenderTemplate } from './render-template.ts';
export type { RenderTemplateArgs } from './render-template.ts';

// Render UI (Generative UI inline cards)
export { handleRenderUi } from './render-ui.ts';
export type { RenderUiArgs } from './render-ui.ts';

// Update App Data (Generative UI canvas app data iteration, P1-3)
export { handleUpdateAppData } from './update-app-data.ts';
export type { UpdateAppDataArgs } from './update-app-data.ts';

// Send Developer Feedback
export { handleSendDeveloperFeedback } from './send-developer-feedback.ts';
export type { SendDeveloperFeedbackArgs } from './send-developer-feedback.ts';

// Session Self-Management
export { handleSetSessionLabels } from './set-session-labels.ts';
export type { SetSessionLabelsArgs } from './set-session-labels.ts';
export { handleSetSessionStatus } from './set-session-status.ts';
export type { SetSessionStatusArgs } from './set-session-status.ts';
export { handleGetSessionInfo } from './get-session-info.ts';
export type { GetSessionInfoArgs } from './get-session-info.ts';
export { handleListSessions } from './list-sessions.ts';
export type { ListSessionsArgs } from './list-sessions.ts';

// Task pub/sub (POO-126)
export { handleSubscribeTask } from './task-events.ts';
export type { SubscribeTaskArgs } from './task-events.ts';
export { handleUnsubscribeTask } from './task-events.ts';
export type { UnsubscribeTaskArgs } from './task-events.ts';
export { handleListTaskSubscriptions } from './task-events.ts';
export type { ListTaskSubscriptionsArgs } from './task-events.ts';
export { handleEmitTaskEvent } from './task-events.ts';
export type { EmitTaskEventArgs } from './task-events.ts';

// POO-450 (U6): the file-editor session tools
export { handleEditFileAt, handleOpenFileInSidebar, formatEditFileAtSummary } from './file-edit.ts';

// POO-498 (PA-CHAT): the project automations tools
export {
  handleAutomationsCreate,
  handleAutomationsUpdate,
  handleAutomationsSetEnabled,
  AUTOMATIONS_CREATE_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_SET_ENABLED_TOOL_NAME,
  PROJECT_AUTOMATIONS_TOOL_NAME_SET,
  isProjectAutomationsToolName,
} from './project-automations.ts';
export type { AutomationsCreateArgs, AutomationsUpdateArgs, AutomationsSetEnabledArgs } from './project-automations.ts';

// POO-552 (U6): send_chat_file
export { handleSendChatFile } from './chat-file.ts';
export type { SendChatFileArgs } from '../chat-file-types.ts';

// POO-667 (C0): the 13 capability tool handlers — fail-closed, shared
// facade contract (ctx.getCapabilityTools), one schema source in
// ../capability-types.ts.
export {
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
} from './capabilities.ts';
