/**
 * Claude Context Factory
 *
 * Creates a SessionToolContext implementation for Claude with full access
 * to Electron internals, credential managers, MCP validation, etc.
 *
 * This enables the shared handlers in session-tools-core to work with
 * Claude's full feature set.
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'fs';
import { join, basename } from 'path';
import { CONFIG_DIR } from '../config/paths.ts';
import { isGenerativeUiInlineEnabled, isGenerativeUiCanvasEnabled } from '../config/generative-ui.ts';
import type {
  SessionToolContext,
  SessionToolCallbacks,
  FileSystemInterface,
  CredentialManagerInterface,
  ValidatorInterface,
  LoadedSource,
  StdioMcpConfig,
  StdioValidationResult,
  HttpMcpConfig,
  McpValidationResult,
  ApiTestResult,
  SourceConfig,
  DeveloperFeedback,
} from '@polo-ai/session-tools-core';
import {
  validateConfig,
  validateSource,
  validateAllSources,
  validateStatuses,
  validatePreferences,
  validateAll,
  validateSkill,
  validateWorkspacePermissions,
  validateSourcePermissions,
  validateAllPermissions,
  validateToolIcons,
} from '../config/validators.ts';
import { validateAutomations } from '../automations/index.ts';
import {
  validateMcpConnection as validateMcpConnectionImpl,
  validateStdioMcpConnection as validateStdioMcpConnectionImpl,
} from '../mcp/validation.ts';
import {
  loadSourceConfig as loadSourceConfigImpl,
  saveSourceConfig as saveSourceConfigImpl,
  getSourcePath,
} from '../sources/storage.ts';
import type { FolderSourceConfig, LoadedSource as SharedLoadedSource } from '../sources/types.ts';
import { getSourceCredentialManager } from '../sources/index.ts';
import {
  inferGoogleServiceFromUrl,
  inferSlackServiceFromUrl,
  inferMicrosoftServiceFromUrl,
  type GoogleService,
  type SlackService,
  type MicrosoftService,
} from '../sources/types.ts';
import { isGoogleOAuthConfigured as isGoogleOAuthConfiguredImpl } from '../auth/google-oauth.ts';
import { debug } from '../utils/debug.ts';
import { updatePreferences as updatePreferencesImpl } from '../config/preferences.ts';
import {
  defaultWorkspaceSessionStorage,
  type SessionStorage,
} from '../sessions/session-storage.ts';

// Re-export types that may be needed by consumers
export type { SessionToolContext, SessionToolCallbacks } from '@polo-ai/session-tools-core';

/**
 * Options for creating a Claude context
 */
