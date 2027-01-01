import { query, createSdkMcpServer, tool, AbortError, type Query, type SDKUserMessage, type SDKAssistantMessageError, type Options } from '@anthropic-ai/claude-agent-sdk';
import { getDefaultOptions, resetClaudeConfigCheck } from './options.ts';
// Local type for SDK user message content blocks (text, image, document)
// Replaces import from @anthropic-ai/sdk/resources — keeps SDK as agent-only dependency
type ContentBlockParam =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: string; data: string } };
import { z } from 'zod';
import { formatProjectContextSystemAppend, getSystemPrompt } from '../prompts/system.ts';
import { BaseAgent, type MiniAgentConfig, MINI_AGENT_TOOLS, MINI_AGENT_MCP_KEYS } from './base-agent.ts';
import type { BackendConfig, PostInitResult, PermissionRequestType, SdkMcpServerConfig } from './backend/types.ts';
// Plan types are used by UI components; not needed in polo-ai.ts since Safe Mode is user-controlled
import { parseError, type AgentError } from './errors.ts';
import { mapClaudeSdkAssistantError, type ClaudeSdkApiError } from './claude-sdk-error-mapper.ts';
import { runErrorDiagnostics } from './diagnostics.ts';
import { loadStoredConfig, loadConfigDefaults, type Workspace, type AuthType, getDefaultLlmConnection, getLlmConnection } from '../config/storage.ts';
import { getValidClaudeOAuthToken } from '../auth/state.ts';
import {
  captureManagedAnthropicAuthEnvSnapshot,
  clearClaudeBedrockRoutingEnvVars,
  CLAUDE_BEDROCK_ROUTING_ENV_KEYS,
  restoreManagedAnthropicAuthEnvSnapshot,
  resolveAuthEnvVars,
} from '../config/llm-connections.ts';
import type { McpClientPool } from '../mcp/mcp-pool.ts';
import { loadPlanFromPath, type SessionConfig as Session } from '../sessions/storage.ts';
import { DEFAULT_MODEL, isClaudeModel, getDefaultSummarizationModel, getModelContextWindow } from '../config/models.ts';
import {
  getCredentialManager,
  startInvocationCredentialProxy,
  type InvocationCredentialProxy,
} from '../credentials/index.ts';
import { loadPreferences, formatPreferencesForPrompt, resolveLegacyNotesFrozen, resolveNotesScopeKey, resolvePromptIdentityName, getCoAuthorPreference } from '../config/preferences.ts';
import type { FileAttachment } from '../utils/files.ts';
import { attachmentPromptLines } from './attachment-prompt-lines.ts';
import type { LLMQueryRequest, LLMQueryOptions, LLMQueryResult } from './llm-tool.ts';
import { consumeLlmQueryMessages } from './claude-llm-query.ts';
import { debug } from '../utils/debug.ts';
import { guardLargeResult } from '../utils/large-response.ts';
import { SourceActivationDrainController } from './source-activation-drain.ts';
import { sanitizeShellToolInput } from './tool-env-sanitizer.ts';
// POO-534 出场① 的系统兜底提示（与 Pi 通道共用的纯判定与固定文案）。
import { BATCH_DELEGATE_NUDGE_TEXT, judgeBatchDelegateNudge } from './delegate/batch-nudge.ts';
import { resolveDelegateRuntimeParams } from './delegate/runtime-params.ts';
// POO-535 换脑·两通道一致：脑子收场的状态判定（与 Pi worker 的
// delegate-run 同词表同优先级）＋脑子的结构性收窄工具集（读围栏、
// 数据源代理、显式排除名单）。
import { classifyBrainFailure, decideBrainRunOutcomeStatus } from './delegate/brain-status.ts';
import {
  createDelegateBrainProxyServer,
  DELEGATE_BRAIN_SDK_TOOL_BY_KIND,
  delegateBrainDisallowedToolsForGranted,
  guardDelegateBrainReadPath,
  sdkBrainToolsForKinds,
  visibleDelegateBrainDataSourceNames,
} from './claude-delegate-brain.ts';
import {
  normalizeDelegateCapability,
  type DelegateRunRequest,
  type DelegateResultMessage,
  type DelegateSubactivityEvent,
  type DelegateToolCallCounts,
  type DelegateToolResult,
} from './delegate/contract.ts';
import { builtinToolKinds, delegateProxyToolName } from './delegate/toolset.ts';
import { guardBrainBashCommand } from './delegate/brain-bash-guard.ts';
import { SESSION_TOOL_REGISTRY, type SessionToolContext } from '@polo-ai/session-tools-core';
import {
  getLastPlanFilePath,
  clearPlanFileState,
  registerSessionScopedToolCallbacks,
  getSessionScopedTools,
  createClaudeSessionToolContext,
  cleanupSessionScopedTools,
  type AuthRequest,
} from './session-scoped-tools.ts';
import { sessionAllowsProjectAutomations, sessionMemoryChannelActive } from './session-scoped-tool-callback-registry.ts';
import type { SessionScopedToolCallbackLease } from './session-scoped-tool-callback-registry.ts';
import { type AutomationSystem, type SdkAutomationCallbackMatcher } from '../automations/index.ts';
import {
  getPermissionMode,
  getPlanMode,
  getPermissionModeDiagnostics,
  setPermissionMode,
  initializeModeState,
  blockWithReason,
  type PermissionMode,
  PERMISSION_MODE_CONFIG,
  SAFE_MODE_CONFIG,
} from './mode-manager.ts';
import { getLastApiError } from '../interceptor-common.ts';
import { guardCanonicalToolHook } from './canonical-tool-hook.ts';
import { buildSystemPermissionHookOutput } from './core/system-permission-hint.ts';
import { extractWorkspaceSlug } from '../utils/workspace.ts';
import {
  ConfigWatcher,
  createConfigWatcher,
  type ConfigWatcherCallbacks,
} from '../config/watcher.ts';
// Centralized PreToolUse pipeline
import {
  runPreToolUseChecks,
  type PreToolUseCheckResult,
  BUILT_IN_TOOLS,
} from './core/pre-tool-use.ts';
import {
  applyPermissionDecision,
  isUnattendedGatedPromptType,
  permissionDenialReason,
  requestDeniedReason,
  unattendedRequestReason,
  type ApplyPermissionDecisionInput,
} from './core/permission-decision.ts';
import type { RememberedGrant } from './core/remembered-grants.ts';
import type { PermissionGrantOptions } from '@polo-ai/core/types';
import { getRtkPath } from './core/rtk-detector.ts';
import { getRtkEnabled } from '../config/storage.ts';
import type { RtkContext } from './core/rtk-rewrite.ts';
import { type ThinkingLevel, THINKING_TO_EFFORT, getThinkingTokens, DEFAULT_THINKING_LEVEL } from './thinking-levels.ts';
import { generateConversationSummary } from './conversation-summary.ts';
import type { LoadedSource } from '../sources/types.ts';
import { sourceNeedsAuthentication } from '../sources/credential-manager.ts';
import type {
  AgentBackend,
  ChatOptions,
  PermissionCallback,
  PlanCallback,
  AuthCallback,
  SourceChangeCallback,
  SourceActivationCallback,
} from './backend/types.ts';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join as joinPath } from 'node:path';
import {
  isExistingDirectory,
  extractSdkReportedBinaryPath,
  isSpawnEnoent as detectSpawnEnoent,
} from './spawn-helpers.ts';
import { IMAGE_LIMITS } from '../utils/files.ts';

/** Image extensions that may need size-guard in PreToolUse (matches Read tool's image detection) */
const IMAGE_READ_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff']);

// Re-export permission mode functions for application usage
export {
  // Permission mode API
  getPermissionMode,
  setPermissionMode,
  subscribeModeChanges,
  type PermissionMode,
  PERMISSION_MODE_CONFIG,
} from './mode-manager.ts';
// Documentation is served via local files at ~/.polo-ai/docs/

// Import and re-export AgentEvent from core (single source of truth)
import type { AgentEvent } from '@polo-ai/core/types';
export type { AgentEvent };

// Stateless tool matching — pure functions for SDK message → AgentEvent conversion
import { ToolIndex } from './tool-matching.ts';

// Claude event adapter — extracts SDK message → AgentEvent conversion into testable class
import { ClaudeEventAdapter, buildWindowsSkillsDirError as buildWindowsSkillsDirErrorFn } from './backend/claude/event-adapter.ts';

// Re-export types for UI components
export type { LoadedSource } from '../sources/types.ts';

// Import and re-export AbortReason and RecoveryMessage from core module (single source of truth)
// Re-exported for backwards compatibility with existing imports from claude-agent.ts
import { AbortReason, type RecoveryMessage } from './core/index.ts';
export { AbortReason, type RecoveryMessage };

/** File extensions that can be converted to readable text by CLI tools. */
const CONVERTIBLE_FILE_HINTS: Record<string, string> = {
  pdf: 'markitdown or pdf-tool extract',
  docx: 'markitdown', xlsx: 'markitdown or xlsx-tool read', pptx: 'markitdown or pptx-tool extract',
  doc: 'markitdown', xls: 'markitdown', ppt: 'markitdown',
  msg: 'markitdown', eml: 'markitdown', rtf: 'markitdown',
  ics: 'ical-tool read',
};

export function resolveClaudeThinkingOptions(args: {
  thinkingLevel: ThinkingLevel;
  model: string;
  providerType?: BackendConfig['providerType'];
  minimizeThinking: boolean;
}): Partial<Options> {
  const { thinkingLevel, model, providerType, minimizeThinking } = args;
  const isClaude = isClaudeModel(model);
  const effort = THINKING_TO_EFFORT[thinkingLevel];
  const isHaiku = model.toLowerCase().includes('haiku');
  const supportsAdaptiveThinking = isClaude && !isHaiku;

  if (minimizeThinking || !isClaude || !effort) {
    return supportsAdaptiveThinking
      ? { thinking: { type: 'disabled' as const } }
      : { maxThinkingTokens: 0 };
  }

  if (supportsAdaptiveThinking) {
    return {
      thinking: { type: 'adaptive' as const },
      effort,
    };
  }

  return {
    maxThinkingTokens: getThinkingTokens(thinkingLevel, model),
  };
}

/**
 * The blocked built-in tool names for a Claude turn, composed by the
 * session's per-turn delegate verdict.
 *
 * POO-535（审查裁决 13）: `'Task'` and `'Agent'` are disallowed ONLY on a
 * turn the session layer armed with `allowDelegate` — the native subagent
 * paths close exactly when the unified brain path opens, and a session
 * without the delegate policy keeps its pre-upgrade surface (the rollback
 * switch means "back to baseline"; Q13: only an armed turn carries the
 * unified behavior). The names stay in `PARENT_TASK_TOOLS`
 * (utils/toolNames.ts) for old-session replay grouping — only the LIVE tool
 * surface is gated here. Exported pure so claude-delegate.test.ts pins both
 * states.
 */
export function claudeDisallowedTools(allowDelegate: boolean): string[] {
  return [
    // Block SDK tools that require UI we don't have:
    // - EnterPlanMode/ExitPlanMode: We use safe mode instead (user-controlled via UI)
    // - AskUserQuestion: Requires interactive UI to show question options to user
    'EnterPlanMode',
    'ExitPlanMode',
    'AskUserQuestion',
    'Skill',
    // POO-535: on an armed turn the native subagent paths are off —
    // `delegate` is the only brain path (one coordinator, one whitelist,
    // one record/settlement lane).
    ...(allowDelegate ? ['Task', 'Agent'] : []),
  ];
}

/**
 * POO-535 (H2): the backend-executed session tools the Claude adapter lets
 * through PreToolUse — they run in-process via the SDK MCP server (the real
 * gates are the per-turn allowDelegate flag + the coordinator's tier
 * re-judgment). `delegate_intercept` joins call_llm/spawn_session: card 3
 * produced the pipeline entry, this decision is the Claude half of the
 * two-channel release (without it the delegate call is intercepted as an
 * ordinary session tool and never reaches the coordinator). Exported pure so
 * the claude half of delegate-pre-tool-use is testable.
 */
export function isClaudeInProcessSessionToolIntercept(checkType: string): boolean {
  return (
    checkType === 'call_llm_intercept'
    || checkType === 'spawn_session_intercept'
    || checkType === 'delegate_intercept'
  );
}

/**
 * POO-535（审查阻塞 4）: what the PreToolUse hook does with an UNDELIVERED
 * steer when it lands on one of the in-process session-tool intercepts.
 *
 * - `delegate` → `blockDelegateForSteer`: the user just redirected the turn;
 *   letting the brain run on superseded work and only then surfacing the
 *   steer wastes spend, so THIS delegate call is blocked
 *   with the steer text as the reason — the model pivots immediately (the
 *   same semantics as the ordinary allow-branch injection, one call earlier).
 * - `call_llm` / `spawn_session` → `allowWithSteerContext`: those calls are
 *   short; keep their historical plain-allow behavior but deliver the steer
 *   as additionalContext instead of silently dropping it.
 *
 * Exported pure so the steer-on-intercept behavior is testable.
 */
export function claudeDelegateSteerDecision(
  steerPending: boolean,
  checkType: string,
): 'proceed' | 'allowWithSteerContext' | 'blockDelegateForSteer' {
  if (!steerPending) return 'proceed';
  if (checkType === 'delegate_intercept') return 'blockDelegateForSteer';
  if (checkType === 'call_llm_intercept' || checkType === 'spawn_session_intercept') {
    return 'allowWithSteerContext';
  }
  return 'proceed';
}

/** The steer text injected/blocked-with when a steer lands on an intercept. */
export function claudeSteerInterceptReason(steerMessage: string): string {
  return `STOP. The user just sent a new message while you were working. Do not delegate or call further tools. Address their message instead:\n\n${steerMessage}`;
}

export interface ClaudeAgentConfig {
  workspace: Workspace;
  session?: Session;           // Current session (primary isolation boundary)
  sessionStorage?: BackendConfig['sessionStorage'];
  canonicalSkills?: BackendConfig['canonicalSkills'];
  onImageResize?: BackendConfig['onImageResize'];
  mcpToken?: string;           // Override token (for testing)
  model?: string;
  thinkingLevel?: ThinkingLevel; // Initial thinking level (defaults to the built-in DEFAULT_THINKING_LEVEL, 'max')
  onSdkSessionIdUpdate?: (sdkSessionId: string) => void;  // Callback when SDK session ID is captured
  onSdkSessionIdCleared?: () => void;  // Callback when SDK session ID is cleared (e.g., after failed resume)
  /**
   * Callback when branch-fork metadata is invalidated (parent cwd missing on this machine,
   * or SDK fork spawn failed). Clears branchFromSdk* + sdkSessionId atomically.
   * See BackendConfig.onBranchForkInvalidated for details.
   */
  onBranchForkInvalidated?: () => void;
  /**
   * Callback to get recent messages for recovery context.
   * Called when SDK resume fails and we need to inject previous conversation context into retry.
   * Returns last N user/assistant message pairs for context injection.
   */
  getRecoveryMessages?: () => RecoveryMessage[];
  /** All parent messages for branch fork fallback (summarized via mini on fork failure). */
  getBranchFallbackMessages?: () => RecoveryMessage[];
  /** Branch seed messages for seeded-fresh-session context strategy. */
  getBranchSeedMessages?: () => RecoveryMessage[];
  /** Mark branch seed as applied (called after first injection). */
  markBranchSeedApplied?: () => void;
  /** Get transferred session summary for cross-server session context. */
  getTransferredSessionSummary?: () => string | null;
  /** Mark transferred session summary as applied. */
  markTransferredSessionSummaryApplied?: () => void;
  isHeadless?: boolean;        // Running in headless mode (disables interactive tools)
  /** Skip agent-level config file watching (server already owns a workspace-level watcher) */
  skipConfigWatcher?: boolean;
  debugMode?: {                // Debug mode configuration (when running in dev)
    enabled: boolean;          // Whether debug mode is active
    logFilePath?: string;      // Path to the log file for querying
  };
  /** System prompt preset for mini agents ('default' | 'mini' or custom string) */
  systemPromptPreset?: 'default' | 'mini' | string;
  /** Workspace-level AutomationSystem instance (shared across all agents in the workspace) */
  automationSystem?: AutomationSystem;
  /**
   * Per-session environment variable overrides for the SDK subprocess.
   * Used to pass connection-specific config like ANTHROPIC_BASE_URL that
   * must not be clobbered by concurrent sessions.
   */
  envOverrides?: Record<string, string>;
  /** Mini/utility model for summarization, title generation, and mini completions. */
  miniModel?: string;
  /** Centralized MCP client pool for source tool execution. */
  mcpPool?: McpClientPool;
  /** LLM connection slug for credential lookup in postInit(). */
  connectionSlug?: string;
  /** Enable 1M context window for Opus 4.7. Default: true. Set false to use 200K and conserve usage limits. */
  enable1MContext?: boolean;
  /**
   * R52-B/R53: immutable runtime owner token for session-scoped callback
   * ownership. Optional at the type level (bare test constructions), but the
   * constructor FAILS CLOSED without it — the registry's owner-bearing APIs
   * have no token-less path.
   */
  sessionCallbackOwnerToken?: string;
  /**
   * POO-667 C0 (wired by POO-673 C1 / C7-D1): host-injected per-call
   * re-authorized capability facade factory. MUST survive the constructor's
   * BackendConfig copy (backendConfig rebuild below) — dropped fields leave
   * `this.getCapabilityTools` null and the 13 capability handlers fail
   * closed on every Claude-backend turn.
   */
  getCapabilityTools?: () => import('@polo-ai/session-tools-core').CapabilityToolsFacade | null;
  /**
   * R51/R53: notified with the exact named lease returned by the
   * constructor's registration so the SessionManager can re-bind its owned
   * lease without re-reading the registry. Shared contract — no anonymous
   * redeclaration.
   */
  onSessionCallbackLeaseChanged?: (lease: SessionScopedToolCallbackLease) => void;
}

// Permission request tracking
interface PendingPermission {
  resolve: (allowed: boolean, alwaysAllow?: boolean) => void;
  toolName: string;
  command: string;
  baseCommand: string;
  type?: 'bash' | 'safe_mode' | 'local_folder_access' | 'computer_search' | 'catastrophic_command' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval';  // Type of permission request
  /**
   * POO-365: 'local_folder_access' only — the personal folder keys ("Always
   * Allow" writes these into the per-session folder memory; the legacy
   * command whitelist resolution is never invoked for this type).
   */
  folderKeys?: string[];
  /** POO-425 (rule 14): which remember levels the card offered. */
  grant?: PermissionGrantOptions;
  /** POO-425: what 「始终允许」 writes into the project store. */
  rememberKey?: Omit<RememberedGrant, 'createdAt'>;
}

// Dangerous commands that should always require permission (never auto-allow)
const DANGEROUS_COMMANDS = new Set([
  'rm', 'rmdir', 'sudo', 'su', 'chmod', 'chown', 'chgrp',
  'mv', 'cp', 'dd', 'mkfs', 'fdisk', 'parted',
  'kill', 'killall', 'pkill',
  'reboot', 'shutdown', 'halt', 'poweroff',
  'curl', 'wget', 'ssh', 'scp', 'rsync',
  'git push', 'git reset', 'git rebase', 'git checkout',
]);

// ============================================================
// R54: PROCESS-GLOBAL CREDENTIAL ENV COORDINATION
// ============================================================
// The desktop postInit path mutates PROCESS-GLOBAL credential env keys. Two
// overlapping transactions (a stale predecessor and its same-id successor)
// previously produced an ABA race: the predecessor's rollback could revive a
// credential the successor believed absent, and the successor's commit did
// not re-publish the FULL expected credential set — leaving the PREDECESSOR's
// OAuth token alive under a SUCCESSFUL successor. Coordination state:
//
// - `credentialEnvGenerationCounter` — monotonically increasing; every new
//   transaction takes the next generation.
// - `credentialEnvKeyOwnerGeneration` — per managed key, the generation that
//   currently OWNS it (set at first touch). A stale transaction's rollback
//   only restores keys it still owns by generation: a superseded rollback
//   can NEVER revive a key its successor took over.
// - A commit publishes the FULL expected credential set — every managed key
//   the provider did not supply is EXPLICITLY re-deleted, so no predecessor
//   revival survives a successor's success.
const MANAGED_DESKTOP_CREDENTIAL_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  ...CLAUDE_BEDROCK_ROUTING_ENV_KEYS,
];
let credentialEnvGenerationCounter = 0;
const credentialEnvKeyOwnerGeneration = new Map<string, number>();

// ============================================================
// Global Tool Permission System
// Used by both bash commands (via agent instance) and MCP tools (via global functions)
// ============================================================

interface GlobalPendingPermission {
  resolve: (allowed: boolean) => void;
  toolName: string;
  command: string;
}

const globalPendingPermissions = new Map<string, GlobalPendingPermission>();

// Handler set by application to receive permission requests
let globalPermissionHandler: ((request: { requestId: string; toolName: string; command: string; description: string }) => void) | null = null;

/**
 * Set the global permission request handler (called by application)
 */
export function setGlobalPermissionHandler(
  handler: ((request: { requestId: string; toolName: string; command: string; description: string }) => void) | null
): void {
  globalPermissionHandler = handler;
}

/**
 * Request permission for a tool operation (used by MCP tools)
 * Returns a promise that resolves to true if allowed, false if denied
 */
export function requestToolPermission(
  toolName: string,
  command: string,
  description: string
): Promise<boolean> {
  return new Promise((resolve) => {
    const requestId = `perm-${toolName}-${Date.now()}`;

    globalPendingPermissions.set(requestId, {
      resolve,
      toolName,
      command,
    });

    if (globalPermissionHandler) {
      globalPermissionHandler({ requestId, toolName, command, description });
    } else {
      // No handler - deny by default
      globalPendingPermissions.delete(requestId);
      resolve(false);
    }
  });
}

/**
 * Resolve a pending global permission request (called by application)
 */
export function resolveGlobalPermission(requestId: string, allowed: boolean): void {
  const pending = globalPendingPermissions.get(requestId);
  if (pending) {
    pending.resolve(allowed);
    globalPendingPermissions.delete(requestId);
  }
}

/**
 * Clear all pending global permissions (called on workspace switch)
 */
export function clearGlobalPermissions(): void {
  globalPendingPermissions.clear();
}

/**
 * Create an in-process MCP server that proxies source tool calls through the McpClientPool.
 * This replaces direct MCP connections — the pool owns all source connections centrally.
 *
 * Returns a McpSdkServerConfigWithInstance that can be added to Options.mcpServers.
 */

const MAX_SCHEMA_DEPTH = 5;

/**
 * Convert a JSON Schema property to a Zod type.
 * Handles oneOf/anyOf unions, nested objects with properties, typed arrays, allOf merges,
 * and enums — so the LLM sees the full parameter structure instead of z.unknown().
 */
export function jsonPropToZod(prop: any, depth = 0): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.unknown();
  if (depth >= MAX_SCHEMA_DEPTH) return z.unknown();

  // Attach description if present
  const withDesc = (zodType: z.ZodTypeAny): z.ZodTypeAny =>
    prop.description ? zodType.describe(prop.description) : zodType;

  // Enum — string literals
  if (prop.enum && Array.isArray(prop.enum) && prop.enum.length > 0) {
    return withDesc(z.enum(prop.enum as [string, ...string[]]));
  }

  // oneOf / anyOf — discriminated or plain unions
  const unionVariants = prop.oneOf ?? prop.anyOf;
  if (Array.isArray(unionVariants) && unionVariants.length > 0) {
    const members = unionVariants.map((v: any) => jsonPropToZod(v, depth + 1));
    if (members.length === 1) return withDesc(members[0]!);
    return withDesc(z.union(members as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]));
  }

  // allOf — merge into a single object shape
  if (Array.isArray(prop.allOf) && prop.allOf.length > 0) {
    const mergedProps: Record<string, any> = {};
    const mergedRequired: string[] = [];
    for (const sub of prop.allOf) {
      if (sub.properties) Object.assign(mergedProps, sub.properties);
      if (Array.isArray(sub.required)) mergedRequired.push(...sub.required);
    }
    if (Object.keys(mergedProps).length > 0) {
      return withDesc(jsonPropToZod({
        type: 'object',
        properties: mergedProps,
        required: mergedRequired,
        description: prop.description,
      }, depth));
    }
    // Fallback: if allOf doesn't have properties, take the first variant
    return withDesc(jsonPropToZod(prop.allOf[0], depth + 1));
  }

  switch (prop.type) {
    case 'string':
      return withDesc(z.string());
    case 'number':
    case 'integer':
      return withDesc(z.number());
    case 'boolean':
      return withDesc(z.boolean());
    case 'array': {
      const itemSchema = prop.items
        ? jsonPropToZod(prop.items, depth + 1)
        : z.unknown();
      return withDesc(z.array(itemSchema));
    }
    case 'object': {
      // Nested object with known properties → build z.object({...})
      if (prop.properties && typeof prop.properties === 'object') {
        const shape = jsonSchemaToZodShape(prop, depth + 1);
        const obj = z.object(shape);
        // JSON Schema defaults additionalProperties to true when omitted.
        // Only use strict (strip) mode when explicitly set to false.
        if (prop.additionalProperties === false) {
          return withDesc(obj);
        }
        return withDesc(obj.passthrough());
      }
      // Generic object (no properties defined)
      return withDesc(z.record(z.string(), z.unknown()));
    }
    default:
      return withDesc(z.unknown());
  }
}

