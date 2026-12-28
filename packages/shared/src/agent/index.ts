// Export ClaudeAgent (renamed from PoloAi) and backward-compatible aliases
export * from './claude-agent.ts';
export * from './conversation-summary.ts';

// Export PiAgent for direct use
export { PiAgent, PiBackend } from './pi-agent.ts';
export * from './errors.ts';
export * from './options.ts';
export type { BrowserFastDeciderFn, FastDeciderInput, FastDeciderResult } from './browser-fast-decider.ts';
export { createBrowserFastDecider } from './browser-fast-decider.ts';

// Export session-scoped-tools - tools scoped to a specific session
export {
  // Session-scoped tools provider
  getSessionScopedTools,
  cleanupSessionScopedTools,
  // Plan file management
  getSessionPlansDir,
  getLastPlanFilePath,
  clearPlanFileState,
  isPathInPlansDir,
  // Callback registry for session-scoped tool notifications
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  installSessionScopedToolCallbackGuard,
  // Types
  type SessionScopedToolCallbacks,
  type BrowserPaneFns,
  // Auth request types (unified auth flow)
  type AuthRequest,
  type AuthRequestType,
  type AuthResult,
  type CredentialAuthRequest,
  type McpOAuthAuthRequest,
  type GoogleOAuthAuthRequest,
  type SlackOAuthAuthRequest,
  type MicrosoftOAuthAuthRequest,
  type CredentialInputMode,
} from './session-scoped-tools.ts';

// Export mode-manager - Centralized mode management
export {
  // Permission Mode API (primary)
  getPermissionMode,
  setPermissionMode,
  // POO-565: plan-mode overlay API
  getPlanMode,
  setPlanMode,
  togglePlanMode,
  restorePermissionState,
  subscribeModeChanges,
  PERMISSION_MODE_CONFIG,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_CYCLABLE_PERMISSION_MODES,
  type PermissionMode,
  type PermissionGate,
  isReadOnlyEnforced,
  READ_ONLY_PROBE,
  READ_ONLY_MODE_LABEL,
  type PermissionModeCanonical,
  toCanonicalPermissionMode,
  parsePermissionMode,
  getModeState,
  hydratePreviousPermissionMode,
  getPermissionModeDiagnostics,
  initializeModeState,
  cleanupModeState,
  // Tool blocking (centralized)
  shouldAllowToolInMode,
  blockWithReason,
  // Session state (lightweight per-message injection)
  getSessionState,
  formatSessionState,
  // Mode manager singleton (for advanced use cases)
  modeManager,
  // Default Explore mode patterns (for UI display)
  SAFE_MODE_CONFIG,
  // Types
  type ModeState,
  type ModeCallbacks,
  type ModeConfig,
  type PermissionModeChangedBy,
} from './mode-manager.ts';

// Export plan types
export type { Plan, PlanStep, PlanState } from './plan-types.ts';

// Export thinking-levels - extended reasoning configuration
export {
  type ThinkingLevel,
  type ThinkingLevelDefinition,
  THINKING_LEVELS,
  DEFAULT_THINKING_LEVEL,
  getThinkingTokens,
  getThinkingLevelNameKey,
  isValidThinkingLevel,
} from './thinking-levels.ts';

// Export permissions-config - customizable permissions per workspace/source (permissions.json)
export {
  // Parser and validation
  parsePermissionsJson,
  validatePermissionsConfig,
  PermissionsConfigSchema,
  // API endpoint checking
  isApiEndpointAllowed,
  // Storage functions
  loadWorkspacePermissionsConfig,
  loadSourcePermissionsConfig,
  getWorkspacePermissionsPath,
  getSourcePermissionsPath,
  // Raw load/save (for CLI CRUD)
  loadRawWorkspacePermissions,
  loadRawSourcePermissions,
  saveWorkspacePermissions,
  saveSourcePermissions,
  // App-level default permissions (at ~/.polo-ai/permissions/)
  getAppPermissionsDir,
  ensureDefaultPermissions,
  loadDefaultPermissions,
  // Cache singleton
  permissionsConfigCache,
  // Types
  type ApiEndpointRule,
  type CompiledApiEndpointRule,
  type PermissionsCustomConfig,
  type PermissionsConfigFile,
  type MergedPermissionsConfig,
  type PermissionsContext,
} from './permissions-config.ts';

// Export BaseAgent - shared abstract class for all agent backends
export {
  BaseAgent,
  // Mini agent configuration (centralized for all backends)
  type MiniAgentConfig,
  MINI_AGENT_TOOLS,
  MINI_AGENT_MCP_KEYS,
  type SpawnSessionRequest,
  type SpawnSessionResult,
} from './base-agent.ts';

// Export backend abstraction - unified interface for AI agents
// This module enables switching between Claude (Anthropic) and Pi agents
export {
  // Factory (createAgent is the preferred name, createBackend is kept for backward compat)
  createBackend,
  createAgent,
  detectProvider,
  getAvailableProviders,
  // Types
  type AgentBackend,
  type AgentProvider,
  type BackendConfig,
  type PermissionCallback,
  type PlanCallback,
  type AuthCallback,
  type SourceChangeCallback,
  type SourceActivationCallback,
  type ChatOptions,
  type RecoveryMessage,
  type SdkMcpServerConfig as BackendMcpServerConfig,
  // Enums
  AbortReason as BackendAbortReason,
} from './backend/index.ts';

// Export core utilities for shared agent logic
export * from './core/index.ts';

// Export browser tool name normalization helpers
export {
  LEGACY_BROWSER_TOOL_ALIASES,
  normalizeCanonicalBrowserToolName,
  normalizeBrowserToolName,
  isCanonicalBrowserToolName,
  isBrowserToolNameOrAlias,
} from './browser-tool-names.ts';

// Export PowerShell validator root setter (for Electron startup on Windows)
export { setPowerShellValidatorRoot } from './powershell-validator.ts';

// POO-286: main-assistant host tools — strict session working-directory
// boundary, executor/visibility port, adapter entry, publish confirmation gate
export {
  ASSISTANT_HOST_TOOL_NAMES,
  isAssistantHostToolName,
  setAssistantHostToolsAvailable,
  assistantHostToolsAvailable,
  executeAssistantHostTool,
  meteringUnconfirmedHint,
  messageCarriesMeteringHint,
  HostActionConfirmationGate,
} from './assistant-host-tools.ts';
export type {
  HostToolText,
  SessionFileSaveResult,
  ExecuteHostToolFn,
  SaveSessionFileFn,
  AssistantSettlement,
  AssistantImageFile,
  AssistantImageItemResult,
  AssistantHostToolExecutor,
  HostActionConfirmationRequest,
} from './assistant-host-tools.ts';
export {
  openSessionWorkdir,
  resolveSessionWorkdirPath,
  readSessionWorkdirFile,
  writeSessionWorkdirFile,
  collectSessionWorkdirFiles,
  sessionWorkdirPathContains,
  SessionWorkdirError,
} from './session-workdir.ts';
export type {
  SessionWorkdir,
  SessionWorkdirErrorCode,
  SessionWorkdirPathIntent,
  ResolvedSessionWorkdirPath,
} from './session-workdir.ts';