export interface ClaudeContextOptions {
  sessionId: string;
  workspacePath: string;
  workspaceId: string;
  onPlanSubmitted: (planPath: string) => import('@polo-ai/session-tools-core').PlanSubmitToolOutcome | void | Promise<import('@polo-ai/session-tools-core').PlanSubmitToolOutcome | void>;
  /** POO-565 U8 (Q22): the plan-mode confirmation callback (optional). */
  onPlanModeRequested?: (request: import('@polo-ai/session-tools-core').PlanModeRequestPayload) => Promise<import('@polo-ai/session-tools-core').PlanModeRequestOutcome>;
  onAuthRequest: (request: unknown) => void;
  onQuestionRequested?: (questions: import('@polo-ai/session-tools-core').RequestUserInputQuestionArgs[], generationAtRequest: number) => void | Promise<void>;
  /**
   * POO-331 S3: app-decision asking channel (install_project_skill conflict).
   * The handler awaits the host's durable handoff; the generation was
   * snapshotted at tool-call initiation by the handler and is forwarded as-is.
   */
  onAppDecisionRequested?: (decision: import('@polo-ai/session-tools-core').AppDecisionRequest, generationAtRequest: number) => void | Promise<void>;
  /**
   * POO-134: goal_update report channel (Goal turns only). The handler awaits
   * the host's durable accounting; the generation was snapshotted at tool-call
   * initiation by the handler and is forwarded as-is.
   */
  onGoalUpdateReport?: (report: import('@polo-ai/session-tools-core').GoalUpdateReport, generationAtRequest: number) => void | Promise<void>;
  /**
   * Tool-call-time generation reader: the
   * request_user_input handler invokes this synchronously at initiation and
   * binds the value immutably into the callback chain.
   */
  getTurnGeneration?: () => number;
  /**
   * POO-196: per-call re-authorized project context facade factory. Read by
   * the project_context_* handlers AT TOOL-CALL TIME — a null/absent factory
   * fails the tools closed. Optional: hosts without project context wiring
   * omit it.
   */
  getProjectContext?: () => import('@polo-ai/session-tools-core').ProjectContextFacade | null;
  /**
   * POO-260 U-C6: per-call re-authorized personal-memory channel facade
   * factory (same discipline as getProjectContext). Null/absent = the memory
   * channel is not effective; update_user_preferences keeps legacy behavior.
   */
  getPersonalMemoryChannel?: () => import('@polo-ai/session-tools-core').PersonalMemoryChannelFacade | null;
  /**
   * POO-450 (U6): per-call re-authorized file-edit facade factory. Read by
   * the edit_file_at / open_file_in_sidebar handlers AT TOOL-CALL TIME —
   * a null/absent factory fails the tools closed. Optional: hosts without
   * the file-editor bridge omit it.
   */
  getFileEditAt?: () => import('@polo-ai/session-tools-core').FileEditAtFacade | null;
  /**
   * POO-486 U2: per-call re-authorized connector facade factory. Read by the
   * connector_* handlers AT TOOL-CALL TIME — a null/absent factory fails the
   * tools closed (未连接). Optional: hosts without the connector bridge omit
   * it.
   */
  getConnectorTools?: () => import('@polo-ai/session-tools-core').ConnectorToolsFacade | null;
  /**
   * POO-667 C0 (wired by POO-673 C1 / C7-D1): per-call re-authorized
   * capability facade factory. Read by the 13 capability tool handlers AT
   * TOOL-CALL TIME — a null/absent factory fails the tools closed with plain
   * words (本回合没有开启 Polo 能力工具). Optional: hosts without the
   * capability registry bridge omit it.
   */
  getCapabilityTools?: () => import('@polo-ai/session-tools-core').CapabilityToolsFacade | null;
  /**
   * POO-498 (PA-CHAT): per-call project automations facade factory. Read by
   * the automations_* handlers AT TOOL-CALL TIME — null/absent fails the
   * tools closed (只有在项目对话里才能设置). Optional: hosts without the
   * automations bridge omit it.
   */
  getProjectAutomations?: () => import('@polo-ai/session-tools-core').ProjectAutomationsFacade | null;
  /**
   * POO-361: invoked when a session tool rejects its arguments (strict
   * validation after UI-metadata stripping). Observability only — the handler
   * still returns the readable error to the model itself. Optional: hosts
   * without diagnostic wiring omit it.
   */
  onArgsRejected?: (info: import('@polo-ai/session-tools-core').SessionToolArgsRejectedInfo) => void;
  sessionStorage?: SessionStorage;
  workingDirectory?: string;
  /**
   * POO-205 C5-fix (§5 X7): the session's ACTUAL store directory when the
   * host knows it (a project session's `project-sessions/<projectId>/sessions/<id>`
   * — `BaseAgent.resolveSessionDir()`'s value). When present, `sessionPath`,
   * `dataPath` and `plansFolderPath` derive from it verbatim instead of the
   * workspace-root layout, so generate_app artifacts land beside the session's
   * own session.jsonl and the storage-twin gates in the Electron main find
   * them. Absent → the legacy `{workspace.rootPath}/sessions/{id}` composition.
   */
  sessionDir?: string;
}

/**
 * Create a SessionToolContext for Claude with full capabilities.
 *
 * This provides:
 * - Full file system access
 * - Full Zod validators
 * - Credential manager with keychain access
 * - MCP connection validation
 * - Icon management
 */