function jsonSchemaToZodShape(schema: Record<string, unknown>, depth = 0): Record<string, z.ZodTypeAny> {
  const properties = (schema.properties as Record<string, any>) || {};
  const required = new Set((schema.required as string[]) || []);
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [key, prop] of Object.entries(properties)) {
    let zodType = jsonPropToZod(prop, depth);
    if (!required.has(key)) zodType = zodType.optional();
    shape[key] = zodType;
  }

  return shape;
}

/**
 * Create one SDK MCP server per connected source, using original tool names.
 * The SDK adds its own `mcp__{serverKey}__` prefix, so we use the source slug
 * as the server key and original tool names to get the correct final names
 * (e.g., `mcp__linear__createIssue`).
 */
function createSourceProxyServers(pool: McpClientPool): Record<string, ReturnType<typeof createSdkMcpServer>> {
  const servers: Record<string, ReturnType<typeof createSdkMcpServer>> = {};

  for (const slug of pool.getConnectedSlugs()) {
    const mcpTools = pool.getTools(slug);
    if (mcpTools.length === 0) continue;

    const proxyTools = mcpTools.map(mcpTool => {
      const proxyName = `mcp__${slug}__${mcpTool.name}`;
      return tool(
        mcpTool.name,
        mcpTool.description || `Tool from ${slug}`,
        {
          ...jsonSchemaToZodShape((mcpTool.inputSchema as Record<string, unknown>) || {}),
          ...z.object({}).catchall(z.unknown()).shape,
        },
        async (args: Record<string, unknown>) => {
          const result = await pool.callTool(proxyName, args);
          return {
            content: [{ type: 'text' as const, text: result.content }],
            ...(result.isError ? { isError: true } : {}),
          };
        }
      );
    });

    servers[slug] = createSdkMcpServer({
      name: `source-proxy-${slug}`,
      version: '1.0.0',
      tools: proxyTools,
    });
  }

  return servers;
}

// buildWindowsSkillsDirError is now in backend/claude/event-adapter.ts (exported)
const buildWindowsSkillsDirError = buildWindowsSkillsDirErrorFn;

export class ClaudeAgent extends BaseAgent {
  protected backendName = 'Claude';
  // Note: ClaudeAgentConfig is compatible with BackendConfig, so we use the inherited this.config
  private currentQuery: Query | null = null;
  private currentQueryAbortController: AbortController | null = null;
  private lastAbortReason: AbortReason | null = null;
  private sessionId: string | null = null;
  // Whether the most recent user turn included image/PDF attachments. Read by
  // mapSDKErrorToTypedError to decide whether attachment-related hints belong
  // in the invalid_request error message.
  private lastTurnHadAttachments: boolean = false;
  private branchFromSdkSessionId: string | null = null;
  private branchFromSdkCwd: string | null = null;
  private branchFromSdkTurnId: string | null = null;
  private isHeadless: boolean = false;
  private pendingPermissions: Map<string, PendingPermission> = new Map();
  /**
   * R50: set as the FIRST act of destroy(). postInit consults this after
   * every await and before every process-level side effect (credential proxy
   * creation, env var overwrites) — a construction attempt that was timed out
   * and disposed must never apply late credential side effects that a
   * same-id successor runtime would inherit or be unable to clean up.
   */
  private postInitAborted: boolean = false;
  /**
   * R52/R53/R54: the in-flight credential env transaction — per-key prior
   * values, the keys touched, the values this transaction wrote, and THIS
   * transaction's owner GENERATION. Rolled back per-key (only keys this
   * transaction still OWNS by generation AND whose current value still
   * equals what it wrote) on abort/failure, so a successor's committed
   * values — and a successor's OWNERSHIP of the managed keys — are never
   * clobbered by a stale rollback.
   */
  private credentialEnvTransaction?: {
    touched: Set<string>
    prior: Record<string, string | undefined>
    written: Record<string, string | undefined>
    generation: number
  };
  /**
   * R56 (obs bc4493fd): monotonically increasing per-instance postInit call
   * epoch. `this.credentialEnvTransaction` is a MUTABLE field and does not
   * identify a specific call — two overlapping postInit invocations on the
   * SAME instance (e.g. a reverse proxy-start completion) cannot be told
   * apart by re-reading it. Each call captures its epoch at entry; after
   * every await the call requires the epoch to still be the newest one
   * before publishing any process-level side effect.
   */
  private postInitEpoch: number = 0;
  // Permission whitelists are now managed by this.permissionManager (inherited from BaseAgent)
  // Source state tracking is now managed by this.sourceManager (inherited from BaseAgent)
  // Source MCP connections are managed by this.config.mcpPool (centralized in main process)
  // Both MCP sources and API sources are routed through the pool.
  // POO-565: the ClaudeAgent-level safeMode mirror field is gone — read-only
  // state lives in the modeManager session state (base mode + plan overlay).
  // Event adapter for SDK message → AgentEvent conversion (testable, pluggable)
  private eventAdapter!: ClaudeEventAdapter;
  // Thinking level is managed by BaseAgent
  // Pinned system prompt components (captured on first chat, used for consistency after compaction)
  private pinnedPreferencesPrompt: string | null = null;
  private pinnedIncludeCoAuthoredBy: boolean | null = null;
  // Track if preference drift notification has been shown this session
  private preferencesDriftNotified: boolean = false;
  // Captured stderr from SDK subprocess (for error diagnostics when process exits with code 1)
  private lastStderrOutput: string[] = [];
  /** Pending steer message — injected via additionalContext on next PreToolUse */
  private pendingSteerMessage: string | null = null;

  // ------------------------------------------------------------------
  // POO-534 — 出场① 的系统兜底提示（Claude 通道）. The pure judgment
  // (judgeBatchDelegateNudge, shared with the Pi channel) fires at most
  // once per turn; the hint rides the PreToolUse hook's `additionalContext`
  // (the same field the steer mechanism uses).
  //
  // 建议 12/13 修正：
  //  - availability reads `isDelegateToolRegistered()` — the delegate tool's
  //    REAL registration in this channel's toolset, NOT `runDelegate` (the
  //    SessionManager stamps that on an armed turn even when the tool is not
  //    in the Claude toolset — pointing the model at a nonexistent tool is
  //    the bug). POO-535 wired the registration: the tool mounts exactly
  //    when allowDelegate arms, so the flag IS the registration fact here.
  //  - `delegateCalled` is genuinely tracked from PreToolUse observations.
  //  - read paths count ONLY `Read` (file reads; directory tools' arguments
  //    do not inflate the count — same 口径 as the Pi channel). 已知局限：
  //    the count happens at PreToolUse (pre-execution), so a DENIED Read
  //    still counts — the Pi channel counts success-side only. 左限注记，
  //    Claude 通道无结果侧钩子可用的现状下接受。
  // ------------------------------------------------------------------
  private batchNudgeReadPaths = new Set<string>();
  private batchNudgeDelegateCalled = false;
  private batchNudgeFired = false;

  // ------------------------------------------------------------------
  // POO-535 换脑·两通道一致 — Claude 通道的脑子（delegate）执行面
  // ------------------------------------------------------------------
  /**
   * The delegate calls' SDK tool_use ids, stamped in PreToolUse (the only
   * surface that sees them; strictly precedes execution). The in-process
   * delegate tool handler pops the OLDEST entry (FIFO — 审查建议 9: parallel
   * delegate calls in one batch correlate in dispatch order); the queue
   * resets at every turn start so a broken turn cannot cross-contaminate.
   */
  private pendingDelegateToolUseIds: string[] = [];
  /**
   * POO-535 (B1): the brain's sub-activity events. The coordinator emits
   * them through `emitDelegateSubactivity` (the BaseAgent seam) and the chat
   * generator interleaves them into the event stream at the drain points —
   * before every terminal `complete` (审查阻塞 5), at each SDK-message
   * boundary, and at turn-end flush — so SessionManager's processEvent
   * persists them. Never sendEvent (that would leave the jsonl without the
   * sub-steps). Practical note: the outer SDK query is quiet while a tool
   * executes, so entries queued during a brain run flush when the delegate
   * tool_result message arrives (after the brain settles) or at the
   * terminal event — jsonl ordering (sub-entries after the parent entry)
   * is preserved either way.
   */
  private pendingDelegateSubactivity: import('@polo-ai/core/types').AgentEvent[] = [];
  /**
   * Lazily built Claude session-tool context for the brain proxy execution
   * route (executeDelegateProxyTool) — the SAME surface the main session's
   * toolset uses (facades resolve at call time; see
   * createClaudeSessionToolContext).
   */
  private delegateBrainToolContext: SessionToolContext | null = null;
  /**
   * POO-535 (审查建议 13d): the working directory THIS turn's main query was
   * spawned with (stamped in chatImpl; a branched session's branch cwd
   * included). The brain runs in the same directory — re-deriving it in
   * sendDelegateRun with isRetry:true would silently differ from the main
   * query's view.
   */
  private currentTurnSpawnCwd: string | null = null;
  /**
   * POO-535 (审查建议 8): the in-flight brains' AbortControllers, keyed by
   * the coordinator run id. agent-level abort / forceAbort /
   * interruptForHandoff cancel them all (Plan §3.8.3 two-channel parity —
   * the Pi channel cancels in both abort and forceAbort; the coordinator's
   * own cancelAll remains the first messenger on user stop).
   */
  private readonly activeBrainAbortControllers = new Map<string, AbortController>();

  private resetBatchNudgeTracking(): void {
    this.batchNudgeReadPaths = new Set();
    this.batchNudgeDelegateCalled = false;
    this.batchNudgeFired = false;
  }

  /**
   * Whether the `delegate` tool is REALLY registered for this session's
   * toolset. POO-535: the tool mounts on this channel exactly when the
   * session layer armed the turn (allowDelegate drives the registration in
   * getSessionScopedTools), so the flag IS the registration fact here.
   */
  private isDelegateToolRegistered(): boolean {
    return this.allowDelegate;
  }

  /** The distinct read-path count feeds the shared judgment (batch threshold). */
  private noteBatchNudgeObservation(toolName: string, toolInput: Record<string, unknown>): void {
    const normalized = toolName.trim().toLowerCase();
    if (normalized === 'delegate' || normalized === 'mcp__session__delegate') {
      // 建议 12: a delegate call silences the nudge for the rest of the turn.
      this.batchNudgeDelegateCalled = true;
      return;
    }
    // 建议 13: ONLY file reads count (directory tools' path arguments do not).
    if (normalized !== 'read') return;
    const path =
      (typeof toolInput.file_path === 'string' && toolInput.file_path) || (typeof toolInput.path === 'string' ? toolInput.path : undefined);
    if (path) this.batchNudgeReadPaths.add(path.replace(/\/+/g, '/').replace(/\/+$/, '').trim());
  }

  /**
   * The nudge for THIS PreToolUse call, or undefined. Mirrors the worker's
   * maybeBatchDelegateNudge: read-tool calls are the trigger moment, the
   * batch threshold comes from the shared DELEGATE_RUNTIME parameter table.
   */
  private maybeBatchDelegateNudgeContext(toolName: string): string | undefined {
    const normalized = toolName.trim().toLowerCase();
    if (normalized !== 'read') return undefined;
    const shouldNudge = judgeBatchDelegateNudge({
      distinctReadPaths: this.batchNudgeReadPaths.size,
      delegateCalled: this.batchNudgeDelegateCalled,
      delegateAvailable: this.isDelegateToolRegistered(),
      batchThreshold: resolveDelegateRuntimeParams().batchThreshold,
      alreadyNudged: this.batchNudgeFired,
    });
    if (!shouldNudge) return undefined;
    this.batchNudgeFired = true;
    return BATCH_DELEGATE_NUDGE_TEXT;
  }
  private invocationCredentialProxy: InvocationCredentialProxy | null = null;

  /**
   * Get the session ID for mode operations.
   * Returns a temp ID if no session is configured (shouldn't happen in practice).
   */
  private get modeSessionId(): string {
    return this.config.session?.id || `temp-${Date.now()}`;
  }

  /**
   * Get the workspace root path for workspace-scoped operations.
   */
  private get workspaceRootPath(): string {
    return this.config.workspace.rootPath;
  }

  /**
   * POO-380: the <session_state> plans/data folder paths are composed from
   * resolveSessionDir() — the session's ACTUAL store directory — with the
   * legacy `{workspace}/sessions/{id}` composition as the byte-for-byte
   * unchanged fallback. Both prompt builders (buildTextPrompt /
   * buildSDKUserMessage) share this so the two ports never drift.
   *
   * POO-380 review note (NOT yet effective for project sessions): the store
   * dir only exists when config.sessionDir is set, and that field reaches
   * resolveSessionDir() only if the constructor forwards it — which the
   * ClaudeAgent constructor does NOT do today (it rebuilds BackendConfig
   * field-by-field and drops sessionDir; POO-205 C5 wired only the Pi
   * backend). So on the Claude backend the project-session branch is
   * currently unreachable and these paths still resolve to the legacy
   * layout. Wiring the forward is deliberately OUT OF SCOPE here (it would
   * migrate Claude project-session artifact placement and mode-hook scopes);
   * it is handled by a follow-up card.
   */
  private sessionStateFolderPaths(): { plansFolderPath: string; dataFolderPath: string } {
    const sessionDir = this.resolveSessionDir();
    return {
      plansFolderPath: sessionDir
        ? joinPath(sessionDir, 'plans')
        : this.sessionStorage.getPlansPath(this.workspaceRootPath, this.modeSessionId),
      dataFolderPath: sessionDir
        ? joinPath(sessionDir, 'data')
        : this.sessionStorage.getDataPath(this.workspaceRootPath, this.modeSessionId),
    };
  }

  private getInvocationDefaultOptions(): Partial<Options> {
    const credentialIsolation = this.sessionStorage.owner === 'cli';
    const privateHome = credentialIsolation
      ? joinPath(
          this.sessionStorage.getSessionPath(
            this.config.workspace.rootPath,
            this.modeSessionId,
          ),
          'meta',
          'claude-home',
        )
      : undefined;
    return getDefaultOptions(this.config.envOverrides, {
      credentialIsolation,
      privateHome,
    });
  }

  // Callback for permission requests - set by application to receive permission prompts
  public onPermissionRequest: ((request: {
    requestId: string;
    toolName: string;
    command?: string;
    description: string;
    type?: PermissionRequestType;
    appName?: string;
    reason?: string;
    impact?: string;
    requiresSystemPrompt?: boolean;
    rememberForMinutes?: number;
    commandHash?: string;
    approvalTtlSeconds?: number;
    /**
     * POO-179 read-only presentation metadata: whether "Always Allow" would
     * remember this request for the session. Not an authorization credential.
     */
    canRememberForSession?: boolean;
    /**
     * POO-365, type 'local_folder_access' only: the personal folders this
     * call touches as the session folder-memory keys.
     */
    folderKeys?: string[];
    /** POO-365, 'local_folder_access' only: display paths for the card. */
    folderPaths?: string[];
    /**
     * POO-425, location cards only: structured subject for the plain-language
     * main sentence. Absent = legacy request shape.
     */
    subject?: import('@polo-ai/core/types').PermissionSubject;
    /** POO-425: which remember buttons the card offers. Absent = legacy request shape. */
    grant?: import('@polo-ai/core/types').PermissionGrantOptions;
  }) => void) | null = null;

  // Debug callback for status messages
  public onDebug: ((message: string) => void) | null = null;

  /** Callback when permission mode changes */
  public onPermissionModeChange: ((mode: PermissionMode) => void) | null = null;

  // Callback when a plan is submitted - set by application to display plan message
  public onPlanSubmitted: ((planPath: string) => void) | null = null;

  // Callback when authentication is requested (unified auth flow)
  // This follows the SubmitPlan pattern:
  // 1. Tool calls onAuthRequest
  // 2. Session manager creates auth-request message and calls forceAbort
  // 3. User completes auth in UI
  // 4. Auth result is sent as a "faked user message"
  // 5. Agent resumes and processes the result
  public onAuthRequest: ((request: AuthRequest) => void) | null = null;

  // Callback when a source config changes (hot-reload from file watcher)
  public onSourceChange: ((slug: string, source: LoadedSource | null) => void) | null = null;

  // onSourcesListChange, onConfigValidationError, and onSourceActivationRequest are inherited from BaseAgent

  // Callback when token usage is updated (for context window display).
  // Note: Full UsageTracker integration is planned for Phase 4 refactoring.
  public onUsageUpdate: ((update: { inputTokens: number; contextWindow?: number; cacheHitRate?: number }) => void) | null = null;

  constructor(config: ClaudeAgentConfig) {
    // Resolve model: prioritize session model > config model (caller must provide via connection)
    const model = config.session?.model ?? config.model!;

    // Build BackendConfig for BaseAgent
    // Context window from registry (1M for Opus/Sonnet 4.6, 200K for others)
    const CLAUDE_CONTEXT_WINDOW = getModelContextWindow(model) ?? 200_000;
    const backendConfig: BackendConfig = {
      provider: 'anthropic',
      workspace: config.workspace,
      session: config.session,
      sessionStorage: config.sessionStorage,
      model,
      thinkingLevel: config.thinkingLevel,
      mcpToken: config.mcpToken,
      isHeadless: config.isHeadless,
      skipConfigWatcher: config.skipConfigWatcher,
      debugMode: config.debugMode,
      systemPromptPreset: config.systemPromptPreset,
      onSdkSessionIdUpdate: config.onSdkSessionIdUpdate,
      onSdkSessionIdCleared: config.onSdkSessionIdCleared,
      onBranchForkInvalidated: config.onBranchForkInvalidated,
      getRecoveryMessages: config.getRecoveryMessages,
      getBranchFallbackMessages: config.getBranchFallbackMessages,
      getBranchSeedMessages: config.getBranchSeedMessages,
      markBranchSeedApplied: config.markBranchSeedApplied,
      getTransferredSessionSummary: config.getTransferredSessionSummary,
      markTransferredSessionSummaryApplied: config.markTransferredSessionSummaryApplied,
      envOverrides: config.envOverrides,
      miniModel: config.miniModel,
      mcpPool: config.mcpPool,
      connectionSlug: config.connectionSlug,
      automationSystem: config.automationSystem,
      canonicalSkills: config.canonicalSkills,
      onImageResize: config.onImageResize,
      // R52-B: owner-verified callback ownership — the constructor's
      // session-scoped registration and every owner-verified merge carry
      // THIS runtime's immutable token; the SM rebinds its lease through
      // the change notification. Both must survive the config copy.
      sessionCallbackOwnerToken: config.sessionCallbackOwnerToken,
      onSessionCallbackLeaseChanged: config.onSessionCallbackLeaseChanged,
      // POO-667 C0 (C7-D1): the capability facade factory must survive the
      // config copy — the constructor's registration forwards it from
      // BaseAgent's consumed field, so a dropped entry fails every Claude-
      // backend capability call closed.
      getCapabilityTools: config.getCapabilityTools,
    };

    // Call BaseAgent constructor - initializes model, thinkingLevel, permissionManager, sourceManager, etc.
    // The inherited this.config is set by super() and compatible with ClaudeAgentConfig
    super(backendConfig, DEFAULT_MODEL, CLAUDE_CONTEXT_WINDOW);

    this.isHeadless = config.isHeadless ?? false;
    this.automationSystem = config.automationSystem;

    // Initialize event adapter for SDK message → AgentEvent conversion
    this.eventAdapter = new ClaudeEventAdapter({
      onDebug: (msg) => this.onDebug?.(msg),
      mapSDKError: (errorCode) => this.mapSDKErrorToTypedError(errorCode),
    });

    // Log which model is being used (helpful for debugging custom models)
    this.debug(`Using model: ${model}`);

    // Initialize sessionId from session config for conversation resumption
    if (config.session?.sdkSessionId) {
      this.sessionId = config.session.sdkSessionId;
    }
    // Initialize branch params for SDK-level fork (resume parent + forkSession)
    if (config.session?.branchFromSdkSessionId) {
      this.branchFromSdkSessionId = config.session.branchFromSdkSessionId;
      this.branchFromSdkCwd = config.session.branchFromSdkCwd ?? null;
      this.branchFromSdkTurnId = config.session.branchFromSdkTurnId ?? null;
    }

    // Initialize permission mode state with callbacks
    const sessionId = this.modeSessionId;
    // Get initial mode: from session, or from global default
    const globalDefaults = loadConfigDefaults();
    const initialMode: PermissionMode = config.session?.permissionMode ?? globalDefaults.workspaceDefaults.permissionMode;

    initializeModeState(sessionId, initialMode, {
      onStateChange: (state) => {
        // Notify UI of permission mode changes
        this.onPermissionModeChange?.(state.permissionMode);
      },
    });

    // Register session-scoped tool callbacks
    // R52-B/R53: the registration carries THIS runtime's immutable owner
    // token — the SessionManager's construct-time owner-verified merge (and
    // this agent's own per-turn merges) must match the lease this register
    // publishes. FAIL CLOSED: a construction without an owner token has no
    // owner-attributable registration and must not publish one.
    const ownerToken = this.config.sessionCallbackOwnerToken;
    if (!ownerToken) {
      throw new Error(`SESSION_CALLBACK_OWNER_TOKEN_REQUIRED (session ${sessionId}: construction must carry the runtime owner token)`);
    }
    registerSessionScopedToolCallbacks(sessionId, {
      onPlanSubmitted: (planPath) => {
        this.onDebug?.(`[ClaudeAgent] onPlanSubmitted received: ${planPath}`);
        // POO-565 U5: forward the outcome — the SubmitPlan handler awaits it.
        return this.onPlanSubmitted?.(planPath);
      },
      // POO-565 U8 (Q22): forward the plan-mode confirmation to the host.
      onPlanModeRequested: async (request) => {
        this.onDebug?.(`[ClaudeAgent] onPlanModeRequested received: ${request.reason}`);
        if (!this.onPlanModeRequested) return { outcome: 'declined' as const };
        return await this.onPlanModeRequested(request);
      },
      onAuthRequest: (request) => {
        this.onDebug?.(`[ClaudeAgent] onAuthRequest received: ${request.sourceSlug} (type: ${request.type})`);
        this.onAuthRequest?.(request);
      },
      // GENERATION BINDING: the generation
      // is snapshotted at TOOL-CALL INITIATION by the handler via
      // getTurnGeneration below, and this registration only FORWARDS that
      // immutable value — it never re-reads the mutable field at execution.
      onQuestionRequested: (questions, generationAtRequest) => {
        this.onDebug?.(`[ClaudeAgent] onQuestionRequested received: ${questions.length} question(s)`);
        return this.onQuestionRequested?.(questions, generationAtRequest);
      },
      // POO-331 S3: forward the app-decision handoff with the generation the
      // handler snapshotted at tool-call initiation — this registration never
      // re-reads the mutable current generation at execution time.
      onAppDecisionRequested: (decision, generationAtRequest) => {
        this.onDebug?.(`[ClaudeAgent] onAppDecisionRequested received: ${decision.kind}`);
        return this.onAppDecisionRequested?.(decision, generationAtRequest);
      },
      // POO-134: forward the goal report with the generation the handler
      // snapshotted at tool-call initiation — this registration never re-reads
      // the mutable current generation at execution time.
      onGoalUpdateReport: (report, generationAtRequest) => {
        this.onDebug?.(`[ClaudeAgent] onGoalUpdateReport received: ${report.kind}`);
        return this.onGoalUpdateReport?.(report, generationAtRequest);
      },
      getTurnGeneration: () => this.sessionTurnGeneration,
      // POO-196: forward the host-injected factory — the facade is resolved
      // at tool-call time by the handler, never cached at registration.
      getProjectContext: () => this.getProjectContext?.() ?? null,
      // POO-450 (U6): same live factory forward for the file-edit facade.
      getFileEditAt: () => this.getFileEditAt?.() ?? null,
      // POO-486 U2: same live factory forward for the connector facade.
      getConnectorTools: () => this.getConnectorTools?.() ?? null,
      // POO-667 C0 (C7-D1): same live factory forward for the capability
      // facade — the 13 capability handlers read it AT TOOL-CALL TIME.
      getCapabilityTools: () => this.getCapabilityTools?.() ?? null,
      queryFn: (request) => this.queryLlm(request),
      spawnSessionFn: (input) => this.preExecuteSpawnSession(input),
      // POO-535: the delegate tool's execution route — the session-stamped
      // runDelegate (the main-process coordinator) behind a fail-closed
      // wrapper. Unarmed turn / missing coordinator answers with plain words.
      delegateFn: (input) => this.executeDelegate(input),
    }, ownerToken);
    // POO-535 (B1): the sub-activity seam — the coordinator's ONLY channel
    // for brain tool events. Queued here and interleaved into the chat
    // stream by drainDelegateSubactivity (chatImpl's message loop + finally),
    // so processEvent persists them. Never sendEvent. Assigned in the
    // constructor exactly like the Pi channel's queue-enqueue assignment
    // (BaseAgent declares the property; the mapping lives in the prototype
    // method above so tests that bypass the constructor can pin it).
    this.emitDelegateSubactivity = (event: DelegateSubactivityEvent): void => {
      this.pendingDelegateSubactivity.push(this.mapDelegateSubactivityToAgentEvent(event));
    };

    // Start config watcher for hot-reloading source changes
    // Only start in non-headless mode to avoid overhead in batch/script scenarios
    if (!this.isHeadless) {
      this.startConfigWatcher();
    }
  }

  /**
   * Post-construction auth setup.
   * Fetches credentials and sets process.env before the SDK subprocess spawns.
   * The subprocess spawns lazily on first chat(), so postInit() is early enough.
   */
  override async postInit(options?: { signal?: AbortSignal }): Promise<PostInitResult> {
    const slug = this.config.connectionSlug;
    if (!slug) {
      return { authInjected: false, authWarning: 'No connection slug available', authWarningLevel: 'error' };
    }
    // R50/R51/R57 (obs 21c38fb2): an aborted (timed-out-and-disposed)
    // construction applies zero process-level side effects. `aborted()` is
    // CALL-LOCAL: an abort of THIS call's signal deactivates only this call
    // (below); the permanent `postInitAborted` flag is set ONLY by
    // destroy()/the SessionManager timeout rollback — never by a per-call
    // signal. Both are checked after EVERY await below.
    // R56 (obs bc4493fd): THIS call's immutable identity — a newer postInit
    // on the same instance supersedes it, regardless of the mutable
    // credentialEnvTransaction field.
    const myEpoch = ++this.postInitEpoch;
    // R57 (obs a730f4cb): the call is current only while BOTH its epoch is
    // the newest on this instance AND the instance's active transaction is
    // still EXACTLY this call's own captured object (identity + generation
    // + call epoch). `undefined` on the instance field never makes a DESKTOP
    // call current.
    const isCallCurrent = (): boolean => this.postInitEpoch === myEpoch;
    // R57 (obs 21c38fb2): PER-CALL abort handling state — the listener itself
    // is installed inside the try (after the call-local transaction exists)
    // and deactivates ONLY this still-active call (rolling back ITS OWN
    // captured transaction and closing only the proxy THIS call created); it
    // never sets the permanent postInitAborted flag (agent destruction is a
    // separate, instance-level state) and never rolls back a successor's
    // transaction.
    let callDeactivated = false;
    let callProxy: InvocationCredentialProxy | null = null;
    // Assigned when the per-call listener is installed inside the try; the
    // finally below always runs the latest removal.
    let removeCallAbortListener: () => void = () => {};
    const aborted = (): boolean => callDeactivated || this.postInitAborted || options?.signal?.aborted === true;
    if (aborted()) {
      return { authInjected: false, authWarning: 'Agent destroyed before post-init; credential side effects skipped' };
    }

    try {
      const connection = getLlmConnection(slug);
      if (!connection) {
        return { authInjected: false, authWarning: `Connection not found: ${slug}`, authWarningLevel: 'error' };
      }

      // R51: TRANSACTIONAL credential application — snapshot the exact
      // pre-postInit env state; every abort below restores this precise
      // snapshot instead of leaving an erased/overwritten process-global state.
      const envSnapshot = captureManagedAnthropicAuthEnvSnapshot();

      const invocationScoped = this.config.sessionStorage?.owner === 'cli';

      // R52-C/R53/R54/R56/R57: TRANSACTIONAL credential application — the
      // transaction is LIVE from the first mutation until the final
      // synchronous env commit SUCCEEDS (commit) or until any abort/failure/
      // throw rolls it back. Each touched key records its POST-MUTATION value:
      // a delete records `undefined`, a write records the committed value.
      // R56 (obs b13cd240): the generation domain covers ONLY process-global
      // desktop transactions — invocation-scoped CLI calls do not own
      // process.env, take NO desktop generation, and can therefore never
      // advance or supersede desktop ownership.
      // R57 (obs a730f4cb): the transaction object is CALL-LOCAL — this call
      // captures its own immutable object; track/write/delete/rollback/commit
      // operate ONLY on the captured object and require the TRIPLE MATCH
      // (instance active-object identity + generation + call epoch). The
      // instance field exposes the active transaction for lifecycle
      // cancellation only; a stale call compare-and-clears ITS OWN object and
      // never rolls back or clears a successor's. `undefined` on the instance
      // field never makes a desktop call current.
      const txn: {
        touched: Set<string>
        prior: Record<string, string | undefined>
        written: Record<string, string | undefined>
        generation: number
      } | undefined = invocationScoped ? undefined : {
        prior: envSnapshot,
        touched: new Set<string>(),
        written: {},
        generation: ++credentialEnvGenerationCounter,
      };
      this.credentialEnvTransaction = txn;
      // R55/R57: a transaction is CURRENT only while it is the newest DESKTOP
      // transaction AND still the instance's active object AND this call is
      // still the newest on the instance (triple match). Ownership is
      // MONOTONIC — a superseded transaction never retakes a key, never
      // mutates one, and never publishes any expectation set.
      const txnIsCurrent = (): boolean =>
        txn !== undefined
        && this.credentialEnvTransaction === txn
        && this.postInitEpoch === myEpoch
        && txn.generation === credentialEnvGenerationCounter;
      const txnTrack = (key: string): void => {
        if (!txn || !txnIsCurrent()) return;
        txn.touched.add(key);
        if (!(key in txn.prior)) txn.prior[key] = process.env[key];
        // R54: ownership of the key moves to THIS (newest) generation.
        credentialEnvKeyOwnerGeneration.set(key, txn.generation);
      };
      const txnRestoreKey = (key: string): void => {
        const prior = txn!.prior[key]
        if (prior === undefined) delete process.env[key]
        else process.env[key] = prior
      }
      // R53/R54/R57: the ONE rollback entry — every abort/failure/throw path
      // funnels here; the transaction ends (cleared) only through rollback or
      // commit. Operates ONLY on the CAPTURED object: a key is restored only
      // while this transaction still owns it by generation AND the current
      // value still equals the recorded post-mutation value; the instance
      // field is compare-and-cleared to THIS object — a successor's active
      // transaction is never cleared or rolled back by a stale call.
      const rollbackTxn = (): void => {
        if (!txn) return
        for (const key of txn.touched) {
          if (credentialEnvKeyOwnerGeneration.get(key) !== txn.generation) continue
          // Per-key CAS against the POST-MUTATION value recorded by THIS
          // transaction: `undefined` for deletes, the written value for writes.
          if (process.env[key] === txn.written[key]) txnRestoreKey(key)
        }
        if (this.credentialEnvTransaction === txn) this.credentialEnvTransaction = undefined
      }
      // R57 (obs 21c38fb2): the PER-CALL abort listener — installed only now
      // that the call-local transaction exists; removed in this call's
      // finally.
      const onCallAbort = (): void => {
        if (this.postInitEpoch !== myEpoch) return;
        callDeactivated = true;
        rollbackTxn();
        const proxy = callProxy;
        if (proxy) void proxy.close();
      };
      options?.signal?.addEventListener('abort', onCallAbort, { once: true });
      removeCallAbortListener = (): void => {
        options?.signal?.removeEventListener('abort', onCallAbort);
      };
      // R53/R54/R55/R57: the success finalizer — publishes the FULL expected
      // credential set for the process-global (desktop) path: every managed
      // key this transaction's provider did NOT supply (post-mutation
      // expectation `undefined`) is EXPLICITLY re-deleted. ONLY the CURRENT
      // (triple-matched) transaction may publish — a superseded transaction
      // publishes no expectation set (partial or full).
      const commitTxn = (): void => {
        if (!invocationScoped && txn && txnIsCurrent()) {
          for (const key of MANAGED_DESKTOP_CREDENTIAL_ENV_KEYS) {
            if (txn.written[key] === undefined && process.env[key] !== undefined) txnDeleteKey(key)
          }
        }
        if (this.credentialEnvTransaction === txn) this.credentialEnvTransaction = undefined
      }
      const txnDeleteKey = (key: string): void => {
        if (!txn || !txnIsCurrent()) return
        txnTrack(key)
        txn.written[key] = undefined
        delete process.env[key]
      }
      const txnWriteKey = (key: string, value: string): void => {
        if (!txn || !txnIsCurrent()) return
        txnTrack(key)
        txn.written[key] = value
        process.env[key] = value
      }

      if (!invocationScoped) {
        // Desktop retains its historical process-wide compatibility behavior.
        txnDeleteKey('ANTHROPIC_API_KEY')
        txnDeleteKey('CLAUDE_CODE_OAUTH_TOKEN')
        txnDeleteKey('ANTHROPIC_BASE_URL')
        for (const key of CLAUDE_BEDROCK_ROUTING_ENV_KEYS) txnDeleteKey(key)
      }

      // Resolve auth env vars via shared utility. R53: the resolution is
      // wrapped — a THROW must roll the transaction back too (previously the
      // throw bypassed rollback entirely, leaving the erased/overwritten keys
      // behind for every later construction).
      const manager = getCredentialManager();
      let result: Awaited<ReturnType<typeof resolveAuthEnvVars>>;
      try {
        result = await resolveAuthEnvVars(connection, slug, manager, getValidClaudeOAuthToken);
      } catch (resolutionError) {
        rollbackTxn();
        throw resolutionError;
      }

      // R50/R51/R52/R53: the credential resolution may complete long after the
      // construction attempt was timed out and disposed. The late outcome must
      // roll back THIS transaction's keys (per-key CAS) and apply zero side
      // effects. The transaction stays LIVE on every path below until the
      // final synchronous commit.
      if (aborted()) {
        rollbackTxn()
        return { authInjected: false, authWarning: 'Agent destroyed during post-init credential resolution; credential side effects rolled back' };
      }

      if (!result.success) {
        rollbackTxn()
        return { authInjected: false, authWarning: result.warning, authWarningLevel: 'error' };
      }

      // R55/R56/R57 (obs cd1d10e2 + b13cd240 + a730f4cb): MONOTONIC OWNERSHIP
      // on the success path — a DESKTOP transaction is dropped without
      // rollback ONLY when a newer process-global transaction has actually
      // taken over the managed key domain (this call's captured object is no
      // longer the instance's active transaction, or its generation is
      // superseded). Invocation-scoped calls carry no desktop transaction at
      // all and are never discarded by desktop generations; their per-call
      // identity is the postInit epoch (checked in the invocation branch).
      // The clear is COMPARE-AND-CLEAR of this call's own object — a
      // successor's active transaction is never touched.
      if (!invocationScoped && !txnIsCurrent()) {
        if (this.credentialEnvTransaction === txn) this.credentialEnvTransaction = undefined
        return { authInjected: false, authWarning: 'Credential resolution completed after a newer transaction took over the process credential state; stale outcome discarded' };
      }

      if (invocationScoped) {
        const apiKey = result.envVars.ANTHROPIC_API_KEY;
        const oauthToken = result.envVars.CLAUDE_CODE_OAUTH_TOKEN;
        const credential = oauthToken || apiKey;
        const upstreamBaseUrl =
          result.envVars.ANTHROPIC_BASE_URL
          || connection.baseUrl
          || 'https://api.anthropic.com';
        const upstreamHeaders: Record<string, string> = {};
        if (credential && credential !== 'not-needed') {
          if (oauthToken || connection.authType === 'bearer_token') {
            upstreamHeaders.Authorization = `Bearer ${credential}`;
          } else {
            upstreamHeaders['x-api-key'] = credential;
          }
        }

        await this.invocationCredentialProxy?.close();
        // R51 + R56 (obs bc4493fd): RE-CHECK after closing the old proxy — a
        // call that was aborted OR superseded by a newer postInit on this
        // instance must not start a listener at all.
        if (aborted() || !isCallCurrent()) {
          rollbackTxn()
          return { authInjected: false, authWarning: 'Post-init superseded or destroyed after closing the previous invocation credential proxy; new listener not started' };
        }
        const credentialProxy = await startInvocationCredentialProxy({
          upstreamBaseUrl,
          headers: upstreamHeaders,
          credentialHeaders: [
            oauthToken || connection.authType === 'bearer_token'
              ? { name: 'authorization', format: 'bearer' }
              : { name: 'x-api-key', format: 'raw' },
          ],
        }, { assertExecutionCurrent: this.config.assertExecutionCurrent });
        // R50/R51/R56/R57 (obs bc4493fd + 21c38fb2): the proxy listener is a
        // PROCESS-LEVEL side effect owned by THIS call — tracked so a
        // per-call abort can close it. If the agent was destroyed, aborted,
        // OR this call was superseded while the listener was starting
        // (reverse completion), the just-created listener is CLOSED and the
        // call fails closed — a stale call never publishes its proxy or
        // envOverrides over the successor's.
        callProxy = credentialProxy;
        if (aborted() || !isCallCurrent()) {
          await credentialProxy.close();
          rollbackTxn()
          return { authInjected: false, authWarning: 'Post-init superseded or destroyed while starting the invocation credential proxy; listener closed and credential side effects rolled back' };
        }
        // R56: ATOMIC PUBLISH — only the precisely-current call swaps the
        // proxy; the predecessor listener was closed above, so no stale
        // listener survives and the successor's stays authoritative.
        this.invocationCredentialProxy = credentialProxy;

        // The Claude subprocess receives only an invocation-scoped loopback URL
        // and opaque capability. Real credentials remain in this runtime.
        const nextOverrides = { ...this.config.envOverrides };
        delete nextOverrides.ANTHROPIC_API_KEY;
        delete nextOverrides.CLAUDE_CODE_OAUTH_TOKEN;
        delete nextOverrides.ANTHROPIC_BASE_URL;
        nextOverrides.ANTHROPIC_BASE_URL = this.invocationCredentialProxy.url;
        if (oauthToken) {
          nextOverrides.CLAUDE_CODE_OAUTH_TOKEN = this.invocationCredentialProxy.capability;
        } else {
          nextOverrides.ANTHROPIC_API_KEY = this.invocationCredentialProxy.capability;
        }
        this.config.envOverrides = nextOverrides;
      } else {
        // R50/R51/R53/R56: the process-global env overwrite is a late side
        // effect guarded by the abort check AND the per-call epoch — a
        // destroyed or same-instance-superseded call's late credential outcome
        // is dropped and the precise pre-postInit env snapshot is restored (a
        // same-id successor owns the process credential state). The writes are
        // TRANSACTIONAL: recorded with their post-mutation values so the
        // per-key rollback CAS is exact.
        if (aborted() || !isCallCurrent()) {
          rollbackTxn()
          return { authInjected: false, authWarning: 'Post-init superseded or destroyed before applying credential env vars; credential side effects rolled back' };
        }
        this.config.envOverrides = {
          ...this.config.envOverrides,
          ...result.envVars,
        };
        for (const [key, value] of Object.entries(result.envVars)) {
          txnWriteKey(key, value);
        }
      }

      // Pass mini model to SDK subprocess so built-in tools like WebFetch
      // use the correct summarization model (instead of hardcoded Haiku).
      // This is critical for custom providers where the default Haiku model ID
      // doesn't exist on the provider's endpoint.
      if (this.config.miniModel) {
        this.config.envOverrides.ANTHROPIC_DEFAULT_HAIKU_MODEL = this.config.miniModel;
        if (!invocationScoped) txnWriteKey('ANTHROPIC_DEFAULT_HAIKU_MODEL', this.config.miniModel);
      }

      // R53: SUCCESS COMMIT — the final synchronous env mutations have landed;
      // the transaction ends here with its values kept.
      commitTxn()
      return { authInjected: true };
    } finally {
      // R57 (obs 21c38fb2): the per-call abort listener is removed the moment
      // THIS call settles — a stale listener can never outlive its own call,
      // roll back a successor transaction or poison the agent permanently.
      removeCallAbortListener();
    }
  }

  /**
   * R52/R53/R54: SYNCHRONOUS per-key rollback of the in-flight credential env
   * transaction. Invoked from the SessionManager's bounded-construction
   * timeout (and from this agent's abort listener) so a provider that
   * ignores the AbortSignal cannot leave erased or overwritten
   * process-global credentials behind: only keys this transaction still
   * OWNS by generation (a successor transaction has taken the key over)
   * whose CURRENT value still equals the POST-MUTATION value THIS
   * transaction recorded (undefined for deletes, the committed value for
   * writes) are restored; keys a successor already committed — or already
   * owns — are never touched and never revived.
   */
  rollbackCredentialEnvTransaction(): void {
    const txn = this.credentialEnvTransaction
    if (!txn) return
    for (const key of txn.touched) {
      if (credentialEnvKeyOwnerGeneration.get(key) !== txn.generation) continue
      const prior = txn.prior[key]
      const written = txn.written[key]
      if (process.env[key] === written) {
        if (prior === undefined) delete process.env[key]
        else process.env[key] = prior
      }
    }
    this.credentialEnvTransaction = undefined
    this.postInitAborted = true
  }

  // Config watcher methods (startConfigWatcher, stopConfigWatcher) are now inherited from BaseAgent
  // Thinking level methods (setThinkingLevel, getThinkingLevel) are inherited from BaseAgent

  // Permission command utilities (getBaseCommand, isDangerousCommand, extractDomainFromNetworkCommand)
  // are now available via this.permissionManager

  /**
   * Respond to a pending permission request.
   * Uses permissionManager for whitelisting.
   *
   * POO-425 (rule 14): the memory write goes through the shared
   * `applyPermissionDecision` — the four grant levels behave exactly like Pi.
   */
  respondToPermission(
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean = false,
    options?: import('../protocol/dto.ts').PermissionResponseOptions,
  ): void {
    this.debug(`respondToPermission: ${requestId}, allowed=${allowed}, alwaysAllow=${alwaysAllow}, pending=${this.pendingPermissions.has(requestId)}`);
    const pending = this.pendingPermissions.get(requestId);
    if (pending) {
      this.debug(`Resolving permission promise for ${requestId}`);

      const decisionInput: ApplyPermissionDecisionInput = {
        allowed,
        alwaysAllow,
        ...(options !== undefined ? { options } : {}),
        promptType: pending.type,
        toolName: pending.toolName,
        command: pending.command,
        baseCommand: pending.baseCommand,
        folderKeys: pending.folderKeys,
        grant: pending.grant,
        rememberKey: pending.rememberKey,
        permissionManager: this.permissionManager,
        scope: this.getRememberedGrantScope() ?? null,
        onAllowOnceForTurn: (folderKeys) => this.rememberFoldersForTurn(folderKeys),
        onDebug: (message) => this.debug(message),
      };
      applyPermissionDecision(decisionInput);

      pending.resolve(allowed);
      this.pendingPermissions.delete(requestId);
    } else {
      this.debug(`No pending permission found for ${requestId}`);
    }
  }

  // POO-565: isInSafeMode/cyclePermissionMode removed — the read-only gate is
  // the session plan overlay in the mode manager.

  /**
   * Check if a tool requires permission and handle it
   * Returns true if allowed, false if denied
   */
  private async checkToolPermission(
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string
  ): Promise<{ allowed: boolean; updatedInput: Record<string, unknown> }> {
    // Bash commands require permission
    if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command : JSON.stringify(input);
      const baseCommand = command.trim().split(/\s+/)[0] || command;
      const requestId = `perm-${toolUseId}`;

      // Create a promise that will be resolved when user responds
      const permissionPromise = new Promise<boolean>((resolve) => {
        this.pendingPermissions.set(requestId, {
          resolve,
          toolName,
          command,
          baseCommand,
        });
      });

      // Notify application of permission request via callback (not event yield)
      if (this.onPermissionRequest) {
        this.onPermissionRequest({
          requestId,
          toolName,
          command,
          description: `Execute bash command: ${command}`,
        });
      } else {
        // No permission handler - deny by default for safety
        this.pendingPermissions.delete(requestId);
        return { allowed: false, updatedInput: input };
      }

      // Wait for user response
      const allowed = await permissionPromise;
      return { allowed, updatedInput: input };
    }