export function createClaudeContext(options: ClaudeContextOptions): SessionToolContext {
  const { sessionId, workspacePath, workspaceId, onPlanSubmitted, onPlanModeRequested, onAuthRequest, onQuestionRequested, onAppDecisionRequested, onGoalUpdateReport, getTurnGeneration, getProjectContext, getFileEditAt, getConnectorTools, getCapabilityTools, getPersonalMemoryChannel, getProjectAutomations, onArgsRejected } = options;
  const sessionStorage = options.sessionStorage ?? defaultWorkspaceSessionStorage;

  // File system implementation
  const fs: FileSystemInterface = {
    exists: (path: string) => existsSync(path),
    readFile: (path: string) => readFileSync(path, 'utf-8'),
    readFileBuffer: (path: string) => readFileSync(path),
    writeFile: (path: string, content: string) => writeFileSync(path, content, 'utf-8'),
    isDirectory: (path: string) => existsSync(path) && statSync(path).isDirectory(),
    readdir: (path: string) => readdirSync(path),
    stat: (path: string) => {
      const stats = statSync(path);
      return {
        size: stats.size,
        isDirectory: () => stats.isDirectory(),
      };
    },
  };

  // Callbacks implementation
  const callbacks: SessionToolCallbacks = {
    onPlanSubmitted,
    // POO-565 U8 (Q22): the plan-mode confirmation callback (optional).
    onPlanModeRequested,
    onAuthRequest: (request) => onAuthRequest(request),
    ...(onQuestionRequested ? { onQuestionRequested } : {}),
    ...(onAppDecisionRequested ? { onAppDecisionRequested } : {}),
    ...(onGoalUpdateReport ? { onGoalUpdateReport } : {}),
  };

  // Validators implementation
  const validators: ValidatorInterface = {
    validateConfig: () => validateConfig(),
    validateSource: (wsPath: string, slug: string) => validateSource(wsPath, slug),
    validateAllSources: (wsPath: string) => validateAllSources(wsPath),
    validateStatuses: (wsPath: string) => validateStatuses(wsPath),
    validatePreferences: () => validatePreferences(),
    validatePermissions: (wsPath: string, sourceSlug?: string) => {
      if (sourceSlug) {
        return validateSourcePermissions(wsPath, sourceSlug);
      }
      return validateAllPermissions(wsPath);
    },
    validateAutomations: (wsPath: string) => validateAutomations(wsPath),
    validateToolIcons: () => validateToolIcons(),
    validateAll: (wsPath: string) => validateAll(wsPath),
    validateSkill: (wsPath: string, slug: string) => validateSkill(wsPath, slug),
  };

  // Credential manager adapter
  const credentialManager: CredentialManagerInterface = {
    hasValidCredentials: async (source: LoadedSource): Promise<boolean> => {
      const mgr = getSourceCredentialManager();
      // Convert to shared type (guide not needed for credential operations)
      const sharedSource: SharedLoadedSource = {
        config: source.config as unknown as FolderSourceConfig,
        guide: null,
        folderPath: source.folderPath,
        workspaceRootPath: source.workspaceRootPath,
        workspaceId: source.workspaceId,
      };
      const token = await mgr.getToken(sharedSource);
      return !!token;
    },
    getToken: async (source: LoadedSource): Promise<string | null> => {
      const mgr = getSourceCredentialManager();
      const sharedSource: SharedLoadedSource = {
        config: source.config as unknown as FolderSourceConfig,
        guide: null,
        folderPath: source.folderPath,
        workspaceRootPath: source.workspaceRootPath,
        workspaceId: source.workspaceId,
      };
      return mgr.getToken(sharedSource);
    },
    refresh: async (source: LoadedSource): Promise<string | null> => {
      const mgr = getSourceCredentialManager();
      const sharedSource: SharedLoadedSource = {
        config: source.config as unknown as FolderSourceConfig,
        guide: null,
        folderPath: source.folderPath,
        workspaceRootPath: source.workspaceRootPath,
        workspaceId: source.workspaceId,
      };
      return mgr.refresh(sharedSource);
    },
  };

  // MCP validation
  const validateStdioMcpConnection = async (config: StdioMcpConfig): Promise<StdioValidationResult> => {
    try {
      const result = await validateStdioMcpConnectionImpl(config);
      return {
        success: result.success,
        error: result.error,
        toolCount: result.tools?.length,
        toolNames: result.tools,
        serverName: result.serverInfo?.name,
        serverVersion: result.serverInfo?.version,
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Validation failed' };
    }
  };

  const validateMcpConnection = async (config: HttpMcpConfig): Promise<McpValidationResult> => {
    try {
      const result = await validateMcpConnectionImpl({
        mcpUrl: config.url,
        mcpTransport: config.transport,
        mcpHeaders: config.headers,
        mcpAccessToken: config.accessToken,
      });
      return {
        success: result.success,
        error: result.error,
        needsAuth: result.errorType === 'needs-auth',
        toolCount: result.tools?.length,
        toolNames: result.tools,
        serverName: result.serverInfo?.name,
        serverVersion: result.serverInfo?.version,
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Validation failed' };
    }
  };

  // Build context
  const context: SessionToolContext = {
    sessionId,
    workspacePath,
    getTurnGeneration,
    getProjectContext,
    ...(getPersonalMemoryChannel ? { getPersonalMemoryChannel } : {}),
    ...(getFileEditAt ? { getFileEditAt } : {}),
    ...(getConnectorTools ? { getConnectorTools } : {}),
    ...(getCapabilityTools ? { getCapabilityTools } : {}),
    ...(getProjectAutomations ? { getProjectAutomations } : {}),
    onArgsRejected,
    get sourcesPath() { return join(workspacePath, 'sources'); },
    get skillsPath() { return join(workspacePath, 'skills'); },
    // POO-205 C5-fix (§5 X7): a host-provided sessionDir (the project store)
    // IS the session directory — every per-session folder derives from it,
    // mirroring SessionStorage's own composition (`<session>/data`,
    // `<session>/plans`) rather than re-deriving from the workspace root.
    ...(options.sessionDir
      ? {
          plansFolderPath: join(options.sessionDir, 'plans'),
          sessionPath: options.sessionDir,
          dataPath: join(options.sessionDir, 'data'),
        }
      : {
          plansFolderPath: sessionStorage.getPlansPath(workspacePath, sessionId),
          sessionPath: sessionStorage.getSessionPath(workspacePath, sessionId),
          dataPath: sessionStorage.getDataPath(workspacePath, sessionId),
        }),
    // Live generativeUI.inline state for the render_ui handler's call-time
    // re-check (mid-session disable takes effect on the next tool call).
    isRenderUiEnabled: () => isGenerativeUiInlineEnabled(),
    // Same for the generativeUI.canvas state and the generate_app handler.
    isGenerateAppEnabled: () => isGenerativeUiCanvasEnabled(),
    credentialIsolation: sessionStorage.owner === 'cli',
    workingDirectory: options.workingDirectory,
    callbacks,
    fs,
    validators,
    credentialManager,
    updatePreferences: (updates: Record<string, unknown>) => {
      updatePreferencesImpl(updates as any);
    },
    submitFeedback: (feedback: DeveloperFeedback) => {
      const feedbackDir = join(CONFIG_DIR, 'feedback');
      mkdirSync(feedbackDir, { recursive: true });
      const filePath = join(feedbackDir, `${feedback.id}.json`);
      writeFileSync(filePath, JSON.stringify(feedback, null, 2), 'utf-8');
      debug('claude-context', `Developer feedback written to ${filePath}`);
    },
    // Source management
    loadSourceConfig: (sourceSlug: string): SourceConfig | null => {
      const config = loadSourceConfigImpl(workspacePath, sourceSlug);
      return config as unknown as SourceConfig | null;
    },
    saveSourceConfig: (source: SourceConfig) => {
      saveSourceConfigImpl(workspacePath, source as unknown as FolderSourceConfig);
    },

    // Service inference
    inferGoogleService: (url?: string): GoogleService | undefined => {
      return inferGoogleServiceFromUrl(url);
    },
    inferSlackService: (url?: string): SlackService | undefined => {
      return inferSlackServiceFromUrl(url);
    },
    inferMicrosoftService: (url?: string): MicrosoftService | undefined => {
      return inferMicrosoftServiceFromUrl(url);
    },

    // OAuth config check
    isGoogleOAuthConfigured: (clientId?: string, clientSecret?: string): boolean => {
      return isGoogleOAuthConfiguredImpl(clientId, clientSecret);
    },

    // MCP validation
    validateStdioMcpConnection,
    validateMcpConnection,

    // Icon helpers (simplified - full implementation would use logo.ts)
    isIconUrl: (value: string): boolean => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    },

    deriveServiceUrl: (source: SourceConfig): string | null => {
      if (source.type === 'api' && source.api?.baseUrl) {
        try {
          const url = new URL(source.api.baseUrl);
          return `${url.protocol}//${url.hostname}`;
        } catch {
          return null;
        }
      }
      if (source.type === 'mcp' && source.mcp?.url) {
        try {
          const url = new URL(source.mcp.url);
          return `${url.protocol}//${url.hostname}`;
        } catch {
          return null;
        }
      }
      return null;
    },

    // Session self-management bindings are attached externally via
    // attachSessionSelfManagementBindings() — not part of the factory.
  };

  return context;
}