    // All other tools are auto-approved
    return { allowed: true, updatedInput: input };
  }

  private async getToken(): Promise<string | null> {
    // Only return token if explicitly provided via config
    // Sources handle their own authentication
    return this.config.mcpToken ?? null;
  }

  protected async *chatImpl(
    userMessage: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent> {
    // Extract options (ChatOptions interface from AgentBackend)
    const _isRetry = options?.isRetry ?? false;
    const originalCanonicalTurnId = this.getCanonicalTurnId();
    const originalQueryAbortController = new AbortController();

    // Clear any leftover steer from a previous turn (safety net — should already be null)
    this.pendingSteerMessage = null;

    // POO-534 (出场① 系统兜底提示): a fresh turn starts with an empty
    // read-path set and an unfired nudge — the same per-turn discipline the
    // Pi channel's tracker follows (session-server resetTurnOutputTracking).
    this.resetBatchNudgeTracking();

    try {
      const sessionId = this.config.session?.id || `temp-${Date.now()}`;

      // Pin system prompt components on first chat() call for consistency after compaction
      // The SDK's resume mechanism expects system prompt consistency within a session.
      // POO-487: the Name line comes from the CURRENT conversation space's
      // identity — never from prefs.name (retired).
      const currentPreferencesPrompt = formatPreferencesForPrompt({
        identityName: resolvePromptIdentityName(this.config.session),
        // POO-516 V15: the CURRENT space's 了解 entries ride the pinned
        // prompt (拿不到 space → undefined → byte-identical output).
        notesScopeKey: resolveNotesScopeKey(this.config.session),
        // POO-260 U-C10：已登录且运营开 → 旧 Notes 常驻段冻结（未登录窗口
        // false → 旧段保留，MEM-41）。
        legacyNotesFrozen: resolveLegacyNotesFrozen(this.config.session),
      });
      const currentCoAuthorPref = getCoAuthorPreference();

      if (this.pinnedPreferencesPrompt === null) {
        // First chat in this session - pin current values
        this.pinnedPreferencesPrompt = currentPreferencesPrompt;
        this.pinnedIncludeCoAuthoredBy = currentCoAuthorPref;
        debug('[chat] Pinned system prompt components for session consistency');
      } else {
        // Detect drift: warn user if context has changed since session started
        const preferencesDrifted = currentPreferencesPrompt !== this.pinnedPreferencesPrompt;

        if (preferencesDrifted && !this.preferencesDriftNotified) {
          yield {
            type: 'info',
            message: `Note: Your preferences changed since this session started. Start a new session to apply changes.`,
          };
          this.preferencesDriftNotified = true;
          debug(`[chat] Detected drift in: preferences`);
        }
      }

      // Check if we have binary attachments that need the AsyncIterable interface
      const hasBinaryAttachments = attachments?.some(a => a.type === 'image' || a.type === 'pdf');
      this.lastTurnHadAttachments = !!hasBinaryAttachments;

      // Validate we have something to send
      if (!userMessage.trim() && (!attachments || attachments.length === 0)) {
        yield { type: 'error', message: 'Cannot send empty message' };
        // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
        // turn (abort paths included) land BEFORE the terminal event — after
        // 'complete' processEvent would drop or misplace them.
        yield* this.drainDelegateSubactivity();
        yield { type: 'complete' };
        return;
      }

      // Pre-spawn detection: a stale `branchFromSdkCwd` carried across machines
      // (via "Send to Workspace") points at a directory that doesn't exist
      // locally. Feeding that into spawn() returns ENOENT, which the SDK
      // wraps as "Claude Code native binary not found at …" — sending users
      // hunting for a bundling bug. Catch it here and route through the same
      // branch fallback recovery the post-failure path uses.
      if (
        !_isRetry &&
        this.branchFromSdkCwd &&
        this.branchFromSdkSessionId &&
        !isExistingDirectory(this.branchFromSdkCwd)
      ) {
        yield* this.recoverFromStaleBranchFork(userMessage, attachments, /* isPreSpawn */ true, originalQueryAbortController);
        return;
      }

      // Get centralized mini agent configuration (from BaseAgent)
      // This ensures Claude and Codex agents use the same detection and constants
      const miniConfig = this.getMiniAgentConfig();

      // Block SDK tools that require UI we don't have (plus, POO-535, on an
      // armed turn the Claude-native subagent paths — see
      // claudeDisallowedTools: Task/Agent close exactly when the unified
      // delegate path opens; an unarmed turn keeps the pre-upgrade surface).
      // Note: Mini agents use a minimal tool list directly, so no additional blocking needed
      const disallowedTools: string[] = claudeDisallowedTools(this.allowDelegate);

      // POO-535 (审查建议 9): the delegate parent-id FIFO resets with the
      // turn — stamps from a broken previous turn must never satisfy this
      // turn's handlers.
      this.pendingDelegateToolUseIds = [];

      // Build MCP servers config
      // Mini agents: only session tools (config_validate) to minimize token usage
      // Regular agents: full set including preferences, docs, and user sources

      // Build per-source proxy servers from centralized MCP pool (if available)
      const sourceProxies = this.config.mcpPool ? createSourceProxyServers(this.config.mcpPool) : {};
      const sourceProxyCount = Object.keys(sourceProxies).length;
      if (sourceProxyCount > 0) {
        debug('[chat] Source proxy servers created for', sourceProxyCount, 'sources');
      }

      // Build full MCP servers set first, then filter for mini agents
      const fullMcpServers: Options['mcpServers'] = {
        // Session-scoped tools (SubmitPlan, source_test, update_user_preferences, transform_data, etc.)
        // request_user_input / render_ui visibility is computed per-turn by the
        // session layer (desktop turns + the explicit Edit Popover exception);
        // mini sessions are only reachable with that exception, so the flags are
        // authoritative here — no additional mini gate.
        session: getSessionScopedTools(
          sessionId,
          this.workspaceRootPath,
          undefined,
          this.sessionStorage,
          this.workingDirectory,
          { allowRequestUserInput: this.allowRequestUserInput, allowRenderUi: this.allowRenderUi, allowGenerateApp: this.allowGenerateApp, allowGoalUpdate: this.allowGoalUpdate, allowProjectContext: this.allowProjectContext, allowFeishuConnectorTools: this.allowFeishuConnectorTools, allowDingtalkConnectorTools: this.allowDingtalkConnectorTools, allowWecomConnectorTools: this.allowWecomConnectorTools, projectFilesWritable: this.projectFilesWritable, allowFileEditAt: this.allowFileEditAt, allowProjectAutomations: sessionAllowsProjectAutomations(sessionId), allowDelegate: this.allowDelegate, allowChatFileSend: this.allowChatFileSend, allowPlanModeRequest: this.allowPlanModeRequest, allowPoloCapabilities: this.allowPoloCapabilities, allowMemoryTools: sessionMemoryChannelActive(sessionId), sessionDir: this.resolveSessionDir() },
        ),
        // Polo AI documentation - always available for searching setup guides
        // This is a public Mintlify MCP server, no auth needed
        'polo-ai-docs': {
          type: 'http',
          url: 'https://app.polo.z-h-ai.com/docs/mcp',
        },
        // Per-source proxy servers from centralized MCP pool (MCP + API sources)
        // Each source gets its own SDK server keyed by slug (e.g., 'linear', 'github', 'gmail')
        // so the SDK produces correct tool names: mcp__{slug}__{toolName}
        ...sourceProxies,
      };

      // Mini agents: filter to minimal set using centralized keys
      // Regular agents: use full set including docs and user sources
      const mcpServers: Options['mcpServers'] = miniConfig.enabled
        ? this.filterMcpServersForMiniAgent(fullMcpServers, miniConfig.mcpServerKeys)
        : fullMcpServers;
      
      // Configure SDK options
      // Model is always set by caller via connection config
      const model = this._model;

      // Log provider context for diagnostics (custom base URL = third-party provider)
      const defaultConnSlug = getDefaultLlmConnection();
      const defaultConn = defaultConnSlug ? getLlmConnection(defaultConnSlug) : null;
      const activeBaseUrl = defaultConn?.baseUrl;
      if (activeBaseUrl) {
        debug(`[chat] Custom provider: baseUrl=${activeBaseUrl}, model=${model}, hasApiKey=${!!this.config.envOverrides?.ANTHROPIC_API_KEY}`);
      }

      const thinkingOptions = resolveClaudeThinkingOptions({
        thinkingLevel: this._thinkingLevel,
        model,
        providerType: this.config.providerType,
        minimizeThinking: miniConfig.minimizeThinking,
      });
      if ('effort' in thinkingOptions && thinkingOptions.effort) {
        debug(`[chat] Thinking: level=${this._thinkingLevel}, effort=${thinkingOptions.effort}`);
      } else if ('maxThinkingTokens' in thinkingOptions) {
        debug(`[chat] Thinking: level=${this._thinkingLevel}, tokens=${thinkingOptions.maxThinkingTokens}`);
      } else {
        debug(`[chat] Thinking: level=${this._thinkingLevel}, disabled`);
      }

      // NOTE: Parent-child tracking for subagents is documented below (search for
      // "PARENT-CHILD TOOL TRACKING"). The SDK's parent_tool_use_id is authoritative.

      // Clear stderr buffer at start of each query
      this.lastStderrOutput = [];

      // Log mini agent mode details (using centralized config)
      if (miniConfig.enabled) {
        debug('[ClaudeAgent] 🤖 MINI AGENT mode - optimized for quick config edits');
        debug('[ClaudeAgent] Mini agent optimizations:', {
          model,
          tools: miniConfig.tools,
          mcpServers: miniConfig.mcpServerKeys,
          thinking: 'disabled',
          systemPrompt: 'lean (no Claude Code preset)',
        });
      }

      // Enable 1M context window for models that support it.
      // Despite Anthropic docs claiming 1M is GA, the API still defaults to 200k
      // without an explicit opt-in. The betas header only works for API key users;
      // for OAuth the [1m] model suffix is the way. Use the suffix unconditionally
      // since it works for both auth paths. See: anthropics/claude-agent-sdk-typescript#238
      // Gated by enable1MContext in global config (~/.polo-ai/config.json).
      // The interceptor also reads this to strip the SDK-injected beta header.
      const use1M = this.config.enable1MContext !== false;
      const effectiveModel = use1M && getModelContextWindow(model) === 1_000_000
        ? `${model}[1m]`
        : model;

      // Capture the resolved spawn cwd here (rather than via an instance
      // field) so the catch handler reads the value passed to *this*
      // chatImpl invocation, not state left over from an earlier call.
      const resolvedCwd = this.resolveSpawnCwd({ isRetry: _isRetry, sessionId });
      // POO-535 (审查建议 13d): the brain runs in the SAME working directory
      // as THIS turn's main query (a branched session's branch cwd included)
      // — re-deriving it with isRetry:true in sendDelegateRun would silently
      // differ from the main query's view.
      this.currentTurnSpawnCwd = resolvedCwd;

      const options: Options = {
        ...this.getInvocationDefaultOptions(),
        // POO-205 C7b (P1-5): enterprise sessions get settingSources: [] —
        // the SDK never reads the user's personal settings cascade.
        ...this.enterpriseSdkOptionOverrides(),
        model: effectiveModel,
        // Capture stderr from SDK subprocess for error diagnostics
        // This helps identify why sessions fail with "process exited with code 1"
        stderr: (data: string) => {
          // Log to both debug file AND console for visibility
          debug('[SDK stderr]', data);
          console.error('[SDK stderr]', data);
          // Keep last 20 lines to avoid unbounded memory growth
          this.lastStderrOutput.push(data);
          if (this.lastStderrOutput.length > 20) {
            this.lastStderrOutput.shift();
          }
        },
        // Thinking config is provider-aware:
        // - true Anthropic backends use adaptive thinking + effort
        // - anthropic_compat/custom endpoints fall back to token budgets
        // - non-Claude models disable thinking entirely
        ...thinkingOptions,
        // System prompt configuration:
        // - Mini agents: Use custom (lean) system prompt without Claude Code preset
        // - Normal agents: Append to Claude Code's system prompt (recommended by docs)
        systemPrompt: miniConfig.enabled
          ? this.getMiniSystemPrompt()
          : {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              // Working directory included for monorepo context file discovery
              append: this.buildPresetAppendSystemPrompt(),
            },
        // Use sdkCwd for SDK session storage - this is set once at session creation and never changes.
        // This ensures SDK can always find session transcripts regardless of workingDirectory changes.
        // Note: workingDirectory is still used for context injection and shown to the agent.
        // For fork attempts: use the parent's sdkCwd so the SDK subprocess can find the parent's
        // session file (stored under ~/.claude/projects/{cwd-hash}/). Without this, cross-CWD
        // branches (e.g., worktree ↔ main repo) fail with "No conversation found".
        cwd: resolvedCwd,
        includePartialMessages: true,
        // Tools configuration:
        // - Mini agents: minimal set for quick config edits (reduces token count ~70%)
        // - Regular agents: full Claude Code toolset
        tools: (() => {
          const toolsValue = miniConfig.enabled
            ? [...miniConfig.tools]  // Use centralized tool list
            : { type: 'preset' as const, preset: 'claude_code' as const };
          debug('[ClaudeAgent] 🔧 Tools configuration:', JSON.stringify(toolsValue));
          return toolsValue;
        })(),
        // Bypass SDK's built-in permission system - we handle all permissions via PreToolUse hook
        // This allows Safe Mode to properly allow read-only bash commands without SDK interference
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // User hooks from automations.json are merged with internal hooks
        hooks: (() => {
          // Build user-defined hooks from automations.json using the workspace-level AutomationSystem
          const userHooks: Partial<Record<string, SdkAutomationCallbackMatcher[]>> = this.automationSystem?.buildSdkHooks() ?? {};
          if (Object.keys(userHooks).length > 0) {
            debug('[PoloAi] User SDK hooks loaded:', Object.keys(userHooks).join(', '));
          }

          // Internal hooks for permission handling and logging
          const internalHooks: Record<string, SdkAutomationCallbackMatcher[]> = {
          PreToolUse: [{
            hooks: [guardCanonicalToolHook(
              (name, actualInput) => this.checkCanonicalSkillUse(name, actualInput, originalCanonicalTurnId),
              async (_hookInput) => {
              // Only handle PreToolUse events
              if (_hookInput.hook_event_name !== 'PreToolUse') {
                return { continue: true };
              }
              // Validate the fields we depend on are actually present
              if (!_hookInput.tool_name || !_hookInput.tool_use_id) {
                return { continue: true };
              }
              const input = _hookInput as Required<Pick<typeof _hookInput, 'tool_name' | 'tool_use_id'>> & typeof _hookInput;

              // Track Read tool calls for prerequisite checking
              if (input.tool_name === 'Read') {
                this.prerequisiteManager.trackReadTool(input.tool_input as Record<string, unknown>);
              }

              // --- Image size guard for Read tool ---
              // Must run before runPreToolUseChecks. Once an oversized image enters
              // the conversation history, the session becomes permanently stuck
              // (API rejects with 400, SDK reports success, no recovery).
              if (input.tool_name === 'Read') {
                const filePath = (input.tool_input as { file_path?: string }).file_path;
                if (filePath) {
                  const ext = filePath.toLowerCase().split('.').pop() || '';
                  if (IMAGE_READ_EXTENSIONS.has(ext)) {
                    try {
                      const stats = await stat(filePath);

                      // Stat is asynchronous: do not begin a resize/read for a
                      // query that ended or lost its original authority meanwhile.
                      if (originalQueryAbortController.signal.aborted) return blockWithReason('The original tool query was ended or aborted');
                      const afterStatDenied = await this.checkCanonicalSkillUse(input.tool_name, input.tool_input ?? {}, originalCanonicalTurnId);
                      if (afterStatDenied || originalQueryAbortController.signal.aborted) return blockWithReason(afterStatDenied ?? 'The original tool query was ended or aborted');

                      if (stats.size > IMAGE_LIMITS.MAX_RAW_SIZE) {
                        const sizeMB = (stats.size / (1024 * 1024)).toFixed(1);
                        this.onDebug?.(`Image ${filePath} is ${sizeMB}MB, attempting resize...`);

                        if (this.config.onImageResize) {
                          const resizedPath = await this.config.onImageResize(filePath, IMAGE_LIMITS.MAX_RAW_SIZE);
                          if (resizedPath) {
                            this.onDebug?.(`Image resized, redirecting Read to: ${resizedPath}`);
                            return {
                              continue: true,
                              hookSpecificOutput: {
                                hookEventName: 'PreToolUse' as const,
                                updatedInput: { ...input.tool_input as Record<string, unknown>, file_path: resizedPath },
                              },
                            };
                          }
                        }

                        return blockWithReason(
                          `Image too large (${sizeMB}MB). The API limit is 5MB base64 (~3.5MB raw). Use a smaller or compressed version.`
                        );
                      }
                    } catch (err) {
                      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                        this.onDebug?.(`Image size check failed for ${filePath}: ${err}`);
                      }
                    }
                  }
                }
              }

              // Get current permission mode (single source of truth)
              const permissionMode = getPermissionMode(sessionId);
              this.onDebug?.(`PreToolUse hook: ${input.tool_name} (sessionId=${sessionId}, permissionMode=${permissionMode})`);

              const toolInput = input.tool_input as Record<string, unknown>;
              const sanitizeToolInput = (candidate: Record<string, unknown>) =>
                sanitizeShellToolInput(
                  input.tool_name,
                  candidate,
                  this.sessionStorage.owner === 'cli',
                );

              // POO-534 出场①: the observation precedes the checks (the Nth
              // read call's PreToolUse is the trigger moment).
              this.noteBatchNudgeObservation(input.tool_name, toolInput);

              // Build RTK context fresh per call so toggling the preference
              // takes effect without restart. `getRtkPath()` is cached per
              // process; only the storage read happens each time.
              const rtkContext: RtkContext | undefined = getRtkEnabled()
                ? { enabled: true, path: getRtkPath(), exclude: [] }
                : undefined;

              // Run centralized PreToolUse checks
              const checkResult = runPreToolUseChecks({
                toolName: input.tool_name,
                input: toolInput,
                sessionId,
                permissionMode,
                workspaceRootPath: this.workspaceRootPath,
                workspaceId: extractWorkspaceSlug(this.workspaceRootPath, this.config.workspace.id),
                plansFolderPath: sessionId ? this.sessionStorage.getPlansPath(this.workspaceRootPath, sessionId) : undefined,
                dataFolderPath: sessionId ? this.sessionStorage.getDataPath(this.workspaceRootPath, sessionId) : undefined,
                workingDirectory: this.config.session?.workingDirectory,
                activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
                allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
                hasSourceActivation: !!this.onSourceActivationRequest,
                permissionManager: this.permissionManager,
                prerequisiteManager: this.prerequisiteManager,
                rtkContext,
                localAccess: this.buildLocalAccessGuardInput(),
                onDebug: (msg) => this.onDebug?.(msg),
              });

              // Consume pending steer message (if any) — will be injected via additionalContext
              const steerMsg = this.pendingSteerMessage;
              if (steerMsg) {
                this.pendingSteerMessage = null;
                this.debug(`Injecting steer via additionalContext on ${input.tool_name}`);
              }

              // POO-535 (H2): the backend-executed session tools (call_llm /
              // spawn_session / delegate) run in-process via the SDK MCP
              // server — allow straight through. The decision lives in the
              // exported, tested helper (the Claude half of the two-channel
              // delegate-pre-tool-use release); delegate_intercept joined it
              // in this card.
              if (isClaudeInProcessSessionToolIntercept(checkResult.type)) {
                // POO-535 (审查阻塞 4): an undelivered steer landing on an
                // intercept must reach the model — blocked outright on a
                // delegate call (pivoting beats paying for a superseded
                // brain), delivered as additionalContext on the short
                // call_llm/spawn_session calls.
                switch (claudeDelegateSteerDecision(!!steerMsg, checkResult.type)) {
                  case 'blockDelegateForSteer':
                    return blockWithReason(claudeSteerInterceptReason(steerMsg!));
                  case 'allowWithSteerContext':
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        additionalContext: `The user just sent a new message while you were working. Stop what you are currently doing and address their message instead:\n\n${steerMsg}`,
                      },
                    };
                  default:
                    // POO-535 (审查三轮顺手 1): the FIFO stamp lands ONLY on a
                    // call that will actually execute — every deny above (mode
                    // block, steer block, source activation) returns without
                    // stamping, so a blocked delegate never occupies a slot and
                    // later calls in the same batch keep their alignment.
                    // PreToolUse is the only surface that sees the tool_use id
                    // and it strictly precedes execution; the handler pops the
                    // OLDEST stamp (审查建议 9: hooks fire per call in dispatch
                    // order before the batch executes; the FIFO resets per
                    // turn).
                    if (input.tool_name === 'mcp__session__delegate' || input.tool_name === 'delegate') {
                      this.pendingDelegateToolUseIds.push(input.tool_use_id);
                    }
                    return { continue: true };
                }
              }

              // Translate result to SDK format
              switch (checkResult.type) {
                case 'allow':
                  {
                    // POO-365 (rule 04): a Bash call that will execute feeds the
                    // session's last-cd base (LAS-25 cross-call `cd` tracking).
                    if (input.tool_name === 'Bash' && typeof toolInput.command === 'string') {
                      this.noteBashCommandForScopeGuard(toolInput.command);
                    }
                    const sanitizedInput = sanitizeToolInput(toolInput);
                    const inputChanged = sanitizedInput !== toolInput;
                    // POO-534 出场①: the batch-delegate hint rides the SAME
                    // additionalContext field as the steer (an undelivered
                    // user message wins — the nudge stays unfired for a
                    // later read call instead of being dropped).
                    const nudgeContext = steerMsg ? undefined : this.maybeBatchDelegateNudgeContext(input.tool_name);
                    if (!steerMsg && !inputChanged && !nudgeContext) return { continue: true };
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        ...(inputChanged ? { updatedInput: sanitizedInput } : {}),
                        ...(steerMsg
                          ? { additionalContext: `The user just sent a new message while you were working. Stop what you are currently doing and address their message instead:\n\n${steerMsg}` }
                          : nudgeContext
                            ? { additionalContext: nudgeContext }
                            : {}),
                      },
                    };
                  }

                case 'modify':
                  {
                    if (input.tool_name === 'Bash' && typeof toolInput.command === 'string') {
                      this.noteBashCommandForScopeGuard(toolInput.command);
                    }
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        updatedInput: sanitizeToolInput(checkResult.input),
                        ...(steerMsg ? { additionalContext: `The user just sent a new message while you were working. Stop what you are currently doing and address their message instead:\n\n${steerMsg}` } : {}),
                      },
                    };
                  }

                case 'block': {
                  const diagnostics = getPermissionModeDiagnostics(sessionId);
                  this.onDebug?.(`__PERMISSION_BLOCK__${JSON.stringify({
                    sessionId,
                    toolName: input.tool_name,
                    effectiveMode: diagnostics.permissionMode,
                    modeVersion: diagnostics.modeVersion,
                    changedBy: diagnostics.lastChangedBy,
                    changedAt: diagnostics.lastChangedAt,
                    reason: checkResult.reason,
                  })}`);
                  return blockWithReason(checkResult.reason);
                }

                case 'source_activation_needed': {
                  const { sourceSlug, sourceExists } = checkResult;
                  if (sourceExists && this.onSourceActivationRequest) {
                    this.onDebug?.(`Source "${sourceSlug}" not active, attempting auto-enable...`);
                    try {
                      const activated = await this.onSourceActivationRequest(sourceSlug);
                      if (activated) {
                        this.onDebug?.(`Source "${sourceSlug}" auto-enabled successfully, tools available next turn`);
                        return {
                          continue: false,
                          decision: 'block' as const,
                          reason: `STOP. Source "${sourceSlug}" has been activated successfully. The tools will be available on the next turn. Do NOT try other tool names or approaches. Respond to the user now: tell them the source is now active and ask them to send their request again.`,
                        };
                      } else {
                        return {
                          continue: false,
                          decision: 'block' as const,
                          reason: `Source "${sourceSlug}" could not be activated. It may require authentication. Please check the source status and authenticate if needed.`,
                        };
                      }
                    } catch (error) {
                      return {
                        continue: false,
                        decision: 'block' as const,
                        reason: `Failed to activate source "${sourceSlug}": ${error instanceof Error ? error.message : 'Unknown error'}`,
                      };
                    }
                  } else if (sourceExists) {
                    return {
                      continue: false,
                      decision: 'block' as const,
                      reason: `Source "${sourceSlug}" is available but not enabled for this session. Please enable it in the sources panel.`,
                    };
                  } else {
                    return {
                      continue: false,
                      decision: 'block' as const,
                      reason: `Source "${sourceSlug}" could not be connected. It may need re-authentication, or the server may be unreachable. Check the source in the sidebar for details.`,
                    };
                  }
                }

                case 'call_llm_intercept':
                case 'spawn_session_intercept':
                case 'delegate_intercept':
                  // Unreachable — isClaudeInProcessSessionToolIntercept (the
                  // single decision, POO-535) already allowed these above.
                  return { continue: true };

                case 'prompt': {
                  const requestId = `perm-${input.tool_use_id}`;
                  const command = checkResult.command || '';
                  const baseCommand = checkResult.promptType === 'bash'
                    ? this.permissionManager.getBaseCommand(command)
                    : input.tool_name;
                  // POO-425 (rules 12/14): the three asking card types
                  // (`local_folder_access`, `computer_search`,
                  // `catastrophic_command`) fail CLOSED when an unattended
                  // session (capability bit false) or a missing handler
                  // reaches them — the model gets the unattended guidance
                  // BEFORE any card is created. Ordinary types keep the
                  // legacy "no handler → block with generic reason".
                  const gated = isUnattendedGatedPromptType(checkResult.promptType);

                  debug(`[PreToolUse] Requesting permission for ${input.tool_name}: ${command}`);

                  if (!this.onPermissionRequest || (gated && !this.allowLocalFolderAsking)) {
                    this.pendingPermissions.delete(requestId);
                    if (gated) {
                      this.onDebug?.(`Scope guard: ${checkResult.promptType} denied without card (canAsk=${this.allowLocalFolderAsking}, hasHandler=${!!this.onPermissionRequest})`);
                      return {
                        continue: false,
                        decision: 'block' as const,
                        reason: unattendedRequestReason(checkResult),
                      };
                    }
                    return {
                      continue: false,
                      decision: 'block' as const,
                      reason: 'No permission handler available',
                    };
                  }

                  const permissionPromise = new Promise<boolean>((resolve) => {
                    this.pendingPermissions.set(requestId, {
                      resolve,
                      toolName: input.tool_name,
                      command,
                      baseCommand,
                      type: checkResult.promptType,
                      folderKeys: checkResult.folderKeys,
                      grant: checkResult.grant,
                      rememberKey: checkResult.rememberKey,
                    });
                  });

                  if (this.onPermissionRequest) {
                    // POO-425 (rule 14): the presentation metadata derives
                    // from the SAME grant on both backends — the UI promises
                    // exactly what respondToPermission honors.
                    const canRememberForSession = checkResult.grant?.session === true;
                    this.onPermissionRequest({
                      requestId,
                      toolName: input.tool_name,
                      command,
                      description: checkResult.description,
                      type: checkResult.promptType,
                      appName: checkResult.appName,
                      reason: checkResult.reason,
                      impact: checkResult.impact,
                      requiresSystemPrompt: checkResult.requiresSystemPrompt,
                      rememberForMinutes: checkResult.rememberForMinutes,
                      commandHash: checkResult.commandHash,
                      approvalTtlSeconds: checkResult.approvalTtlSeconds,
                      canRememberForSession,
                      folderKeys: checkResult.folderKeys,
                      folderPaths: checkResult.folderPaths,
                      subject: checkResult.subject,
                      grant: checkResult.grant,
                    });
                  }

                  const allowed = await permissionPromise;
                  if (!allowed) {
                    return {
                      continue: false,
                      decision: 'block' as const,
                      // POO-425 (rule 07): the asking card types get the
                      // target-aware denial guidance instead of the generic
                      // message. Review L9: when the SM second line of
                      // defense denies because the session turned
                      // unattended mid-flight, the model gets the rule-12
                      // unattended guidance instead.
                      reason: gated
                        ? permissionDenialReason(checkResult, this.allowLocalFolderAsking, requestDeniedReason(checkResult))
                        : 'User denied permission',
                    };
                  }

                  // POO-365 (rule 04): the approved Bash call feeds the
                  // session's last-cd base (LAS-25).
                  if (input.tool_name === 'Bash' && command) {
                    this.noteBashCommandForScopeGuard(command);
                  }

                  // User approved — return with modified input if transforms were applied
                  if (checkResult.modifiedInput) {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        updatedInput: sanitizeToolInput(checkResult.modifiedInput),
                      },
                    };
                  }
                  {
                    const sanitizedInput = sanitizeToolInput(toolInput);
                    return sanitizedInput === toolInput
                      ? { continue: true }
                      : {
                          continue: true,
                          hookSpecificOutput: {
                            hookEventName: 'PreToolUse' as const,
                            updatedInput: sanitizedInput,
                          },
                        };
                  }
                }
              }
            }, originalQueryAbortController.signal)],
          }],
          // POO-425 rule 11: when macOS itself (TCC) refused access, append ONE
          // sentence of context telling the model to explain the refusal in
          // plain language (System Settings → Privacy & Security). CONTEXT
          // APPEND ONLY — `additionalContext` is the SDK 0.2.123 legal field;
          // `updatedToolOutput`/`updatedMCPToolOutput` (the reason the old
          // PostToolUse hook was removed) are deliberately NOT set, tool
          // output, exit codes and retries are untouched.
          // Review r2 中-2: PostToolUse judges ONLY a failure signal — the
          // stderr half of a Bash-shaped `tool_response`, or a string that
          // OPENS with an error marker; stdout and success-result objects are
          // never scanned (see system-permission-hint.ts). PostToolUseFailure
          // keeps judging the error string as-is.
          PostToolUse: [{
            hooks: [async (input, _hookToolUseID) => {
              const typedInput = input as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; tool_response?: unknown };
              if (typedInput.hook_event_name !== 'PostToolUse' || !typedInput.tool_name) {
                return { continue: true };
              }
              return buildSystemPermissionHookOutput(typedInput.tool_name, typedInput.tool_input, typedInput.tool_response) ?? { continue: true };
            }],
          }],
          PostToolUseFailure: [{
            hooks: [async (input, _hookToolUseID) => {
              const typedInput = input as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; error?: string };
              if (typedInput.hook_event_name !== 'PostToolUseFailure' || !typedInput.tool_name) {
                return { continue: true };
              }
              return buildSystemPermissionHookOutput(typedInput.tool_name, typedInput.tool_input, typedInput.error ?? '', 'PostToolUseFailure') ?? { continue: true };
            }],
          }],
          // For API tools (api_*), summarization happens in api-tools.ts.
          // For external MCP servers (stdio/HTTP), we cannot modify their output - they're responsible
          // for their own size management via pagination or filtering.

          // ═══════════════════════════════════════════════════════════════════════════
          // SUBAGENT HOOKS: Logging only - parent tracking uses SDK's parent_tool_use_id
          // ═══════════════════════════════════════════════════════════════════════════
          SubagentStart: [{
            hooks: [async (input, _hookToolUseID) => {
              const typedInput = input as { agent_id?: string; agent_type?: string };
              debug(`[ClaudeAgent] SubagentStart: agent_id=${typedInput.agent_id}, type=${typedInput.agent_type}`);
              return { continue: true };
            }],
          }],
          SubagentStop: [{
            hooks: [async (input, _toolUseID) => {
              const typedInput = input as { agent_id?: string; agent_transcript_path?: string };
              debug(`[ClaudeAgent] SubagentStop: agent_id=${typedInput.agent_id}, transcript=${typedInput.agent_transcript_path ?? 'none'}`);
              return { continue: true };
            }],
          }],
          };

          // Merge internal hooks with user hooks from automations.json
          // Internal hooks run first (permissions), then user hooks
          const mergedHooks: Record<string, SdkAutomationCallbackMatcher[]> = { ...internalHooks };
          for (const [event, matchers] of Object.entries(userHooks) as [string, SdkAutomationCallbackMatcher[]][]) {
            if (!matchers) continue;
            if (mergedHooks[event]) {
              // Append user hooks after internal hooks
              mergedHooks[event] = [...mergedHooks[event]!, ...matchers];
            } else {
              // Add new event hooks
              mergedHooks[event] = matchers;
            }
          }

          return mergedHooks;
        })(),
        // Continue from previous session if we have one (enables conversation history & auto compaction)
        // Skip resume on retry (after session expiry) to start fresh
        // For branched sessions: fork the parent session so the agent has full conversation context
        ...(!_isRetry && this.sessionId
          ? { resume: this.sessionId }
          : !_isRetry && this.branchFromSdkSessionId
            ? {
                resume: this.branchFromSdkSessionId,
                forkSession: true,
                // Trim the forked conversation at the branch point so the model
                // only sees messages up to where the user branched, not the full parent.
                ...(this.branchFromSdkTurnId ? { resumeSessionAt: this.branchFromSdkTurnId } : {}),
              }
            : {}),
        mcpServers,
        // NOTE: This callback is NOT called by the SDK because we set `permissionMode: 'bypassPermissions'` above.
        // All permission logic is handled via the PreToolUse hook instead (see hooks.PreToolUse above).
        // Bash permission logic is in PreToolUse where it actually executes.
        canUseTool: async (_toolName, input) => {
          return { behavior: 'allow' as const, updatedInput: input as Record<string, unknown> };
        },
        // Selectively disable tools - file tools are disabled (use MCP), web/code controlled by settings
        disallowedTools,
        // No plugins — skills are handled by BaseAgent.chat() via read-before-execute
        // (the model reads SKILL.md files directly, enforced by PrerequisiteManager)
        plugins: [],
      };

      // Capture the binary path the SDK will actually use (Electron-bundled custom
      // path, CLI/dev-runtime path from getDefaultOptions, or undefined for SDK
      // auto-discovery via node_modules). Used by the ENOENT classifier to tell
      // "binary missing" apart from "cwd missing" — both surface as ENOENT from spawn().
      const resolvedBinaryPath = options.pathToClaudeCodeExecutable;

      // Track whether we're trying to resume a session (for error handling)
      // Also covers branch fork attempts where sessionId is null but branchFromSdkSessionId is set
      const wasResuming = !_isRetry && (!!this.sessionId || !!this.branchFromSdkSessionId);
      // Track whether this turn attempted branch-point cutoff via resumeSessionAt.
      // Needed for targeted fallback when the parent message UUID no longer exists server-side.
      const attemptedBranchCutoff = !_isRetry && !!this.branchFromSdkSessionId && !!this.branchFromSdkTurnId;

      // Log resume attempt for debugging session failures
      if (wasResuming) {
        debug(`[ClaudeAgent] Attempting to resume SDK session: ${this.sessionId}`);
        if (this.branchFromSdkSessionId) {
          debug(`[ClaudeAgent] Branch fork: parentSdkSessionId=${this.branchFromSdkSessionId}, branchFromSdkCwd=${this.branchFromSdkCwd}, resumeSessionAt=${this.branchFromSdkTurnId}, childSdkCwd=${this.config.session?.sdkCwd}`);
        }
      } else {
        debug(`[ClaudeAgent] Starting fresh SDK session (no resume)`);
      }

      // Create AbortController for this query - allows force-stopping via forceAbort()
      this.currentQueryAbortController = originalQueryAbortController;
      // The query's abort state is installed — the turn is genuinely
      // abortable from here (chat-start reservation signal).
      this.signalTurnQueryLive();
      const optionsWithAbort = {
        ...options,
        abortController: originalQueryAbortController,
      };

      // Known SDK slash commands that bypass context wrapping.
      // These are sent directly to the SDK without date/session/source context.
      // Currently only 'compact' is supported - add more here as needed.
      const SDK_SLASH_COMMANDS = ['compact'] as const;

      // Detect SDK slash commands - must be sent directly without context wrapping.
      // Pattern: /command or /command <instructions>
      const trimmedMessage = userMessage.trim();
      const commandMatch = trimmedMessage.match(/^\/([a-z]+)(\s|$)/i);
      const commandName = commandMatch?.[1]?.toLowerCase();
      const isSlashCommand = commandName &&
        SDK_SLASH_COMMANDS.includes(commandName as typeof SDK_SLASH_COMMANDS[number]) &&
        !attachments?.length;

      // For SDK-fork branches: prepend a one-time context hint so the model treats
      // the parent conversation history (already in the SDK's messages via --fork-session)
      // as part of this conversation. Without this, the model sees new session metadata
      // and treats prior messages as "not this session."
      // branchFromSdkSessionId is non-null only on the first message (cleared after fork/recovery).
      let effectiveUserMessage = userMessage;
      if (!_isRetry && this.branchFromSdkSessionId) {
        const branchHint = `<branch_context>
This is a branched conversation. All prior messages in this conversation are part of your shared context with the user. When the user refers to "this conversation" or asks what you discussed, include the full conversation history — not just messages after the branch point.
</branch_context>`;
        effectiveUserMessage = `${branchHint}\n\n${userMessage}`;
        debug('[chat] Injected SDK-fork branch context hint into first message');
      }

      // Create the query - handle slash commands, binary attachments, or regular messages
      if (isSlashCommand) {
        // Send slash commands directly to SDK without context wrapping.
        // The SDK processes these as internal commands (e.g., /compact triggers compaction).
        debug(`[chat] Detected SDK slash command: ${trimmedMessage}`);
        this.currentQuery = query({ prompt: trimmedMessage, options: optionsWithAbort });
      } else if (hasBinaryAttachments) {
        const sdkMessage = this.buildSDKUserMessage(effectiveUserMessage, attachments);
        async function* singleMessage(): AsyncIterable<SDKUserMessage> {
          yield sdkMessage;
        }
        this.currentQuery = query({ prompt: singleMessage(), options: optionsWithAbort });
      } else {
        // Simple string prompt for text-only messages (may include text file contents)
        const prompt = this.buildTextPrompt(effectiveUserMessage, attachments);
        this.currentQuery = query({ prompt, options: optionsWithAbort });
      }

      // Initialize event adapter for this turn
      // Session directory prevents race condition when concurrent sessions clobber toolMetadataStore.
      const metadataSessionDir = this.sessionStorage.getSessionPath(this.workspaceRootPath, sessionId);
      this.eventAdapter.updateSessionDir(metadataSessionDir);
      this.eventAdapter.startTurn();

      // Process SDK messages and convert to AgentEvents
      const summarizeCallback = this.getSummarizeCallback();
      let receivedComplete = false;
      // Track whether we received any assistant content (for empty response detection)
      // When SDK returns empty response (e.g., failed resume), we need to detect and recover
      let receivedAssistantContent = false;
      let suppressedSessionExpiredError = false;
      let suppressedBranchCutoffError = false;
      // Source-activation auto-restart drain controller (#790). Captures the
      // pending restart on the first triggering tool_result and drains sibling
      // tool_results from the same parallel-tool batch before firing
      // `source_activated` + `forceAbort` — otherwise the session journal
      // ends up with orphan `tool_use` IDs that block subsequent sends.
      const sourceActivationDrain = new SourceActivationDrainController('batch-boundary');
      try {
        for await (const message of this.currentQuery) {
          // Track if we got any text content from assistant
          if ('type' in message && message.type === 'assistant' && 'message' in message) {
            const assistantMsg = message.message as { content?: unknown[] };
            if (assistantMsg.content && Array.isArray(assistantMsg.content) && assistantMsg.content.length > 0) {
              receivedAssistantContent = true;
            }
          }
          // Also track text_delta events as assistant content (nested in stream_event)
          if ('type' in message && message.type === 'stream_event' && 'event' in message) {
            const event = (message as { event: { type: string } }).event;
            if (event.type === 'content_block_delta' || event.type === 'message_start') {
              receivedAssistantContent = true;
            }
          }

          // Capture session ID for conversation continuity (only when it changes)
          if ('session_id' in message && message.session_id && message.session_id !== this.sessionId) {
            this.sessionId = message.session_id;
            // Notify caller of new SDK session ID (for immediate persistence)
            this.config.onSdkSessionIdUpdate?.(message.session_id);
            // Retire in-memory branch fork metadata (persistence handled by callback)
            if (this.branchFromSdkSessionId) {
              debug(`[ClaudeAgent] Branch fork established, retiring in-memory fork metadata`);
              this.branchFromSdkSessionId = null;
              this.branchFromSdkCwd = null;
              this.branchFromSdkTurnId = null;
            }
          }

          // POO-535 (B1): sub-activity events queued by the delegate
          // coordinator ride the SAME chat stream — interleaved ahead of the
          // next adapted event so processEvent persists them (never sendEvent).
          yield* this.drainDelegateSubactivity();
          const events = await this.eventAdapter.adapt(message);
          for (const event of events) {
            // After source_test (or any session-scoped tool) successfully activates a
            // new source, activateSourceInSessionFn stashes a restart descriptor on the
            // agent. The drain controller captures the descriptor on the first
            // triggering tool_result and short-circuits per-event handling for any
            // sibling tool_results / synthetic background events in the same
            // adapted batch. The fire (yield source_activated + forceAbort) happens
            // at end-of-batch below, NOT here — see #790 for the symptoms when
            // siblings were dropped.
            if (sourceActivationDrain.observe(event, () => this.consumePendingSourceActivationRestart())) {
              yield event;
              continue;
            }

            // Check for tool-not-found errors on inactive sources and attempt auto-activation
            const inactiveSourceError = this.detectInactiveSourceToolError(event, this.eventAdapter.getToolIndex());

            if (inactiveSourceError && this.onSourceActivationRequest) {
              const { sourceSlug, toolName } = inactiveSourceError;

              this.onDebug?.(`Detected tool call to inactive source "${sourceSlug}", attempting activation...`);

              try {
                const activated = await this.onSourceActivationRequest(sourceSlug);

                if (activated) {
                  this.onDebug?.(`Source "${sourceSlug}" activated successfully, interrupting turn for auto-retry`);

                  // Yield source_activated event immediately for auto-retry
                  yield {
                    type: 'source_activated' as const,
                    sourceSlug,
                    originalMessage: userMessage,
                  };

                  // Interrupt the turn - no point letting the model continue without the tools
                  // The abort will cause the loop to exit and emit 'complete'
                  this.forceAbort(AbortReason.SourceActivated);
                  return; // Exit the generator
                } else {
                  this.onDebug?.(`Source "${sourceSlug}" activation failed (may need auth)`);
                  // Let the original error through, but with more context
                  const toolResultEvent = event as Extract<AgentEvent, { type: 'tool_result' }>;
                  yield {
                    type: 'tool_result' as const,
                    toolUseId: toolResultEvent.toolUseId,
                    toolName: toolResultEvent.toolName,
                    result: `Source "${sourceSlug}" could not be activated. It may require authentication. Please check the source status in the sources panel.`,
                    isError: true,
                    input: toolResultEvent.input,
                    turnId: toolResultEvent.turnId,
                    parentToolUseId: toolResultEvent.parentToolUseId,
                  };
                  continue;
                }
              } catch (error) {
                this.onDebug?.(`Source "${sourceSlug}" activation error: ${error}`);
                // Let original error through
              }
            }

            // Reset prerequisite state on compaction (LLM loses guide content)
            if (event.type === 'info' && event.message === 'Compacted Conversation') {
              this.resetPrerequisiteState();
            }

            // Intercept large/binary/media-rich tool results — save assets to disk,
            // preserve original JSON when needed, and/or summarize oversized text.
            if (event.type === 'tool_result' && !event.isError && event.result) {
              const guarded = await guardLargeResult(event.result, {
                sessionPath: metadataSessionDir,
                toolName: event.toolName || 'unknown',
                input: event.input,
                summarize: summarizeCallback,
                contextWindow: this.usageTracker.getContextWindow(),
              });
              if (guarded) {
                yield { ...event, result: guarded };
                continue;
              }
            }

            // Suggest CLI tools when Read fails on convertible file types
            if (event.type === 'tool_result' && event.toolName === 'Read' && event.isError && event.result) {
              const filePath = typeof event.input?.file_path === 'string' ? event.input.file_path : undefined;
              if (filePath) {
                const ext = filePath.split('.').pop()?.toLowerCase();
                const hint = ext ? CONVERTIBLE_FILE_HINTS[ext] : undefined;
                if (hint) {
                  // Split "or" alternatives into separate backtick-wrapped commands
                  const commands = hint.split(' or ').map(cmd => `\`${cmd} "${filePath}"\``).join(' or ');
                  yield { ...event, result: `${event.result}\n\nTip: Use ${commands} to convert this file to readable text.` };
                  continue;
                }
              }
            }

            // Suppress session-expired errors during resume/fork — don't yield
            // them to the caller. The post-loop recovery (wasResuming check)
            // will handle the retry. Without this, the error event reaches the
            // SessionManager which shows it as a toast before recovery runs.
            if (
              wasResuming && !_isRetry &&
              event.type === 'error' &&
              'message' in event && typeof event.message === 'string' &&
              event.message.includes('No conversation found with session ID')
            ) {
              debug('[SESSION_DEBUG] Suppressing session-expired error event for recovery:', event.message);
              suppressedSessionExpiredError = true;
              continue;
            }

            // Suppress resumeSessionAt branch-cutoff failures when the requested
            // parent message UUID no longer exists server-side (e.g., compaction/TTL).
            // We'll retry once without resumeSessionAt.
            if (
              attemptedBranchCutoff && wasResuming && !_isRetry &&
              event.type === 'error' &&
              'message' in event && typeof event.message === 'string' &&
              event.message.includes('No message found with message.uuid')
            ) {
              debug('[SESSION_DEBUG] Suppressing missing-UUID branch cutoff error for fallback:', event.message);
              suppressedBranchCutoffError = true;
              continue;
            }

            // Also suppress the complete event that follows a suppressed error —
            // recovery will produce its own completion flow.
            if ((suppressedSessionExpiredError || suppressedBranchCutoffError) && event.type === 'complete') {
              debug('[SESSION_DEBUG] Suppressing complete event after suppressed resume/fork error');
              receivedComplete = true; // prevent duplicate complete emission
              continue;
            }

            if (event.type === 'complete') {
              receivedComplete = true;
            }
            yield event;
          }

          // End-of-batch fire (#790): if the drain controller captured a
          // pending source-activation restart while iterating this adapted
          // SDK message, all sibling tool_results / interleaved synthetic
          // events have now been yielded. Emit `source_activated` and abort.
          const sourceActivationFire = sourceActivationDrain.shouldFireAtBoundary();
          if (sourceActivationFire) {
            this.onDebug?.(`source_test activated "${sourceActivationFire.sourceSlug}", drained sibling tool_results, restarting turn`);
            yield sourceActivationFire;
            this.forceAbort(AbortReason.SourceActivated);
            return;
          }
        }

        // Stream-end fallback (#790): the SDK stream ended without any batch
        // boundary firing — defensive against the SDK closing in the same
        // adapted batch the capture happened in. `return` is critical here —
        // without it we fall through to flushPending + the defensive
        // `complete` emission below, which would corrupt the auto-restart
        // contract (renderer expects `source_activated` to be the final event).
        const sourceActivationFireAtEnd = sourceActivationDrain.shouldFireAtBoundary();
        if (sourceActivationFireAtEnd) {
          this.onDebug?.(`source_test activated "${sourceActivationFireAtEnd.sourceSlug}", stream ended mid-batch, restarting turn`);
          yield sourceActivationFireAtEnd;
          this.forceAbort(AbortReason.SourceActivated);
          return;
        }

        // Missing-UUID fallback: branch cutoff failed because resumeSessionAt target
        // no longer exists server-side. Retry once by resuming the child session
        // that was already established (without re-applying resumeSessionAt).
        if (suppressedBranchCutoffError && !_isRetry && this.sessionId) {
          debug('[SESSION_DEBUG] >>> DETECTED MISSING-UUID BRANCH CUTOFF ERROR - retrying on child session without cutoff');
          yield { type: 'info', message: 'Branch point was compacted on server, retrying with nearest available context...' };
          yield* this.retryOriginalQuery(originalQueryAbortController, userMessage, attachments);
          return;
        }

        // Detect empty response when resuming - SDK silently fails resume if session is invalid
        // In this case, we got a new session ID but no assistant content
        debug('[SESSION_DEBUG] Post-loop check: wasResuming=', wasResuming, 'receivedAssistantContent=', receivedAssistantContent, '_isRetry=', _isRetry);
        if (wasResuming && !receivedAssistantContent && !_isRetry) {
          debug('[SESSION_DEBUG] >>> DETECTED EMPTY RESPONSE - triggering recovery');
          const wasBranchFork = !!this.branchFromSdkSessionId;
          if (wasBranchFork) {
            // Branch-fork failure: route through the shared helper so all four
            // fork fields are persisted atomically (sdkSessionId + branchFromSdk*),
            // and the parent conversation summary is injected into the retry.
            yield* this.recoverFromStaleBranchFork(userMessage, attachments, /* isPreSpawn */ false, originalQueryAbortController);
            return;
          }
          // Regular resume failure (no branch fork): clear the session and retry
          // with raw recovery context. onSdkSessionIdCleared persists the
          // cleared sdkSessionId; there are no branch fields to clear here.
          this.sessionId = null;
          this.config.onSdkSessionIdCleared?.();
          this.pinnedPreferencesPrompt = null;
          this.pinnedIncludeCoAuthoredBy = null;
          this.preferencesDriftNotified = false;

          let retryMessage = userMessage;
          const recoveryContext = this.buildRecoveryContext();
          if (recoveryContext) retryMessage = recoveryContext + userMessage;

          yield { type: 'info', message: 'Restoring conversation context...' };
          yield* this.retryOriginalQuery(originalQueryAbortController, retryMessage, attachments, { isRetry: true });
          return;
        }

        // Defensive: flush any pending text that wasn't emitted
        // This can happen if the SDK sends an assistant message with text but skips the
        // message_delta event that normally triggers text_complete (rare edge scenarios)
        const flushedEvent = this.eventAdapter.flushPending();
        if (flushedEvent) {
          yield flushedEvent;
        }

        // Defensive: emit complete if SDK didn't send result message
        if (!receivedComplete) {
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
        }
      } catch (sdkError) {
        // Debug: log inner catch trigger (stderr to avoid SDK JSON pollution)
        console.error(`[ClaudeAgent] INNER CATCH triggered: ${sdkError instanceof Error ? sdkError.message : String(sdkError)}`);

        // Handle user interruption
        if (sdkError instanceof AbortError) {
          const reason = this.lastAbortReason;
          this.lastAbortReason = null;  // Clear for next time

          // If interrupted before receiving any assistant content AND this was the first message,
          // clear session ID to prevent broken resume state where SDK session file is empty/invalid.
          // For later messages (messageCount > 0), keep the session ID to preserve conversation history.
          // The SDK session file should have valid previous turns we can resume from.
          if (!receivedAssistantContent && this.sessionId) {
            // Check if there are previous messages (completed turns) in this session
            // If yes, keep the session ID to preserve history on resume
            const hasCompletedTurns = this.config.getRecoveryMessages && this.config.getRecoveryMessages().length > 0;

            if (!hasCompletedTurns) {
              // First message was interrupted before any response - SDK session is empty/corrupt
              debug('[SESSION_DEBUG] First message interrupted before assistant content - clearing sdkSessionId:', this.sessionId);
              this.sessionId = null;
              this.config.onSdkSessionIdCleared?.();
            } else {
              // Later message interrupted - SDK session has valid history, keep it for resume
              debug('[SESSION_DEBUG] Later message interrupted - keeping sdkSessionId for history preservation:', this.sessionId);
            }
          }

          // Only emit "Interrupted" status for user-initiated stops
          // Plan submissions and redirects should be silent
          if (reason === AbortReason.UserStop) {
            yield { type: 'status', message: 'Interrupted' };
          }
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        // Get error message regardless of error type
        // Note: SDK text errors like "API Error: 402..." are primarily handled in useAgent.ts
        // via text_complete event. This is a fallback for errors that don't emit text first.
        // parseError() will detect status codes (402, 401, etc.) in the raw message.
        const rawErrorMsg = sdkError instanceof Error ? sdkError.message : String(sdkError);
        const errorMsg = rawErrorMsg.toLowerCase();

        // Debug logging - always log the actual error and context
        this.onDebug?.(`Error in chat: ${rawErrorMsg}`);
        this.onDebug?.(`Context: wasResuming=${wasResuming}, isRetry=${_isRetry}`);

        // Check for auth errors - these won't be fixed by clearing session
        const isAuthError =
          errorMsg.includes('unauthorized') ||
          errorMsg.includes('401') ||
          errorMsg.includes('authentication failed') ||
          errorMsg.includes('invalid api key') ||
          errorMsg.includes('invalid x-api-key');

        if (isAuthError) {
          // Auth errors surface immediately - session manager handles retry by recreating agent
          const typedError = parseError(new Error(rawErrorMsg));
          yield { type: 'typed_error', error: typedError };
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        // Rate limit errors - don't retry immediately, surface to user
        const isRateLimitError =
          errorMsg.includes('429') ||
          errorMsg.includes('rate limit') ||
          errorMsg.includes('too many requests');

        if (isRateLimitError) {
          // Parse to typed error using the captured/processed error message
          const typedError = parseError(new Error(rawErrorMsg));
          yield { type: 'typed_error', error: typedError };
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        // Check for billing/payment errors (402) - don't retry these
        const isBillingError =
          errorMsg.includes('402') ||
          errorMsg.includes('payment required') ||
          errorMsg.includes('billing');

        if (isBillingError) {
          // Parse to typed error using the captured/processed error message, not the original SDK error
          // This ensures parseError sees "402 Payment required" instead of "process exited with code 1"
          const typedError = parseError(new Error(rawErrorMsg));
          yield { type: 'typed_error', error: typedError };
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        // Check for .claude.json corruption — the SDK subprocess crashes if this file
        // is empty, BOM-encoded, or contains invalid JSON. Two error patterns:
        //   1. "CLI output was not valid JSON" — CLI wrote plain-text error to stdout
        //   2. "process exited with code 1" with stderr mentioning config corruption
        // See: claude-code#14442 (BOM), #2593 (empty file), #18998 (race condition)
        const stderrForConfigCheck = this.lastStderrOutput.join('\n').toLowerCase();
        const isConfigCorruption =
          (errorMsg.includes('not valid json') && (errorMsg.includes('claude') || errorMsg.includes('configuration'))) ||
          (errorMsg.includes('process exited with code') && (
            stderrForConfigCheck.includes('claude.json') ||
            stderrForConfigCheck.includes('configuration file') ||
            stderrForConfigCheck.includes('corrupted')
          ));

        if (isConfigCorruption && !_isRetry) {
          debug('[ClaudeAgent] Detected .claude.json corruption, repairing and retrying...');
          // Reset the once-per-process guard so ensureClaudeConfig() runs again
          // on the retry — it will repair the file before the next subprocess spawn
          resetClaudeConfigCheck();
          yield { type: 'info', message: 'Repairing configuration file...' };
          yield* this.retryOriginalQuery(originalQueryAbortController, userMessage, attachments, { isRetry: true });
          return;
        }

        // Check for SDK process errors - these often wrap underlying billing/auth issues
        // The SDK's internal Claude Code process exits with code 1 for various API errors
        const isProcessError = errorMsg.includes('process exited with code');

        // Include captured stderr in diagnostics (used by multiple checks below)
        const stderrContext = this.lastStderrOutput.length > 0
          ? this.lastStderrOutput.join('\n')
          : undefined;

        // [SESSION_DEBUG] Comprehensive logging for session recovery investigation
        debug('[SESSION_DEBUG] === ERROR HANDLER ENTRY ===');
        debug('[SESSION_DEBUG] errorMsg:', errorMsg);
        debug('[SESSION_DEBUG] rawErrorMsg:', rawErrorMsg);
        debug('[SESSION_DEBUG] isProcessError:', isProcessError);
        debug('[SESSION_DEBUG] wasResuming:', wasResuming);
        debug('[SESSION_DEBUG] _isRetry:', _isRetry);
        debug('[SESSION_DEBUG] this.sessionId:', this.sessionId);
        debug('[SESSION_DEBUG] lastStderrOutput length:', this.lastStderrOutput.length);
        debug('[SESSION_DEBUG] lastStderrOutput:', this.lastStderrOutput.join('\n'));

        // Check for expired session error - SDK session no longer exists server-side.
        // This happens when sessions expire (TTL) or are cleaned up by Anthropic.
        // Check error message, raw error, AND stderr — the SDK may propagate the error
        // through different paths depending on version/timing.
        const SESSION_EXPIRED_MARKER = 'No conversation found with session ID';
        const isSessionExpired =
          suppressedSessionExpiredError ||  // stream-level suppression already detected this
          errorMsg.includes(SESSION_EXPIRED_MARKER) ||
          (rawErrorMsg || '').includes(SESSION_EXPIRED_MARKER) ||
          (stderrContext || '').includes(SESSION_EXPIRED_MARKER);
        debug('[SESSION_DEBUG] isSessionExpired:', isSessionExpired, 'suppressedSessionExpiredError:', suppressedSessionExpiredError);

        // Missing-UUID fallback may surface as a generic process-exit error in catch,
        // even after we suppressed the underlying stream error event above.
        // If branch cutoff failed but child session is established, retry once without cutoff.
        if (suppressedBranchCutoffError && wasResuming && !_isRetry && this.sessionId) {
          debug('[SESSION_DEBUG] >>> TAKING PATH: missing-UUID branch-cutoff fallback from catch');
          yield { type: 'info', message: 'Branch point was compacted on server, retrying with nearest available context...' };
          yield* this.retryOriginalQuery(originalQueryAbortController, userMessage, attachments);
          return;
        }

        if (isSessionExpired && wasResuming && !_isRetry) {
          debug('[SESSION_DEBUG] >>> TAKING PATH: Session expired recovery');
          const wasBranchFork = !!this.branchFromSdkSessionId;
          console.error('[ClaudeAgent] SDK session expired server-side, clearing and retrying fresh');
          debug('[ClaudeAgent] SDK session expired server-side, clearing and retrying fresh');

          if (wasBranchFork) {
            // Branch-fork failure: route through the shared helper so the
            // four fork fields are persisted atomically (avoids next launch
            // reloading the dead parent and re-failing).
            yield* this.recoverFromStaleBranchFork(userMessage, attachments, /* isPreSpawn */ false, originalQueryAbortController);
            return;
          }

          // Regular resume failure: clear sessionId and retry with raw recovery context.
          this.sessionId = null;
          this.config.onSdkSessionIdCleared?.();
          this.pinnedPreferencesPrompt = null;
          this.pinnedIncludeCoAuthoredBy = null;
          this.preferencesDriftNotified = false;

          let retryMessage = userMessage;
          const recoveryContext = this.buildRecoveryContext();
          if (recoveryContext) retryMessage = recoveryContext + userMessage;

          yield { type: 'info', message: 'Session expired, restoring context...' };
          yield* this.retryOriginalQuery(originalQueryAbortController, retryMessage, attachments, { isRetry: true });
          return;
        }

        // ─────────────────────────────────────────────────────────────────
        // ENOENT handling — runs BEFORE the `if (isProcessError)` gate
        // because the SDK throws spawn ENOENT as a `ReferenceError` with
        // message "Claude Code native binary not found at …", which does
        // not contain "process exited with code". Pre-uplift, the
        // detection lived inside `isProcessError` and never fired for the
        // case we actually care about.
        // ─────────────────────────────────────────────────────────────────
        const spawnError = sdkError as NodeJS.ErrnoException;
        const isSpawnEnoent = detectSpawnEnoent({
          errorCode: spawnError.code,
          errorSyscall: spawnError.syscall,
          rawErrorMsg,
          stderr: stderrContext,
        });

        if (isSpawnEnoent) {
          const reportedBinaryPath = extractSdkReportedBinaryPath(rawErrorMsg || '');
          const { getPathToClaudeCodeExecutable } = await import('./options.ts');
          const probedBinary = reportedBinaryPath || resolvedBinaryPath || getPathToClaudeCodeExecutable();
          const probedCwd = resolvedCwd || undefined;
          const binaryExists = probedBinary ? existsSync(probedBinary) : false;
          const cwdExists = probedCwd ? isExistingDirectory(probedCwd) : false;

          debug('[ClaudeAgent] ENOENT detected', {
            probedBinary, probedCwd, binaryExists, cwdExists,
            reportedBinaryPath,
            errorCode: spawnError.code, errorSyscall: spawnError.syscall,
          });

          // Stale cwd plus a branch parent → route to recovery (covers the
          // rare race where the pre-spawn guard didn't catch a cwd that
          // vanished between check and spawn).
          if (!cwdExists && !_isRetry && this.branchFromSdkSessionId) {
            yield* this.recoverFromStaleBranchFork(userMessage, attachments, /* isPreSpawn */ false, originalQueryAbortController);
            return;
          }

          // First attempt: retry once after 2s. Covers transient causes
          // (auto-update bundle-swap window, sandbox/quarantine, race)
          // regardless of which path looks missing.
          if (!_isRetry) {
            console.error('[ClaudeAgent] spawn ENOENT, retrying in 2s', {
              sessionId: this.config.session?.id,
              probedBinary, probedCwd,
              errorCode: spawnError.code, errorSyscall: spawnError.syscall,
              stderr: (stderrContext || '').slice(0, 200),
            });
            yield { type: 'info', message: 'Reconnecting after update...' };
            await new Promise(r => setTimeout(r, 2000));
            yield* this.retryOriginalQuery(originalQueryAbortController, userMessage, attachments, { isRetry: true });
            return;
          }

          // Retry exhausted: surface a typed error pointed at the more-likely
          // cause. Cwd missing is more actionable when the binary is fine
          // (we can recover from a parent summary); otherwise blame the
          // binary (reinstall is the user's fix).
          const isCwdCause = !cwdExists && binaryExists;
          yield {
            type: 'typed_error',
            error: isCwdCause ? {
              code: 'sdk_cwd_missing',
              title: 'Branch source unavailable on this machine',
              message:
                "The folder this branched session was forked from doesn't exist on this machine. " +
                'This typically happens after importing a session from another workspace. ' +
                'Retrying will start a fresh fork from a summary of the parent conversation.',
              details: [
                probedCwd ? `Subprocess cwd: ${probedCwd}` : '',
                probedBinary ? `Binary: ${probedBinary} (${binaryExists ? 'exists' : 'missing'})` : '',
              ].filter(Boolean) as string[],
              actions: [{ key: 'r', label: 'Retry', action: 'retry' as const }],
              canRetry: true,
              retryDelayMs: 1000,
              originalError: rawErrorMsg,
            } : {
              code: 'sdk_binary_missing',
              title: 'Claude Code binary missing from app bundle',
              message:
                'The Claude Agent SDK binary expected on disk is not present. ' +
                'This usually means the app bundle is incomplete (interrupted download, partial update, ' +
                'or a security tool removed it). Reinstalling Polo AI typically fixes this.',
              details: [
                probedBinary ? `Expected binary: ${probedBinary}` : 'Binary path: unknown',
                probedCwd ? `Subprocess cwd: ${probedCwd} (${cwdExists ? 'exists' : 'missing'})` : '',
              ].filter(Boolean) as string[],
              actions: [{ key: 'r', label: 'Retry', action: 'retry' as const }],
              canRetry: true,
              retryDelayMs: 1000,
              originalError: rawErrorMsg,
            },
          };
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        if (isProcessError) {
          if (stderrContext) {
            debug('[SDK process error] Captured stderr:', stderrContext);
          }

          // Check for Windows SDK setup error (missing .claude/skills directory)
          const windowsSkillsError = buildWindowsSkillsDirError(stderrContext || rawErrorMsg);
          if (windowsSkillsError) {
            yield windowsSkillsError;
            // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
            // turn (abort paths included) land BEFORE the terminal event — after
            // 'complete' processEvent would drop or misplace them.
            yield* this.drainDelegateSubactivity();
            yield { type: 'complete' };
            return;
          }

          debug('[SESSION_DEBUG] >>> TAKING PATH: Run diagnostics (not session expired)');

          // Run diagnostics to identify specific cause (2s timeout)
          // Derive authType from the default LLM connection
          const { getDefaultLlmConnection, getLlmConnection } = await import('../config/storage.ts');
          const defaultConnSlug = getDefaultLlmConnection();
          const connection = defaultConnSlug ? getLlmConnection(defaultConnSlug) : null;
          // Map connection authType to legacy AuthType format for diagnostics
          let diagnosticAuthType: AuthType | undefined;
          if (connection) {
            if (connection.authType === 'api_key' || connection.authType === 'api_key_with_endpoint' || connection.authType === 'bearer_token') {
              diagnosticAuthType = 'api_key';
            } else if (connection.authType === 'oauth') {
              diagnosticAuthType = 'oauth_token';
            }
          }
          const diagnostics = await runErrorDiagnostics({
            authType: diagnosticAuthType,
            workspaceId: this.config.workspace?.id,
            rawError: stderrContext || rawErrorMsg,
            providerType: this.config.providerType || connection?.providerType,
            baseUrl: connection?.baseUrl,
            sessionDir: this.config.session?.id
              ? this.sessionStorage.getSessionPath(this.workspaceRootPath, this.config.session.id)
              : undefined,
          });

          debug('[SESSION_DEBUG] diagnostics.code:', diagnostics.code);
          debug('[SESSION_DEBUG] diagnostics.title:', diagnostics.title);
          debug('[SESSION_DEBUG] diagnostics.message:', diagnostics.message);

          // Get recovery actions based on diagnostic code
          const actions = diagnostics.code === 'token_expired' || diagnostics.code === 'mcp_unreachable'
            ? [
                { key: 'w', label: 'Open workspace menu', command: '/workspace' },
                { key: 'r', label: 'Retry', action: 'retry' as const },
              ]
            : diagnostics.code === 'invalid_credentials' || diagnostics.code === 'billing_error'
            ? [
                { key: 's', label: 'Update credentials', command: '/settings', action: 'settings' as const },
              ]
            : [
                { key: 'r', label: 'Retry', action: 'retry' as const },
                { key: 's', label: 'Check settings', command: '/settings', action: 'settings' as const },
              ];

          yield {
            type: 'typed_error',
            error: {
              code: diagnostics.code,
              title: diagnostics.title,
              message: diagnostics.message,
              // Include stderr in details if we captured any useful output
              details: stderrContext
                ? [...(diagnostics.details || []), `SDK stderr: ${stderrContext}`]
                : diagnostics.details,
              actions,
              canRetry: diagnostics.code !== 'billing_error' && diagnostics.code !== 'invalid_credentials',
              retryDelayMs: 1000,
              originalError: stderrContext || rawErrorMsg,
            },
          };
          // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
          // turn (abort paths included) land BEFORE the terminal event — after
          // 'complete' processEvent would drop or misplace them.
          yield* this.drainDelegateSubactivity();
          yield { type: 'complete' };
          return;
        }

        // Session-related retry: only if we were resuming and haven't retried yet
        debug('[SESSION_DEBUG] isProcessError=false, checking wasResuming fallback');
        if (wasResuming && !_isRetry) {
          debug('[SESSION_DEBUG] >>> TAKING PATH: wasResuming fallback retry');
          const wasBranchFork = !!this.branchFromSdkSessionId;

          if (wasBranchFork) {
            // Generic error during a fork attempt: route through the shared
            // helper so all four fork fields are persisted atomically and
            // the parent summary is injected into the retry.
            yield* this.recoverFromStaleBranchFork(userMessage, attachments, /* isPreSpawn */ false, originalQueryAbortController);
            return;
          }

          // Regular resume failure (no branch fork): clear sessionId only.
          this.sessionId = null;
          this.config.onSdkSessionIdCleared?.();
          this.pinnedPreferencesPrompt = null;
          this.pinnedIncludeCoAuthoredBy = null;
          this.preferencesDriftNotified = false;

          let retryMessage = userMessage;
          const recoveryContext = this.buildRecoveryContext();
          if (recoveryContext) retryMessage = recoveryContext + userMessage;

          const statusMessage = errorMsg.includes('session') || errorMsg.includes('resume')
            ? 'Conversation sync failed, restoring context...'
            : 'Request failed, retrying with context...';

          yield { type: 'info', message: statusMessage };
          yield* this.retryOriginalQuery(originalQueryAbortController, retryMessage, attachments, { isRetry: true });
          return;
        }

        debug('[SESSION_DEBUG] >>> TAKING PATH: Final fallback (show generic error)');
        // Retry also failed, or wasn't resuming - show generic error
        // (Auth, billing, and rate limit errors are handled above)
        const rawMessage = sdkError instanceof Error ? sdkError.message : String(sdkError);

        yield { type: 'error', message: rawMessage };
        // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
        // turn (abort paths included) land BEFORE the terminal event — after
        // 'complete' processEvent would drop or misplace them.
        yield* this.drainDelegateSubactivity();
        yield { type: 'complete' };
        return;
      }

    } catch (error) {
      // Debug: log outer catch trigger (stderr to avoid SDK JSON pollution)
      console.error(`[ClaudeAgent] OUTER CATCH triggered: ${error instanceof Error ? error.message : String(error)}`);
      console.error(`[ClaudeAgent] Error stack: ${error instanceof Error ? error.stack : 'no stack'}`);

      const errorMessage = error instanceof Error ? error.message : String(error);

      // Check if this is a recognizable error type
      const typedError = parseError(error);
      if (typedError.code !== 'unknown_error') {
        // Known error type - show user-friendly message with recovery actions
        yield { type: 'typed_error', error: typedError };
      } else {
        // Unknown error - show raw message
        yield { type: 'error', message: errorMessage };
      }
      // emit complete even on error so application knows we're done
      // POO-535 (B1, 审查阻塞 5): brain sub-activity entries queued during the
      // turn (abort paths included) land BEFORE the terminal event — after
      // 'complete' processEvent would drop or misplace them.
      yield* this.drainDelegateSubactivity();
      yield { type: 'complete' };
    } finally {
      originalQueryAbortController.abort();
      this.currentQuery = null;

      // POO-535 (B1, 审查阻塞 5): every terminal `complete` above drains the
      // queue itself; THIS flush is the safety net for exits that return
      // without one (e.g. the source-activation restart path), and it also
      // CLEARS the residue so a broken turn can never leak queued events
      // into the next turn.
      yield* this.flushDelegateSubactivityAtTurnEnd();

      // If a steer message was never delivered (no PreToolUse fired), notify the session
      // layer so it can re-queue the message for the next turn.
      const undeliveredSteer = this.pendingSteerMessage;
      if (undeliveredSteer) {
        this.pendingSteerMessage = null;
        this.debug(`Steer message was not delivered (no tool call fired) — emitting steer_undelivered`);
        yield { type: 'steer_undelivered' as const, message: undeliveredSteer };
      }
    }
  }

  /** SDK recovery retains the admitted turn, but closes the old query producer. */
  private async *retryOriginalQuery(
    originalController: AbortController,
    message: string,
    attachments?: FileAttachment[],
    options?: ChatOptions,
  ): AsyncGenerator<AgentEvent> {
    if (originalController.signal.aborted) return;
    originalController.abort();
    yield* this.chatImpl(message, attachments, options);
  }

  // formatSourceState() and getAuthToolName() are now delegated to this.sourceManager

  // buildRecoveryContext() is now inherited from BaseAgent
  // formatWorkspaceCapabilities() is now in PromptBuilder

  /**
   * Build a simple text prompt with embedded text file contents (for text-only messages)
   * Prepends date/time context for prompt caching optimization (keeps system prompt static)
   * Injects session state (including mode state) for every message
   */
  private buildTextPrompt(text: string, attachments?: FileAttachment[]): string {
    const parts: string[] = [];

    // Add context parts using centralized PromptBuilder
    // This includes: date/time, session state (with plansFolderPath),
    // workspace capabilities, and working directory context
    const textPromptDiagnostics = getPermissionModeDiagnostics(this.modeSessionId)
    this.debug(
      `[ModeSnapshot] sessionId=${this.modeSessionId} buildTextPrompt mode=${textPromptDiagnostics.permissionMode} ` +
      `modeVersion=${textPromptDiagnostics.modeVersion} changedBy=${textPromptDiagnostics.lastChangedBy} changedAt=${textPromptDiagnostics.lastChangedAt}`
    )
    // POO-380: plans/data paths via sessionStateFolderPaths() — follows
    // resolveSessionDir() (store dir) with the legacy fallback. See the
    // helper's review note: the constructor does not forward sessionDir yet,
    // so project sessions still get the legacy layout on this backend.
    const contextParts = this.promptBuilder.buildContextParts(
      this.sessionStateFolderPaths(),
      this.sourceManager.formatSourceState()
    );

    parts.push(...contextParts);

    // Add file attachments with stored path info (agent uses Read tool to access content)
    // Text files are NOT embedded inline to prevent context overflow from large files
    if (attachments) {
      for (const attachment of attachments) {
        if (attachment.type === 'folder') {
          // POO-330 (D2): folders ride by POSITION only — a distinct two-line
          // block, no copy, no bytes (attachment-prompt-lines.ts).
          const folderLines = attachmentPromptLines(attachment);
          if (folderLines) parts.push(folderLines);
        } else if (attachment.storedPath) {
          const pathInfo = attachmentPromptLines(attachment);
          if (pathInfo) parts.push(pathInfo);
        }
      }
    }

    // Add user's message
    if (text) {
      parts.push(text);
    }

    return parts.join('\n\n');
  }

  /**
   * Build an SDK user message with proper content blocks for binary attachments
   * Prepends date/time context for prompt caching optimization (keeps system prompt static)
   * Injects session state (including mode state) for every message
   */
  private buildSDKUserMessage(text: string, attachments?: FileAttachment[]): SDKUserMessage {
    const contentBlocks: ContentBlockParam[] = [];

    // Add context parts using centralized PromptBuilder
    // This includes: date/time, session state (with plansFolderPath),
    // workspace capabilities, and working directory context
    const sdkPromptDiagnostics = getPermissionModeDiagnostics(this.modeSessionId)
    this.debug(
      `[ModeSnapshot] sessionId=${this.modeSessionId} buildSDKUserMessage mode=${sdkPromptDiagnostics.permissionMode} ` +
      `modeVersion=${sdkPromptDiagnostics.modeVersion} changedBy=${sdkPromptDiagnostics.lastChangedBy} changedAt=${sdkPromptDiagnostics.lastChangedAt}`
    )
    // POO-380: plans/data paths via sessionStateFolderPaths() — follows
    // resolveSessionDir() (store dir) with the legacy fallback. See the
    // helper's review note: the constructor does not forward sessionDir yet,
    // so project sessions still get the legacy layout on this backend.
    const contextParts = this.promptBuilder.buildContextParts(
      this.sessionStateFolderPaths(),
      this.sourceManager.formatSourceState()
    );

    for (const part of contextParts) {
      contentBlocks.push({ type: 'text', text: part });
    }

    // Add attachments - images/PDFs are uploaded inline, text files are path-only
    // Text files are NOT embedded to prevent context overflow; agent uses Read tool
    if (attachments) {
      for (const attachment of attachments) {
        // Add path info text block so the agent knows where the file is stored
        // This enables the agent to use the Read tool to access text/office files
        if (attachment.type === 'folder') {
          // POO-330 (D2): folders ride by POSITION only — a distinct two-line
          // block, no copy, no bytes (attachment-prompt-lines.ts).
          const folderLines = attachmentPromptLines(attachment);
          if (folderLines) {
            contentBlocks.push({
              type: 'text',
              text: folderLines,
            });
          }
        } else if (attachment.storedPath) {
          const pathInfo = attachmentPromptLines(attachment);
          if (pathInfo) {
            contentBlocks.push({
              type: 'text',
              text: pathInfo,
            });
          }
        }

        // Only images and PDFs are uploaded inline (agent cannot read these with Read tool)
        if (attachment.type === 'image' && attachment.base64) {
          const mediaType = this.mapImageMediaType(attachment.mimeType);
          if (mediaType) {
            contentBlocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: mediaType,
                data: attachment.base64,
              },
            });
          }
        } else if (attachment.type === 'pdf' && attachment.base64) {
          contentBlocks.push({
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: attachment.base64,
            },
          });
        }
        // Text files: path info already added above, agent uses Read tool to access content
      }
    }

    // Add user's text message
    if (text.trim()) {
      contentBlocks.push({ type: 'text', text });
    }

    return {
      type: 'user',
      message: {
        role: 'user',
        content: contentBlocks,
      },
      parent_tool_use_id: null,
      // Session resumption is handled by options.resume, not here
      // Setting session_id here with resume option causes SDK to return empty response
      session_id: '',
    } as SDKUserMessage;
  }

  /**
   * Map file MIME types to SDK-supported image types
   */
  private mapImageMediaType(mimeType?: string): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null {
    if (!mimeType) return null;
    const supported: Record<string, 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'> = {
      'image/jpeg': 'image/jpeg',
      'image/png': 'image/png',
      'image/gif': 'image/gif',
      'image/webp': 'image/webp',
    };
    return supported[mimeType] || null;
  }

  /**
   * Parse actual API error from SDK debug log file.
   * The SDK logs errors like: [ERROR] Error in non-streaming fallback: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"},"request_id":"req_..."}
   * These go to ~/.claude/debug/{sessionId}.txt, NOT to stderr.
   *
   * Uses async retries with non-blocking delays to handle race condition where
   * SDK may still be writing to the debug file when the error event is received.
   */
  private async parseApiErrorFromDebugLog(): Promise<ClaudeSdkApiError | null> {
    if (!this.sessionId) return null;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const debugFilePath = path.join(os.homedir(), '.claude', 'debug', `${this.sessionId}.txt`);

    // Helper for non-blocking delay
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    // Retry up to 3 times with 50ms delays to handle race condition
    // where SDK emits error event before finishing debug file write
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!fs.existsSync(debugFilePath)) {
          // File doesn't exist yet, wait and retry
          if (attempt < 2) {
            await delay(50);
            continue;
          }
          return null;
        }

        // Read the file and get last 50 lines to find recent errors
        const content = fs.readFileSync(debugFilePath, 'utf-8');
        const lines = content.split('\n').slice(-50);

        // Search backwards for the most recent [ERROR] line with JSON
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          // Match [ERROR] lines containing JSON with error details
          const errorMatch = line.match(/\[ERROR\].*?(\{.*\})/);
          if (errorMatch && errorMatch[1]) {
            try {
              const parsed = JSON.parse(errorMatch[1]);
              if (parsed?.error?.message) {
                return {
                  errorType: parsed.error.type || 'error',
                  message: parsed.error.message,
                  requestId: parsed.request_id,
                };
              }
            } catch {
              // Not valid JSON, continue searching
            }
          }
        }

        // File exists but no error found yet, wait and retry
        if (attempt < 2) {
          await delay(50);
        }
      } catch {
        // File read error, wait and retry
        if (attempt < 2) {
          await delay(50);
        }
      }
    }
    return null;
  }

  /**
   * Pop a recent captured API error, preferring the session-scoped file.
   * Falls back to the legacy global file for backward compatibility.
   */
  private getCapturedApiErrorForSession() {
    const sessionId = this.config.session?.id;
    if (!sessionId) {
      return getLastApiError();
    }

    const sessionDir = this.sessionStorage.getSessionPath(this.workspaceRootPath, sessionId);
    const scoped = getLastApiError(sessionDir);
    return this.sessionStorage.owner === 'cli' ? scoped : scoped ?? getLastApiError();
  }

  /**
   * Map SDK assistant message error codes to typed error events with user-friendly messages.
   * Merges SDK code with parsed debug errors and interceptor-captured API statuses.
   */
  private async mapSDKErrorToTypedError(
    errorCode: SDKAssistantMessageError
  ): Promise<{ type: 'typed_error'; error: AgentError }> {
    const actualError = await this.parseApiErrorFromDebugLog();
    const capturedApiError = this.getCapturedApiErrorForSession();

    const error = mapClaudeSdkAssistantError(errorCode, {
      actualError,
      capturedApiError,
      userTurnHadAttachments: this.lastTurnHadAttachments,
    });

    return {
      type: 'typed_error',
      error,
    };
  }

  /**
   * Check if a tool result error indicates a "tool not found" for an inactive source.
   * This is used to detect when Claude tries to call a tool from a source that exists
   * but isn't currently active, so we can auto-activate and retry.
   *
   * @returns The source slug, tool name, and input if this is an inactive source error, null otherwise
   */
  private detectInactiveSourceToolError(
    event: AgentEvent,
    toolIndex: ToolIndex
  ): { sourceSlug: string; toolName: string; input: unknown } | null {
    if (event.type !== 'tool_result' || !event.isError) return null;

    const resultStr = typeof event.result === 'string' ? event.result : '';

    // Try to extract tool name from error message patterns:
    // - "No such tool available: mcp__slack__api_slack"
    // - "Error: Tool 'mcp__slack__api_slack' not found"
    let toolName: string | null = null;

    // Pattern 1: "No such tool available: {toolName}" or "No tool available: {toolName}"
    // Note: SDK wraps in XML tags like "</tool_use_error>", so we stop at '<' to avoid capturing the tag
    const noSuchToolMatch = resultStr.match(/No (?:such )?tool available:\s*([^\s<]+)/i);
    if (noSuchToolMatch?.[1]) {
      toolName = noSuchToolMatch[1];
    }

    // Pattern 2: "Tool '{toolName}' not found" or "Tool `{toolName}` not found"
    if (!toolName) {
      const toolNotFoundMatch = resultStr.match(/Tool\s+['"`]([^'"`]+)['"`]\s+not found/i);
      if (toolNotFoundMatch?.[1]) {
        toolName = toolNotFoundMatch[1];
      }
    }

    // Fallback: try toolIndex if we couldn't extract from error
    if (!toolName) {
      const name = toolIndex.getName(event.toolUseId);
      if (name) {
        toolName = name;
      }
    }

    if (!toolName) return null;

    // Check if it's an MCP tool (mcp__{slug}__{toolname})
    if (!toolName.startsWith('mcp__')) return null;

    const parts = toolName.split('__');
    if (parts.length < 3) return null;

    // parts[1] is guaranteed to exist since we checked parts.length >= 3
    const sourceSlug = parts[1]!;

    // Check if source exists but is inactive
    const sourceExists = this.sourceManager.getAllSources().some((s) => s.config.slug === sourceSlug);
    const isActive = this.sourceManager.isSourceActive(sourceSlug);

    if (sourceExists && !isActive) {
      // Get input from toolIndex
      const input = toolIndex.getInput(event.toolUseId);
      return { sourceSlug, toolName, input: input ?? {} };
    }

    return null;
  }

  clearHistory(): void {
    // Clear session to start fresh conversation
    this.sessionId = null;
    // Clear pinned state so next chat() will capture fresh values
    this.pinnedPreferencesPrompt = null;
    this.pinnedIncludeCoAuthoredBy = null;
    this.preferencesDriftNotified = false;
  }

  /**
   * Redirect mid-stream via additionalContext injection.
   * Stores the message; the next PreToolUse hook injects it into the conversation.
   * If no tool call fires before the turn ends, yields steer_undelivered so the
   * session layer can re-queue the message.
   */
  override redirect(message: string): boolean {
    if (!this.currentQuery || !this.currentQueryAbortController) {
      // Not actively streaming — fall back to abort + queue
      this.forceAbort(AbortReason.Redirect);
      return false;
    }
    this.debug(`Steering mid-stream: "${message.slice(0, 100)}"`);
    this.pendingSteerMessage = message;
    return true;
  }

  /**
   * Interrupt the current query because control is being handed to the UI.
   *
   * For Claude, handoff boundaries (auth requests, plan submission) should use
   * the SDK's cooperative interrupt path instead of aborting the underlying
   * AbortController mid-control-write.
   */
  override interruptForHandoff(reason: AbortReason): void {
    this.lastAbortReason = reason;
    this.pendingSteerMessage = null; // Clear any undelivered steer
    // POO-535 (审查建议 8): a handoff pauses the turn for the UI — an
    // in-flight brain would run to completion against a paused turn for
    // nothing. Cancel it (the coordinator settles it locally).
    this.cancelAllDelegates(`handoff interrupt: ${reason}`);

    if (!this.currentQuery) {
      return;
    }

    void this.currentQuery.interrupt().catch((error) => {
      this.debug(`Claude handoff interrupt failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * Force-abort the current query using the SDK's AbortController.
   * This immediately stops processing (SIGTERM/SIGKILL) without waiting for graceful shutdown.
   * Use this when you need instant termination (e.g., queuing a new message).
   *
   * @param reason - Why the abort is happening (affects UI feedback)
   */
  forceAbort(reason: AbortReason = AbortReason.UserStop): void {
    this.lastAbortReason = reason;
    this.pendingSteerMessage = null; // Clear any undelivered steer
    // POO-535 (审查建议 8, Plan §3.8.3 two-channel parity): an agent-level
    // force abort takes every in-flight brain with it — cancelled brains
    // settle locally through the coordinator (the Pi channel cancels in
    // both abort and forceAbort).
    this.cancelAllDelegates(`force aborted: ${reason}`);
    if (this.currentQueryAbortController) {
      this.currentQueryAbortController.abort(reason);
      this.currentQueryAbortController = null;
    }
    this.currentQuery = null;
  }

  getModel(): string {
    return this._model;
  }

  /**
   * Get the list of SDK tools (captured from init message)
   */
  getSdkTools(): string[] {
    return this.eventAdapter.sdkTools;
  }

  setModel(model: string): void {
    super.setModel(model);
  }

  // ============================================================
  // Mini Agent Mode (uses centralized constants from BaseAgent)
  // ============================================================

  /**
   * Check if running in mini agent mode.
   * Uses the centralized `systemPromptPreset` flag from BaseAgent.
   */
  isMiniAgent(): boolean {
    return this.config.systemPromptPreset === 'mini';
  }

  /**
   * Get mini agent configuration for provider-specific application.
   * Returns centralized config from BaseAgent constants.
   */
  getMiniAgentConfig(): MiniAgentConfig {
    const enabled = this.isMiniAgent();
    return {
      enabled,
      tools: enabled ? MINI_AGENT_TOOLS : [],
      mcpServerKeys: enabled ? MINI_AGENT_MCP_KEYS : [],
      minimizeThinking: enabled,
    };
  }

  // getMiniSystemPrompt() and filterMcpServersForMiniAgent() are inherited from BaseAgent

  /**
   * POO-196 R3 P12-5 + POO-205 C7a (R9): the project's authoritative identity
   * rides EVERY non-mini turn, appended to the claude_code preset in the same
   * format as the Pi backend. R12: the live override (pushed per send by the
   * session layer after re-proving membership) shadows the session-config
   * snapshot, so admin-side instruction edits take effect on THIS turn —
   * `options` is rebuilt per chat call and reads it here. Kept as a method so
   * the per-turn assembly is directly testable.
   */
  protected buildPresetAppendSystemPrompt(): string {
    // POO-205 C7b (P1-5): an enterprise session never discovers personal
    // AGENTS.md/CLAUDE.md files — the working-directory context prompt
    // keys off this argument, so it reads as absent.
    const base = getSystemPrompt(
      this.pinnedPreferencesPrompt ?? undefined,
      this.config.debugMode,
      this.workspaceRootPath,
      this.isEnterpriseSession() ? undefined : this.config.session?.workingDirectory,
      undefined, // preset
      undefined, // backendName
      this.pinnedIncludeCoAuthoredBy ?? undefined,
      // POO-503: the 项目自动任务 section rides the SAME delegation-facade
      // fact as the automations_* tool visibility — no facade, no guidance.
      // POO-260 U-C6: the memory guide section rides the SAME session-scoped
      // channel fact — 未登录窗口/关闭态 keeps the legacy guide section.
      { projectAutomations: sessionAllowsProjectAutomations(this.modeSessionId), memoryGuide: sessionMemoryChannelActive(this.modeSessionId) }
    );
    // POO-526: the stable project id rides the same block as its own line.
    const { context: projectContext, projectId } = this.effectiveProjectContext();
    return projectContext
      ? `${base}\n\n${formatProjectContextSystemAppend(projectContext, projectId)}`
      : base;
  }

  /**
   * POO-205 C7b (P1-5): an enterprise session runs the SDK in isolation
   * mode — `settingSources: []` stops the SDK from loading the
   * user/filesystem/project settings cascade, which would re-attach the
   * personal CLAUDE.md/settings.json scope the session layer keeps out.
   * With @anthropic-ai/claude-agent-sdk 0.2.123 the option defaults to the
   * full cascade when omitted, so the explicit empty array IS the
   * isolation contract. Kept as a method so the per-invocation assembly
   * is directly testable.
   */
  protected enterpriseSdkOptionOverrides(): Partial<Options> {
    return this.isEnterpriseSession() ? { settingSources: [] as never[] } : {};
  }

  getWorkspace(): Workspace {
    return this.config.workspace;
  }

  setWorkspace(workspace: Workspace): void {
    this.config.workspace = workspace;
    // Clear session when switching workspaces - caller should set session separately if needed
    this.sessionId = null;
    // Note: MCP proxy needs to be reinitialized by the caller (useAgent hook)
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  setSessionId(sessionId: string | null): void {
    this.sessionId = sessionId;
  }

  /**
   * Update the working directory for this agent's session.
   * Called when user changes the working directory in the UI.
   */
  updateWorkingDirectory(path: string): void {
    if (this.config.session) {
      this.config.session.workingDirectory = path;
    }
  }

  /**
   * Set source servers (user-defined sources)
   * These are MCP servers and API tools added via the source selector UI
   * @param mcpServers Pre-built MCP server configs with auth headers
   * @param apiServers In-process MCP servers for REST APIs
   * @param intendedSlugs Optional list of source slugs that should be considered active
   *                      (what the UI shows as active, even if build failed)
   */

  // isSourceServerActive, getActiveSourceServerNames, setAllSources, getAllSources, markSourceUnseen
  // are now inherited from BaseAgent and delegate to this.sourceManager

  // setTemporaryClarifications is now inherited from BaseAgent

  async close(): Promise<void> {
    this.forceAbort();
  }

  // ============================================================
  // AgentBackend Interface Methods
  // ============================================================

  /**
   * Abort current query (async interface for AgentBackend compatibility).
   * Wraps forceAbort() in a Promise.
   */
  async abort(reason?: string): Promise<void> {
    this.forceAbort();
  }

  /**
   * Destroy the agent and clean up resources.
   * Calls super.destroy() for base cleanup, then Claude-specific cleanup.
   */
  destroy(): void {
    // R50: mark the lifecycle ended FIRST — an in-flight postInit whose
    // credential resolution completes after this point must apply zero
    // process-level side effects (env overwrites, credential proxies).
    this.postInitAborted = true;
    // Claude-specific cleanup first
    this.currentQueryAbortController?.abort();
    this.pendingPermissions.clear();

    // Clear pinned system prompt state
    this.pinnedPreferencesPrompt = null;
    this.pinnedIncludeCoAuthoredBy = null;
    this.preferencesDriftNotified = false;

    // Clear Claude-specific callbacks (not handled by BaseAgent)
    this.onSourcesListChange = null;
    this.onConfigValidationError = null;
    this.onUsageUpdate = null;

    // Clean up session-specific state
    const configSessionId = this.config.session?.id;
    if (configSessionId) {
      clearPlanFileState(configSessionId);
      cleanupSessionScopedTools(configSessionId);
      // R48: the id-wide session-scoped callback/guard unregistration and the
      // permission-mode state deletion belong to the SessionManager's
      // owner-aware lifecycle coordination — a same-id successor's
      // registrations and mode state must survive a backend disposal.
    }

    // Clear session
    this.sessionId = null;
    const credentialProxy = this.invocationCredentialProxy;
    this.invocationCredentialProxy = null;
    void credentialProxy?.close();

    // Base cleanup (stops config watcher, clears whitelists, resets source trackers)
    super.destroy();
  }

  /**
   * Check if currently processing a query.
   */
  isProcessing(): boolean {
    return this.currentQuery !== null;
  }

  /**
   * Get current permission mode.
   */
  getPermissionMode(): PermissionMode {
    return getPermissionMode(this.modeSessionId);
  }

  /**
   * Set permission mode.
   */
  setPermissionMode(mode: PermissionMode): void {
    setPermissionMode(this.modeSessionId, mode);
  }

  // getActiveSourceSlugs() is now inherited from BaseAgent

  // ============================================================
  // Branch preflight
  // ============================================================

  /**
   * Branch preflight is intentionally a no-op for Claude sessions.
   *
   * The SDK's fork mechanism (resume + forkSession) runs naturally on the
   * first user message in chat(). Attempting to pre-fork with a separate
   * SDK subprocess is unreliable — the forked session gets garbage-collected
   * by Anthropic before the user sends their first message, or the subprocess
   * crashes during initialization.
   *
   * Defense-in-depth recovery in chat() handles fork failures:
   * - wasResuming covers branchFromSdkSessionId
   * - Session-expired detection checks errorMsg, rawErrorMsg, and stderr
   * - branchFromSdkSessionId is cleared on recovery to prevent retry loops
   */
  override async ensureBranchReady(): Promise<void> {
    // No preflight needed — fork happens on first chat() call via
    // resume: branchFromSdkSessionId + forkSession: true
  }

  // ============================================================
  // Mini Completion (for title generation and other quick tasks)
  // ============================================================

  /**
   * Run a simple text completion using Claude SDK.
   * No tools, empty system prompt - just text in → text out.
   * Uses the same auth infrastructure as the main agent.
   *
   * POO-516 修复轮（P1-4）: `opts.thinkingLevel` (a real level, not 'off')
   * escalates the call onto the INVOCATION-DEFAULT model with that thinking
   * level resolved through the same resolver as chat() — the front desk's
   * escalated judge tier rides this. Without the option the legacy shape is
   * byte-identical (mini model, thinking disabled) for every existing caller
   * (title generation, summaries, queryLlm).
   */
  async runMiniCompletion(
    prompt: string,
    opts?: {
      thinkingLevel?: ThinkingLevel
      onUsage?: (usage: { model?: string; usage?: Record<string, number>; cost?: number | null; pricingEstimated?: boolean } | null) => void
    },
  ): Promise<string | null> {
    if (!this.config.miniModel) {
      throw new Error('ClaudeAgent.runMiniCompletion: config.miniModel is required');
    }
    const model = this.config.miniModel;
    const escalated = opts?.thinkingLevel !== undefined && opts.thinkingLevel !== 'off';
    const baseOptions = this.getInvocationDefaultOptions();
    // R2 B5: the escalated tier runs on the AGENT'S OWN model (this._model =
    // the connection's default model the factory resolved) — the invocation
    // default options never carry a model (the SDK/CLI default would apply,
    // a different model than the session's connection), and the thinking
    // budget is resolved against THAT model too (the previous implementation
    // resolved against the MINI identity, so a non-Claude mini meant the
    // escalated call ran with thinking fully off).
    const escalatedModel =
      (typeof this._model === 'string' && this._model.length > 0 ? this._model : undefined)
      ?? (typeof (this.config as { model?: string }).model === 'string' && (this.config as { model?: string }).model!.length > 0 ? (this.config as { model?: string }).model : undefined)
      ?? (typeof baseOptions.model === 'string' && baseOptions.model.length > 0 ? baseOptions.model : undefined)
      ?? model;

    const options = {
      ...baseOptions,
      // Escalated: EXPLICITLY pin the connection default model (a tier that
      // means "the bigger model" must not depend on the CLI's own default).
      ...(escalated ? { model: escalatedModel } : { model }),
      maxTurns: 1,
      systemPrompt: 'Reply with ONLY the requested text. No explanation.', // Minimal - no Claude Code preset
      ...(escalated
        ? resolveClaudeThinkingOptions({
            thinkingLevel: opts!.thinkingLevel!,
            model: escalatedModel,
            providerType: this.config.providerType,
            minimizeThinking: false,
          })
        : { thinking: { type: 'disabled' as const } }),
    };

    let result = '';
    // P1-3（裁决④）：SDK result 事件带用量——尽力回报一次；取不到显式回
    // null（D13：调用方落 costSource:'unavailable'，禁止字段缺失）。
    let usageReported = false;
    const reportUsage = (usage: { model?: string; usage?: Record<string, number>; cost?: number | null; pricingEstimated?: boolean } | null): void => {
      if (usageReported) return;
      usageReported = true;
      try {
        opts?.onUsage?.(usage);
      } catch {
        // 用量回调失败不影响补全结果。
      }
    };
    for await (const msg of query({ prompt, options })) {
      if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            result += block.text;
          }
        }
      }
      const candidate = msg as { type?: string; usage?: unknown; total_cost_usd?: unknown; model?: unknown };
      if (candidate.type === 'result' && candidate.usage && typeof candidate.usage === 'object') {
        const usage = candidate.usage as Record<string, unknown>;
        const numericUsage: Record<string, number> = {};
        for (const [key, value] of Object.entries(usage)) {
          if (typeof value === 'number' && Number.isFinite(value)) numericUsage[key] = value;
        }
        reportUsage({
          ...(typeof candidate.model === 'string' ? { model: candidate.model } : {}),
          usage: numericUsage,
          cost: typeof candidate.total_cost_usd === 'number' && Number.isFinite(candidate.total_cost_usd) ? candidate.total_cost_usd : null,
          pricingEstimated: false,
        });
      }
    }

    reportUsage(null);
    return result.trim() || null;
  }

  /**
   * Pick the first existing directory among the cwd candidates.
   *
   * `branchFromSdkCwd` is consulted only on the first attempt of a branched
   * session — pre-spawn detection (in `chat()`) routes stale-branch cases
   * through `recoverFromStaleBranchFork` before this method runs, so the
   * branch candidate here is only relevant in the rare race where the cwd
   * vanishes between the pre-spawn check and the actual spawn.
   */
  private resolveSpawnCwd({
    isRetry,
    sessionId,
  }: {
    isRetry: boolean;
    sessionId: string | null;
  }): string {
    // POO-205 C7b (P1-5): an enterprise session spawns from its OWN store
    // directory. The parent-fork cwd and a persisted sdkCwd (settable by
    // pre-C7b sessions or a fork) are personal-scope paths the session must
    // never run in, so both candidates are skipped — the fallback chain
    // lands on the session folder (C5's sessionDirFor store).
    const candidates: Array<string | null | undefined> = this.isEnterpriseSession()
      ? [
          sessionId ? this.sessionStorage.getSessionPath(this.workspaceRootPath, sessionId) : null,
          this.workspaceRootPath,
        ]
      : [
          !isRetry && this.branchFromSdkSessionId ? this.branchFromSdkCwd : null,
          this.config.session?.sdkCwd,
          sessionId ? this.sessionStorage.getSessionPath(this.workspaceRootPath, sessionId) : null,
          this.workspaceRootPath,
        ];
    for (const c of candidates) {
      if (isExistingDirectory(c)) return c!;
    }
    // workspaceRootPath itself is missing — pathological, but we have nothing
    // better to fall back to. Let the SDK surface the spawn failure.
    debug('[ClaudeAgent] No cwd candidate exists; falling back to workspaceRootPath anyway', {
      candidates,
    });
    return this.workspaceRootPath;
  }

  /**
   * Recover from a branch-fork session whose parent cwd is no longer
   * reachable on this machine, or whose SDK fork spawn failed before
   * establishing a child session.
   *
   * `isPreSpawn` selects the user-facing status text only — the recovery
   * mechanics are identical for pre-spawn (cwd missing on disk before the
   * SDK runs) and post-failure (anything that broke the fork attempt
   * after spawn).
   */
  private async *recoverFromStaleBranchFork(
    userMessage: string,
    attachments: FileAttachment[] | undefined,
    isPreSpawn: boolean,
    originalQueryAbortController: AbortController,
  ): AsyncGenerator<AgentEvent> {
    debug('[ClaudeAgent] Recovering from stale branch fork', {
      isPreSpawn,
      sessionId: this.config.session?.id,
      parent: this.branchFromSdkSessionId,
      parentCwd: this.branchFromSdkCwd,
    });

    this.sessionId = null;
    this.branchFromSdkSessionId = null;
    this.branchFromSdkCwd = null;
    this.branchFromSdkTurnId = null;
    this.pinnedPreferencesPrompt = null;
    this.pinnedIncludeCoAuthoredBy = null;
    this.preferencesDriftNotified = false;
    // Atomic on-disk persistence: clears all four fork fields at once. This
    // supersedes onSdkSessionIdCleared, which only persists sdkSessionId and
    // would leave the branchFromSdk* fields on disk to reload next launch.
    this.config.onBranchForkInvalidated?.();

    let retryMessage = userMessage;
    const summary = await this.generateBranchFallbackContext();
    if (summary) {
      retryMessage = `<branch_context_summary>\nThis is a branched conversation. The SDK-level fork is unavailable on this machine; here is a summary of the parent conversation:\n\n${summary}\n</branch_context_summary>\n\n${userMessage}`;
    } else {
      const recoveryContext = this.buildRecoveryContext();
      if (recoveryContext) retryMessage = recoveryContext + userMessage;
    }

    const statusMessage = isPreSpawn
      ? 'Branch source unavailable on this machine, restoring context from history...'
      : 'Branch fork failed, restoring context from history...';
    yield { type: 'info', message: statusMessage };
    yield* this.retryOriginalQuery(originalQueryAbortController, retryMessage, attachments, { isRetry: true });
  }

  /**
   * Generate a mini-summarized fallback context from parent conversation messages.
   * Called when SDK-level branch fork fails and we need to inject parent context
   * into the retry without overflowing the context window with raw messages.
   */
  private async generateBranchFallbackContext(): Promise<string | null> {
    const messages = this.config.getBranchFallbackMessages?.();
    if (!messages || messages.length === 0) return null;

    try {
      return await generateConversationSummary(messages, this.runMiniCompletion.bind(this));
    } catch (error) {
      debug(`[ClaudeAgent] Branch fallback mini summary failed: ${error}`);
      return null;
    }
  }

  // ============================================================
  // queryLlm — Agent-native LLM query for call_llm tool (OAuth path)
  // ============================================================

  async queryLlm(request: LLMQueryRequest, options?: LLMQueryOptions): Promise<LLMQueryResult> {
    const model = request.model ?? this.config.miniModel ?? getDefaultSummarizationModel();

    // POO-134 verification isolation: an isolated query is a bare completion.
    // `tools: []` disables ALL built-in tools, `mcpServers: {}` detaches every
    // MCP server, and `settingSources: []` puts the SDK in isolation mode (it
    // would otherwise load the full filesystem/project settings cascade). The
    // default path keeps today's behavior byte-for-byte.
    // maxTurns stays on the SAME bounded default as a normal query (see
    // below): the real zhipu/glm run (attempt-6) needed 2 SDK-counted turns
    // for one structured-output verdict with NO tools in play — reasoning
    // output alone spans turns. Capping the isolated path at 1 produced
    // error_max_turns with salvageable partial text, which the verifier now
    // fails closed on; the budget cap (error_max_budget_usd) and the
    // abortController below still bound the query.
    const isolationOverrides = options?.isolation === 'no-tools'
      ? {
          tools: [] as string[],
          mcpServers: {} as Record<string, never>,
          settingSources: [] as never[],
        }
      : {};

    const queryAbortController = new AbortController();
    let onAbort: (() => void) | undefined;
    if (options?.signal) {
      if (options.signal.aborted) {
        queryAbortController.abort(options.signal.reason);
      } else {
        onAbort = () => queryAbortController.abort(options.signal!.reason);
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    try {
      const queryOptions = {
        ...this.getInvocationDefaultOptions(),
        ...isolationOverrides,
        model,
        // Reasoning-model outputs (Opus 4.7 extended thinking) can span multiple SDK-counted
        // turns even with no tools exposed. Tool surface here is empty, so no tool-use loop
        // risk. The SAME bounded budget applies to the isolated verification path — the real
        // zhipu/glm run needed 2 SDK-counted turns for one structured-output verdict.
        maxTurns: 10,
        systemPrompt: request.systemPrompt ?? 'Reply with ONLY the requested text. No explanation.',
        ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.outputSchema ? {
          outputFormat: { type: 'json_schema' as const, schema: request.outputSchema },
        } : {}),
        abortController: queryAbortController,
      };

      return await consumeLlmQueryMessages(
        query({ prompt: request.prompt, options: queryOptions }),
        (msg) => this.debug(msg),
      );
    } finally {
      if (onAbort && options?.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }
  }

  // ============================================================
  // POO-535 换脑·两通道一致 — 脑子执行（嵌套 query）
  //
  // 与 Pi 通道同一条主进程链路：SessionManager 在旗标武装的回合把
  // delegate-coordinator 印到 BaseAgent.runDelegate（记录、结算、
  // B1 子活动接缝都在那一侧）；本类提供的是**脑子运行通道**
  // （sendDelegateRun，coordinator 的 runBrain 依赖按名查找）与工具代执行
  // 路由（executeDelegateProxyTool）。SDK 超时核实（2026-12-25，
  // @anthropic-ai/claude-agent-sdk 0.2.123）：进程内 SDK MCP 工具调用在
  // TS 侧无超时（handleControlRequest 原样 await）；子进程侧的
  // MCP_TOOL_TIMEOUT 默认 1e8 ms（≈27.8h，二进制常量 CF5=1e8），无实际
  // 上限。POO-553（2026-12-26 用户裁定）：本通道不再传 maxTurns、协调器
  // 也不再设 maxRunMs 墙钟——脑子跑到自然收场或显式取消；若未来 SDK 版本
  // 恢复 60s 级别的工具调用上限，需要重核并按「上限减余量」接回。
  // ============================================================

  /**
   * The delegate tool's execution entry (callback registry's delegateFn).
   * Fail-closed: an unarmed turn or a backend without the stamped
   * coordinator answers with the contract's reject form (plain words for the
   * model) instead of reaching any execution path — the same shape the Pi
   * channel's executeSessionTool branch answers with.
   */
  async executeDelegate(input: Record<string, unknown>): Promise<DelegateToolResult> {
    if (!this.allowDelegate || !this.runDelegate) {
      return {
        ok: false,
        error: {
          code: 'unavailable',
          message: 'delegate is not available in this session. Do the work yourself instead of delegating.',
        },
      };
    }
    return this.runDelegate(input, {
      sessionId: this.config.session?.id ?? '',
      turnId: this.getCanonicalTurnId() ?? '',
      // 审查建议 9: FIFO — the OLDEST PreToolUse stamp belongs to the call
      // whose handler is running now (hooks fire per call, in dispatch
      // order, before the batch executes).
      parentToolUseId: this.pendingDelegateToolUseIds.shift() ?? '',
      permissionMode: this.permissionManager.getPermissionMode(),
      // POO-565: the plan overlay pins delegate capability to 'read'.
      planMode: getPlanMode(this.modeSessionId),
    });
  }

  /**
   * Run one brain to completion: a NESTED SDK `query()` with the
   * structurally narrowed toolset (read whitelist + data-source proxies),
   * synchronous await, cancellable through the coordinator's abort signal.
   * POO-553: no maxTurns, no wall-clock deadline — the brain runs to its
   * natural end or an explicit cancel (the same contract as the Pi
   * transport). NOTE (H7): a brain failure NEVER emits a generic
   * `error` event — whatever happened is mapped onto the structured result.
   */
  sendDelegateRun(input: {
    runId: string;
    request: DelegateRunRequest;
    parentToolUseId: string;
    canonicalTurnId: string;
    onToolRequest: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
    signal: AbortSignal;
  }): Promise<DelegateResultMessage['result']> {
    return this.runDelegateBrain(input);
  }

  /**
   * The SDK query seam for the brain — overridable in tests (the brain run
   * is otherwise a real subprocess spawn).
   */
  protected delegateBrainQuery(prompt: string, options: Options): Query {
    return query({ prompt, options });
  }

  /**
   * POO-535 (审查建议 8): cancel every in-flight brain (agent-level abort /
   * forceAbort / interruptForHandoff all route here — Plan §3.8.3
   * two-channel parity; the coordinator's cancelAll is the first messenger
   * on user stop, this is the agent-side backstop that also covers exits
   * the session layer does not route through the coordinator).
   */
  cancelAllDelegates(reason: string): void {
    // Guard for prototype-stamped test agents (the instance field is
    // constructor-initialized); a real construction always has the map.
    if (!this.activeBrainAbortControllers) return;
    for (const [, controller] of [...this.activeBrainAbortControllers]) {
      try {
        controller.abort(reason);
      } catch (error) {
        this.debug(`[ClaudeAgent.cancelAllDelegates] abort failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.activeBrainAbortControllers.clear();
  }

  private async runDelegateBrain(input: {
    runId: string;
    request: DelegateRunRequest;
    parentToolUseId: string;
    canonicalTurnId: string;
    onToolRequest: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
    signal: AbortSignal;
  }): Promise<DelegateResultMessage['result']> {
    const { request } = input;
    const brainAbortController = new AbortController();
    const cancelled = (): boolean => input.signal.aborted;
    let onAbort: (() => void) | undefined;
    if (input.signal.aborted) {
      brainAbortController.abort(input.signal.reason);
    } else {
      onAbort = () => brainAbortController.abort(input.signal.reason);
      input.signal.addEventListener('abort', onAbort, { once: true });
    }
    this.activeBrainAbortControllers.set(input.runId, brainAbortController);
    // POO-609（C2）：本 run 的工具调用计数（按尝试计数——执行或拒绝之前就
    // 加一，被拒的调用也留痕）。两个 PreToolUse 钩子入口按 SDK 工具名归到
    // 七种内建桶；proxy 在代执行入口包一层计数；随 delegate_result 带出。
    const toolCalls: DelegateToolCallCounts = {};
    // SDK 名 → 内建桶：DELEGATE_BRAIN_SDK_TOOL_BY_KIND 的反向查表（映射
    // 单源——Read→read、Grep→grep、Glob→find（Glob 的通道常量承担 find/ls
    // 两个 Pi 工具）、Edit→edit、Write→write、Bash→bash；ls 无对应名）。
    const sdkToKind = new Map<string, import('./delegate/toolset.ts').BrainToolKind>();
    for (const [kind, sdk] of Object.entries(DELEGATE_BRAIN_SDK_TOOL_BY_KIND)) {
      if (sdk) sdkToKind.set(sdk, kind as import('./delegate/toolset.ts').BrainToolKind);
    }
    const countSdkToolCall = (sdkName: string): void => {
      const kind = sdkToKind.get(sdkName);
      if (kind) toolCalls[kind] = (toolCalls[kind] ?? 0) + 1;
    };

    // POO-609（C2）：授予面按 **request.tools 清单**装配（缺省按 capability
    // 展开——SA-C2-09 的通道兜底），再映射成 SDK 名（`ls` 无对应物静默剥
    // 掉、由 Glob 承担，不出现幻影名 `LS`；`find` 由 Glob 承担）。
    const grantedKinds = builtinToolKinds({
      capability: normalizeDelegateCapability(request.capability),
      tools: request.tools,
    });
    const grantedSdkTools = sdkBrainToolsForKinds(grantedKinds);
    // POO-609（审查 R6）：文件围栏的 matcher 与护栏集合同源——已授予 SDK
    // 名滤掉 Bash（围栏只约束文件工具——owner 裁决）；空集合不注册围栏钩
    // 子（空 matcher 会匹配全部工具）。
    const fenceSdkTools = grantedSdkTools.filter((name) => name !== 'Bash');

    // 脑子的数据源代理服务器：只挂当回合可见的白名单数据源工具（fail
    // closed），调用经本 run 的协调器路由（白名单复判＋B1 子活动＋PM-02
    // 都在那一侧发生）。绝不复用主会话的 'session' 服务器（H9/H5）。
    // 审查建议 13b：一个可见的数据源都没有就不建空 MCP 服务器。
    // POO-609（C2）：代执行入口包一层计数——proxy 聚合桶（不分逻辑名）。
    const dataSources = visibleDelegateBrainDataSourceNames({
      projectContext: this.allowProjectContext,
      feishu: this.allowFeishuConnectorTools,
      dingtalk: this.allowDingtalkConnectorTools,
      wecom: this.allowWecomConnectorTools,
    });
    const proxyServer = dataSources.length > 0
      ? createDelegateBrainProxyServer(dataSources, {
          delegateId: input.runId,
          isCancelled: cancelled,
          onToolRequest: async (req) => {
            toolCalls.proxy = (toolCalls.proxy ?? 0) + 1;
            return await input.onToolRequest(req);
          },
        })
      : null;
    const proxyToolNames = dataSources.map((logical) => `mcp__delegate_brain__${delegateProxyToolName(logical)}`);
    // 审查建议 13d：与 Pi 一致——脑子 cwd 取会话当前主 query 的 resolved
    // cwd（含分支会话的分支 cwd），不在传输层另行推导。
    const brainCwd = this.currentTurnSpawnCwd
      ?? this.resolveSpawnCwd({ isRetry: true, sessionId: this.config.session?.id ?? null });

    // ---- 收场采集（审查阻塞 3＋6：与 Pi delegate-run 的 message_end 逐条
    // 口径一致）----
    let lastError = ''; // iterable 抛错（abort/崩溃）
    let resultError = ''; // result 消息非 success 子型的摘要
    let resultText = ''; // 只保留**最后一条** assistant 消息的文本
    let structuredOutput: unknown = undefined;
    let modelActual: string | undefined;
    let sawAnyUsage = false;
    const usageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    };
    const num = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? v : 0;

    try {
      const baseOptions = this.getInvocationDefaultOptions();
      const existingCustomHeaders = baseOptions.env?.ANTHROPIC_CUSTOM_HEADERS ?? '';
      const brainOptions: Options = {
        ...baseOptions,
        model: request.modelId,
        // POO-553：不传 maxTurns（脑子回合上限已撤）——终止只经 abort
        // controller（上方 signal 接线）。
        systemPrompt: request.systemPrompt,
        // 结构性收窄：显式工具数组（清单外对脑子不存在）＋显式排除名单
        // （Task/Agent、网络面、主会话的会话域工具——M9 防回归）。
        // POO-609（C2）：工具面随 **request.tools 清单**装配（缺省按
        // capability 展开）；排除名单按已授予 SDK 名让位。
        tools: [...grantedSdkTools, ...proxyToolNames],
        disallowedTools: [...delegateBrainDisallowedToolsForGranted(grantedSdkTools)],
        ...(proxyServer ? { mcpServers: { delegate_brain: proxyServer } as Options['mcpServers'] } : {}),
        // 审查阻塞 2（queryLlm 隔离路径同形）：干净脑子——SDK 不读用户/
        // 文件系统/项目三层 settings 级联（各层 settings hooks 不会进脑子
        // 子进程）、严格 MCP 配置（项目 .mcp.json 不进）、不复用主会话的
        // SDK 会话存储。清单外无权限闸，隔离必须在这里完成。
        settingSources: [] as never[],
        strictMcpConfig: true,
        persistSession: false,
        ...this.enterpriseSdkOptionOverrides(),
        // 与主会话同款：SDK 权限系统旁路（脑子的权限语义由白名单＋协调器
        // 的代执行判定承担，弹不出也不该弹权限框——PM-02）。
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        cwd: brainCwd,
        // 审查阻塞 7（RC-03 网关按轮汇总两通道覆盖）：档位与批次私有头经
        // ANTHROPIC_CUSTOM_HEADERS 进脑子子进程（Name: Value 换行分隔；
        // 仓内 invocation-credential-proxy 对未知 X-Polo-* 头原样转发，
        // Pi 通道派生模型对象带同样的两个头）。存在即发，与 Pi 同形。
        env: {
          ...baseOptions.env,
          ANTHROPIC_CUSTOM_HEADERS: [
            existingCustomHeaders,
            `X-Polo-Model-Tier: ${request.tier}`,
            ...(request.batchId ? [`X-Polo-Delegate-Batch: ${request.batchId}`] : []),
          ].filter((line) => line.trim()).join('\n'),
        },
        // 内建读工具的路径界（PreToolUse 拒绝式围栏，Pi 的加固围栏对应
        // 物）；放行时把校验后的绝对路径写回参数（审查阻塞 1：SDK 先
        // trim 再展开 `~`，校验串必须等于执行串）。POO-609（C2）：围栏
        // matcher 与护栏集合都由**已授予 SDK 名**派生（matcher 滤掉 Bash
        // ——围栏只约束文件工具——owner 裁决；护栏判定审查 R5 起传授予
        // 清单，不再看档位）；已授予的文件工具为空（清单只有 [bash] 或
        // 被剥空）时 matcher 会是空串而空 matcher 在 SDK 里很可能匹配全
        // 部工具——**不注册该钩子**；两个钩子都不注册时整个省略 `hooks`
        // （复核修订第 6 条的 `tools: []`/空 hooks 边界；审查 R6：外层
        // 守卫就是「有授予」——空清单两者皆缺）。脑内 bash 另有自
        // 己的非交互权限面 hook——灾难命令判定命中即拒（脑子无 UI，需
        // 确认即拒）＋凭据清洗经 updatedInput 注入（与 Pi 通道
        // guardBrainBashCommand 同一份实现），仅在 Bash 已授予时注册。
        ...(grantedSdkTools.length > 0
          ? {
              hooks: {
                PreToolUse: [
                  // 文件围栏（已授予 SDK 名减 Bash；空集合不注册——空
                  // matcher 会匹配全部工具）。
                  ...(fenceSdkTools.length > 0
                    ? [{
                        matcher: fenceSdkTools.join('|'),
                        hooks: [async (hookInput: import('@anthropic-ai/claude-agent-sdk').HookInput) => {
                          if (hookInput.hook_event_name !== 'PreToolUse') return { continue: true };
                          // POO-609（C2）：按尝试计数（拒绝前加一）。
                          countSdkToolCall(hookInput.tool_name);
                          const verdict = guardDelegateBrainReadPath(
                            hookInput.tool_name,
                            (hookInput.tool_input ?? {}) as Record<string, unknown>,
                            brainCwd,
                            grantedSdkTools,
                          );
                          if (verdict.deny) return blockWithReason(verdict.deny);
                          if (verdict.updatedInput) {
                            return {
                              continue: true,
                              hookSpecificOutput: {
                                hookEventName: 'PreToolUse' as const,
                                updatedInput: verdict.updatedInput,
                              },
                            };
                          }
                          return { continue: true };
                        }],
                      }]
                    : []),
                  // Bash 非交互权限面（仅 Bash 已授予时注册）。
                  ...(grantedSdkTools.includes('Bash') ? [{
                    matcher: 'Bash',
                    hooks: [async (hookInput: import('@anthropic-ai/claude-agent-sdk').HookInput) => {
                      if (hookInput.hook_event_name !== 'PreToolUse') return { continue: true };
                      // POO-609（C2）：按尝试计数（灾难拒绝也留痕）。
                      countSdkToolCall('Bash');
                      const toolInput = (hookInput.tool_input ?? {}) as Record<string, unknown>;
                      const command = typeof toolInput.command === 'string' ? toolInput.command : '';
                      const verdict = guardBrainBashCommand(
                        command,
                        brainCwd,
                        // 与主会话 Bash 的清洗开关同源（invocation 作用域的凭据隔离）。
                        this.sessionStorage?.owner === 'cli',
                      );
                      if (verdict.deny) return blockWithReason(verdict.deny);
                      if (verdict.scrubbedCommand !== undefined) {
                        return {
                          continue: true,
                          hookSpecificOutput: {
                            hookEventName: 'PreToolUse' as const,
                            updatedInput: { ...toolInput, command: verdict.scrubbedCommand },
                          },
                        };
                      }
                      return { continue: true };
                    }],
                  }] : []),
                ],
              },
            }
          : {}),
        ...(request.outputSchema ? {
          outputFormat: { type: 'json_schema' as const, schema: request.outputSchema },
        } : {}),
        abortController: brainAbortController,
      };

      // 专用消费循环（不复用 consumeLlmQueryMessages 的跨消息累加）：
      // 文本只取最后一条 assistant 消息（审查阻塞 3，Pi :207-209 同形）；
      // 用量按 assistant 消息逐条累加四类 token（审查阻塞 6，Pi :211-224
      // 同形——跑到自然收场或被取消的脑子都完整计账）。
      for await (const message of this.delegateBrainQuery(request.prompt, brainOptions)) {
        if (message.type === 'assistant') {
          const m = (message as unknown as { message?: { content?: unknown; usage?: Record<string, unknown>; model?: unknown } }).message ?? {};
          const content = Array.isArray(m.content) ? m.content : [];
          resultText = content
            .filter((c) => (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string')
            .map((c) => (c as { text: string }).text)
            .join('');
          const u = m.usage as Record<string, unknown> | undefined;
          if (u) {
            const inputTokens = num(u.input_tokens);
            const outputTokens = num(u.output_tokens);
            const cacheRead = num(u.cache_read_input_tokens);
            const cacheWrite = num(u.cache_creation_input_tokens);
            usageTotals.inputTokens += inputTokens;
            usageTotals.outputTokens += outputTokens;
            usageTotals.cacheReadTokens += cacheRead;
            usageTotals.cacheWriteTokens += cacheWrite;
            usageTotals.totalTokens += inputTokens + outputTokens + cacheRead + cacheWrite;
            sawAnyUsage = true;
          }
          if (typeof m.model === 'string' && m.model) modelActual = m.model;
        } else if (message.type === 'result') {
          const resultMsg = message as { subtype?: unknown; structured_output?: unknown; model?: unknown; errors?: unknown; num_turns?: unknown; stop_reason?: unknown };
          if (typeof resultMsg.model === 'string' && resultMsg.model) modelActual = resultMsg.model;
          if (resultMsg.subtype !== 'success') {
            resultError = `SDK result subtype=${String(resultMsg.subtype)}`
              + ` num_turns=${String(resultMsg.num_turns)}`
              + ` stop_reason=${String(resultMsg.stop_reason)}`
              + ` errors=${JSON.stringify(resultMsg.errors ?? [])}`;
          } else {
            structuredOutput = resultMsg.structured_output;
          }
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      if (onAbort && input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
      this.activeBrainAbortControllers.delete(input.runId);
    }

    const usage: DelegateResultMessage['result']['usage'] | undefined = sawAnyUsage ? { ...usageTotals } : undefined;
    const model = modelActual;

    if (cancelled()) {
      // 被取消的脑子：协调器已本地结算（cancelled/timed_out）；照常补迟到
      // 记账（审查阻塞 6：超时 SIGTERM 无 result 消息的路径用量不丢——与
      // Pi worker 的「cancelled delegate_result 只带用量」同形）。没有可记
      // 的计量就不发空记账（审查建议 12：空 late_usage_recorded 是噪音）。
      // POO-609（C2 审查 R1）：按尝试计数的 toolCalls 同样带出（非空才带）。
      if ((usage || model !== undefined || Object.keys(toolCalls).length > 0) && this.onDelegateLateResult) {
        this.onDelegateLateResult(input.runId, {
          ...(usage ? { usage } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(Object.keys(toolCalls).length > 0 ? { toolCalls: { ...toolCalls } } : {}),
        });
      }
      return {
        status: 'cancelled',
        text: '',
        ...(usage ? { usage } : {}),
        ...(model !== undefined ? { model } : {}),
        // POO-609（C2）：取消前已发生的工具尝试照常带出。
        ...(Object.keys(toolCalls).length > 0 ? { toolCalls: { ...toolCalls } } : {}),
      };
    }

    // structured_output（json_schema 交回）序列化为交回文本；旁白不算
    // 结论——只有最后一条 assistant 消息（或结构化输出）算（审查阻塞 3）。
    if (structuredOutput !== undefined) {
      resultText = JSON.stringify(structuredOutput, null, 2);
    }

    // 状态判定与 Pi worker 同词表同优先级（错误优先；文本只是最后的
    // 成功证据）。
    const decision = decideBrainRunOutcomeStatus(
      { lastError: lastError || resultError, timedOut: false, resultText },
    );
    return {
      status: decision.status,
      text: resultText,
      ...(usage ? { usage } : {}),
      ...(model !== undefined ? { model } : {}),
      // POO-609（C2）：本 run 的工具调用次数（按尝试计数）随交回带出。
      ...(Object.keys(toolCalls).length > 0 ? { toolCalls: { ...toolCalls } } : {}),
      ...(decision.failure ? { failure: decision.failure } : {}),
    };
  }

  /**
   * POO-533: execute one whitelisted brain tool on the session's own tool
   * path — the Claude-channel twin of PiAgent.executeDelegateProxyTool. The
   * coordinator re-judges the whitelist BEFORE calling this (and emits the
   * sub-activity events), so this is a plain route into the canonical
   * handler against the SAME session-tool context the main session's toolset
   * uses — the capability gates and facades stay authoritative.
   * Non-interactive: a denied call returns an isError result the brain
   * reports in `notes` (PM-02 — no permission cards from a brain).
   */
  async executeDelegateProxyTool(logicalName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    // 审查建议 10: the per-turn family-flag re-judgment (Pi's
    // executeSessionTool gate mirrors it) — an UNARMED turn must not serve
    // brain tool executions even if a stale route survived.
    if (!this.allowDelegate) {
      return { content: 'Delegate tool execution is not available in this session.', isError: true };
    }
    const def = SESSION_TOOL_REGISTRY.get(logicalName);
    if (!def?.handler) {
      return { content: `Delegate tool ${logicalName} is not available on this backend.`, isError: true };
    }
    try {
      if (!this.delegateBrainToolContext) {
        this.delegateBrainToolContext = createClaudeSessionToolContext(
          this.modeSessionId,
          this.workspaceRootPath,
          this.sessionStorage,
          this.workingDirectory,
          this.resolveSessionDir(),
        );
      }
      const result = await def.handler(this.delegateBrainToolContext, args as never);
      return {
        content: result.content.map((c) => c.text).join('\n'),
        isError: !!result.isError,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { content: `Delegate tool ${logicalName} failed: ${msg}`, isError: true };
    }
  }

  /**
   * POO-533 (B1): map a DelegateSubactivityEvent onto the AgentEvent shape
   * the chat stream carries. The SEAM itself is the constructor's
   * `emitDelegateSubactivity` assignment (BaseAgent declares an instance
   * property; Pi mirrors it with a queue-enqueue assignment) — the mapping
   * stays a prototype method so tests that bypass the constructor can pin it.
   */
  mapDelegateSubactivityToAgentEvent(event: DelegateSubactivityEvent): import('@polo-ai/core/types').AgentEvent {
    if (event.type === 'tool_start') {
      return {
        type: 'tool_start',
        toolName: event.toolName,
        toolUseId: event.toolUseId,
        input: event.toolInput,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        parentToolUseId: event.parentToolUseId,
      };
    }
    return {
      type: 'tool_result',
      toolUseId: event.toolUseId,
      toolName: event.toolName,
      result: event.result,
      isError: !!event.isError,
      ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
      parentToolUseId: event.parentToolUseId,
    };
  }

  /** Flush the queued sub-activity events into the chat generator (B1). */
  private *drainDelegateSubactivity(): Generator<import('@polo-ai/core/types').AgentEvent> {
    while (this.pendingDelegateSubactivity.length > 0) {
      const event = this.pendingDelegateSubactivity.shift()!;
      yield event;
    }
  }

  /**
   * Turn-end flush (chatImpl finally, 审查阻塞 5): yield any remaining
   * sub-activity events (an aborted turn keeps its completed parts, FR-05)
   * and CLEAR the residue so a broken turn can never leak queued events
   * into the next one. The queue is detached and cleared BEFORE the first
   * yield (审查三轮顺手 2): if the consumer `return()`s at a suspension
   * point, the clear line after a yield would never run — take-then-emit
   * makes the clear unconditional.
   */
  private *flushDelegateSubactivityAtTurnEnd(): Generator<import('@polo-ai/core/types').AgentEvent> {
    const residue = this.pendingDelegateSubactivity;
    if (residue.length === 0) return;
    this.pendingDelegateSubactivity = [];
    yield* residue;
  }

  // ============================================================
}

// ============================================================
// Backward Compatibility Exports
// ============================================================
// These aliases allow gradual migration from PoloAi to ClaudeAgent.
// Once all consumers are updated, these can be removed.

/** @deprecated Use ClaudeAgent instead */
export { ClaudeAgent as PoloAi };

/** @deprecated Use ClaudeAgentConfig instead */
export type { ClaudeAgentConfig as PoloAiConfig };
